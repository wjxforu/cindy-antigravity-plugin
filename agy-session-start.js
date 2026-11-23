'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');
const { candidateDirs } = require('./resolve-agy.js');

const DEFAULT_SCRIPT_PATH = '/Users/Shared/refine-os/skills/worktree-ready-setup/scripts/codex-session-start.sh';
const DEFAULT_TIMEOUT_MS = 180_000;
const ENV_LINE = /^([A-Z][A-Z0-9_]*)=(.+)$/;
const MAX_ENV_VARS = 64;
const MAX_ENV_VALUE_CHARS = 4096;
const MAX_STDOUT_LINE_CHARS = 64 * 1024;
const MAX_STDERR_TAIL_BYTES = 4096;
const STOP_GRACE_MS = 1500;

function isFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function isDirectory(dir) {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function buildBootstrapEnv(baseEnv, agyPath) {
  const source = baseEnv || process.env;
  const out = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined || key.startsWith('GIT_') || key === 'PATH') continue;
    out[key] = value;
  }
  const existingPath = typeof source.PATH === 'string' && source.PATH
    ? source.PATH.split(path.delimiter).filter(Boolean)
    : [];
  const candidates = [
    ...existingPath,
    agyPath ? path.dirname(agyPath) : null,
    ...candidateDirs({ env: source, platform: process.platform }),
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ];
  const seen = new Set();
  const dirs = [];
  for (const dir of candidates) {
    if (typeof dir !== 'string' || !path.isAbsolute(dir)) continue;
    const normalized = path.normalize(dir).replace(/\/+$/, '') || '/';
    if (seen.has(normalized) || !isDirectory(normalized)) continue;
    seen.add(normalized);
    dirs.push(normalized);
  }
  out.PATH = dirs.join(path.delimiter);
  return out;
}

function formatSessionStartContext(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return null;
  const lines = entries
    .filter((entry) => Array.isArray(entry) && typeof entry[0] === 'string' && entry[0] && typeof entry[1] === 'string' && entry[1] !== '')
    .map(([key, value]) => `${key}=${value}`);
  if (lines.length === 0) return null;
  return [
    '[SessionStart: worktree-bootstrap]',
    'Worktree bootstrap completed for this session. These variables are not pre-exported in the shell; pass the values below directly or source the corresponding `.worktree/*.env` file first:',
    ...lines,
  ].join('\n');
}

function injectPromptContext(request, contextText) {
  if (!contextText || !request || typeof request !== 'object' || !request.params || !Array.isArray(request.params.prompt)) {
    return null;
  }
  return {
    ...request,
    params: {
      ...request.params,
      prompt: [{ type: 'text', text: contextText }, ...request.params.prompt],
    },
  };
}

function isProcessGroupAlive(pgid) {
  if (process.platform === 'win32' || !Number.isInteger(pgid) || pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return Boolean(error && error.code === 'EPERM');
  }
}

function killProcessGroup(target, signal) {
  if (!target) return false;
  const child = target.child || target;
  const pgid = Number.isInteger(target.pgid) && target.pgid > 0
    ? target.pgid
    : (Number.isInteger(child?.pid) && child.pid > 0 ? child.pid : null);
  const sig = signal || 'SIGTERM';
  if (process.platform !== 'win32' && pgid) {
    try {
      process.kill(-pgid, sig);
      return true;
    } catch (error) {
      if (error && error.code === 'ESRCH') return false;
    }
  }
  if (!child || child.exitCode !== null || child.signalCode !== null) return false;
  try {
    return Boolean(child.kill(sig));
  } catch {
    return false;
  }
}

function defaultLog(message) {
  try {
    process.stderr.write(message + '\n');
  } catch {
    // ignore stderr write failures
  }
}

function resolvePositiveMs(optionValue, fallbackMs) {
  if (typeof optionValue === 'number' && Number.isFinite(optionValue) && optionValue > 0) {
    return optionValue;
  }
  return fallbackMs;
}

function resolveTimeoutMs(optionValue) {
  const explicit = resolvePositiveMs(optionValue, 0);
  if (explicit > 0) return explicit;
  const envRaw = Number(process.env.AGY_ACP_SESSION_START_TIMEOUT_MS);
  if (Number.isFinite(envRaw) && envRaw > 0) return envRaw;
  return DEFAULT_TIMEOUT_MS;
}

function createSessionStartRunner({
  disabled = process.env.AGY_ACP_DISABLE_SESSION_START === '1' || process.platform === 'win32',
  scriptPath = process.env.AGY_ACP_SESSION_START_SCRIPT || DEFAULT_SCRIPT_PATH,
  timeoutMs,
  stopGraceMs,
  agyPath,
  env,
  log = defaultLog,
} = {}) {
  const effectiveTimeoutMs = resolveTimeoutMs(timeoutMs);
  const effectiveStopGraceMs = resolvePositiveMs(stopGraceMs, STOP_GRACE_MS);
  const resolvedScriptPath = typeof scriptPath === 'string' && scriptPath ? path.resolve(scriptPath) : '';
  const activeByCwd = new Map();
  const activeGroups = new Set();
  let closed = false;

  function clearGroupTimer(group) {
    if (!group.killTimer) return;
    clearTimeout(group.killTimer);
    group.killTimer = null;
  }

  function terminateGroupGracefully(group) {
    if (group.terminating) return;
    group.terminating = true;
    if (!killProcessGroup(group, 'SIGTERM')) {
      activeGroups.delete(group);
      return;
    }
    group.killTimer = setTimeout(() => {
      group.killTimer = null;
      killProcessGroup(group, 'SIGKILL');
      activeGroups.delete(group);
    }, effectiveStopGraceMs);
    group.killTimer.unref();
  }

  function start(cwd) {
    if (disabled || closed || typeof cwd !== 'string' || !path.isAbsolute(cwd) || !isDirectory(cwd)) return null;
    if (!resolvedScriptPath || !isFile(resolvedScriptPath)) return null;

    let key;
    try {
      key = fs.realpathSync(cwd);
    } catch {
      key = path.resolve(cwd);
    }
    if (activeByCwd.has(key)) return activeByCwd.get(key);

    let resolvePromise;
    const job = {
      cwd: key,
      settled: false,
      result: null,
      promise: null,
    };
    job.promise = new Promise((resolve) => {
      resolvePromise = resolve;
    });

    let child;
    try {
      child = spawn('/bin/bash', [resolvedScriptPath], {
        cwd: key,
        env: buildBootstrapEnv(env || process.env, agyPath),
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
    } catch (error) {
      const result = { ok: false, env: [], contextText: null, error: error.message || String(error) };
      job.settled = true;
      job.result = result;
      log(`[agy-acp] worktree bootstrap failed (${result.error}); continuing session without bootstrap env.`);
      resolvePromise(result);
      return job;
    }

    const group = {
      child,
      pgid: Number.isInteger(child.pid) && child.pid > 0 ? child.pid : null,
      terminating: false,
      aborted: false,
      killTimer: null,
      abort: null,
    };
    activeByCwd.set(key, job);
    activeGroups.add(group);

    const envMap = new Map();
    const decoder = new StringDecoder('utf8');
    let pending = '';
    let oversizeLine = false;
    let stderrTail = Buffer.alloc(0);
    let timedOut = false;

    const handleStdoutLine = (rawLine) => {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (!line) return;
      const match = ENV_LINE.exec(line);
      if (!match || match[2].length > MAX_ENV_VALUE_CHARS) return;
      const envKey = match[1];
      const envVal = match[2];
      if (envMap.has(envKey)) {
        envMap.delete(envKey);
      } else if (envMap.size >= MAX_ENV_VARS) {
        envMap.delete(envMap.keys().next().value);
      }
      envMap.set(envKey, envVal);
    };

    const feedStdoutText = (text) => {
      if (!text) return;
      let start = 0;
      let end;
      while ((end = text.indexOf('\n', start)) !== -1) {
        const piece = text.slice(start, end);
        if (!oversizeLine && pending.length + piece.length <= MAX_STDOUT_LINE_CHARS) {
          handleStdoutLine(pending + piece);
        }
        pending = '';
        oversizeLine = false;
        start = end + 1;
      }
      if (!oversizeLine) {
        const tail = text.slice(start);
        if (pending.length + tail.length > MAX_STDOUT_LINE_CHARS) {
          pending = '';
          oversizeLine = true;
        } else {
          pending += tail;
        }
      }
    };

    const settle = (result) => {
      if (job.settled) return;
      job.settled = true;
      job.result = result;
      clearTimeout(timer);
      if (activeByCwd.get(key) === job) activeByCwd.delete(key);
      if (!result.ok && result.error) {
        log(`[agy-acp] worktree bootstrap failed (${result.error}); continuing session without bootstrap env.`);
      }
      resolvePromise(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminateGroupGracefully(group);
      settle({
        ok: false,
        env: [],
        contextText: null,
        error: `timed out after ${Math.round(effectiveTimeoutMs / 1000)}s`,
      });
    }, effectiveTimeoutMs);
    timer.unref();

    group.abort = () => {
      clearTimeout(timer);
      group.aborted = true;
      settle({ ok: false, env: [], contextText: null });
    };

    child.stdout.on('data', (chunk) => {
      feedStdoutText(decoder.write(chunk));
    });

    child.stderr.on('data', (chunk) => {
      stderrTail = stderrTail.length ? Buffer.concat([stderrTail, chunk]) : chunk;
      if (stderrTail.length > MAX_STDERR_TAIL_BYTES) {
        stderrTail = stderrTail.subarray(stderrTail.length - MAX_STDERR_TAIL_BYTES);
      }
    });

    child.on('error', (error) => {
      clearGroupTimer(group);
      activeGroups.delete(group);
      settle({ ok: false, env: [], contextText: null, error: error.message || String(error) });
    });

    child.on('close', (code, signal) => {
      if (!group.terminating || !isProcessGroupAlive(group.pgid)) {
        clearGroupTimer(group);
        activeGroups.delete(group);
      }
      feedStdoutText(decoder.end());
      if (!oversizeLine && pending) handleStdoutLine(pending);
      pending = '';

      if (timedOut || group.aborted || job.settled) return;
      if (code === 0) {
        const entries = [...envMap.entries()];
        settle({ ok: true, env: entries, contextText: formatSessionStartContext(entries) });
        return;
      }
      const stderrText = stderrTail.toString('utf8');
      const lastLine = stderrText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).pop();
      const reason = signal ? `signal ${signal}` : `exit code ${code}`;
      settle({
        ok: false,
        env: [],
        contextText: null,
        error: lastLine ? `${reason}: ${lastLine}` : reason,
      });
    });

    return job;
  }

  function close() {
    closed = true;
    for (const group of [...activeGroups]) {
      if (group.abort) group.abort();
      terminateGroupGracefully(group);
    }
    activeByCwd.clear();
  }

  function killAllNow() {
    closed = true;
    for (const group of [...activeGroups]) {
      if (group.abort) group.abort();
      clearGroupTimer(group);
      killProcessGroup(group, 'SIGKILL');
    }
    activeGroups.clear();
    activeByCwd.clear();
  }

  return {
    enabled: !disabled,
    start,
    close,
    killAllNow,
  };
}

module.exports = {
  DEFAULT_SCRIPT_PATH,
  DEFAULT_TIMEOUT_MS,
  ENV_LINE,
  buildBootstrapEnv,
  createSessionStartRunner,
  formatSessionStartContext,
  injectPromptContext,
  killProcessGroup,
};
