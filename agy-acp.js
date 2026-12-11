'use strict';

/**
 * ACP engine entry for Cindy (`harnesses[].entry`).
 *
 * Cindy starts this file in raw-stdio mode, one process per task. It starts the
 * locally installed `agy acp` (session settings: no paid credits, no telemetry) and relays ACP,
 * adapting Antigravity's HTTP MCP support and adding steering on compatible versions.
 *   stdin  -> agy stdin    (ACP JSON-RPC from Cindy)
 *   agy stdout -> stdout   (ACP JSON-RPC to Cindy)
 *   agy stderr -> stderr   (diagnostics, ends up in the plugin log)
 * When Cindy closes stdin, agy's stdin is closed and agy exits on its own; when agy
 * exits, this process exits with the same code. When this process is asked to stop,
 * agy (and on Windows its whole process tree) is stopped first so nothing is orphaned.
 *
 * Started with `--cindy-remote-workspace` (the task's files and commands are on another
 * computer), the session runs under an agent without Antigravity's own file and command
 * tools, and the ACP messages are relayed by remote-workspace.js instead of byte for byte.
 * Nothing in the user's Antigravity settings is changed.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { StringDecoder } = require('node:string_decoder');
const { createGeneratedImageRelay } = require('./agy-generated-images.js');
const { createVerification } = require('./agy-verification.js');
const { attachSteering, lineTransform } = require('./agy-steering.js');
const { createRequestUsageRelay } = require('./agy-request-usage.js');
const {
  HOST_ROUTED_APP_DATA_DIR_NAME,
  HOST_ROUTING_EXIT_CODE,
  createHostRoutingRelay,
  parseHostModelRouteEnv,
} = require('./agy-host-routing.js');
const {
  ACCOUNT_DIR_EXIT_CODE,
  accountDirProblem,
  ensureAccountSubdirs,
  parseAccountDirArg,
  syncGlobalHooks,
} = require('./agy-account-dir.js');
const { accountErrorRelay, isolationViolationLine } = require('./agy-account-errors.js');
const { isSessionOpen } = require('./agy-mcp.js');
const { acpArgsFor, detectAgy, readCustomAgyConfig, resolveAgy, spawnAgy, killTree } = require('./resolve-agy.js');
const { createSessionStartRunner, injectPromptContext } = require('./agy-session-start.js');
const { createStreamIdleWatchdog, resolveIdleTimeoutMs } = require('./agy-idle-watchdog.js');
const remoteWorkspace = require('./remote-workspace.js');

/** agy normally exits right after stdin closes; force it if it lingers. */
const STDIN_END_GRACE_MS = 5_000;
/** Cindy escalates to a hard kill 2 s after asking us to stop; stay inside that. */
const SIGNAL_GRACE_MS = 1_500;
const FLUSH_TIMEOUT_MS = 2_000;
const NOT_FOUND_EXIT_CODE = 127;
const MAX_ACP_LINE_BYTES = 64 * 1024 * 1024;

function exitAfterStderr(line, code) {
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    process.exit(code);
  };
  try {
    process.stderr.write(line + '\n', finish);
  } catch {
    finish();
  }
  setTimeout(finish, 1_000);
}

function describe(error) {
  if (!error) return 'unknown error';
  return error.code ? `${error.code}: ${error.message}` : String(error.message || error);
}

function exitCodeFor(code, signal) {
  if (typeof code === 'number') return code;
  if (signal && os.constants.signals[signal]) return 128 + os.constants.signals[signal];
  return 1;
}

function boundedSet(map, key, value, max = 64) {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= max) {
    map.delete(map.keys().next().value);
  }
  map.set(key, value);
}

function createHostRoutedTaskLog() {
  const temp = os.tmpdir();
  if (process.platform === 'win32' && /["%!^&|<>]/.test(temp)) return null;
  let dir;
  try {
    dir = fs.mkdtempSync(path.join(temp, 'cindy-agy-host-'));
  } catch {
    return null;
  }
  const taskLog = path.join(dir, 'session.log');
  let disposed = false;
  return {
    taskLog,
    dispose() {
      if (disposed) return;
      disposed = true;
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
      } catch {
        // best effort cleanup
      }
    },
  };
}

function hostRoutedAppDataDir() {
  const home = process.platform === 'win32'
    ? (process.env.USERPROFILE || os.homedir())
    : (process.env.HOME || os.homedir());
  return path.join(home, '.gemini', HOST_ROUTED_APP_DATA_DIR_NAME);
}

async function run(agyPath, options) {
  const hostModelRoute = options && options.hostModelRoute ? options.hostModelRoute : null;
  let acpArgs;
  try {
    acpArgs = acpArgsFor(options);
  } catch (error) {
    exitAfterStderr(`[agy-acp] Cannot use the requested Antigravity account directory (${describe(error)}).`, ACCOUNT_DIR_EXIT_CODE);
    return;
  }

  if (!hostModelRoute && options && options.accountDir) {
    try {
      syncGlobalHooks(options.accountDir);
    } catch (error) {
      process.stderr.write(`[agy-acp] Ignoring global hooks sync error: ${describe(error)}\n`);
    }
  }

  const { readConfigPath, projectDirectories, worktreeGitCommonDir } = require('./project-directories.js');
  let configPath;
  try {
    configPath = readConfigPath();
  } catch (error) {
    process.stderr.write(`[agy-acp] Ignoring invalid local project settings: ${describe(error)}\n`);
  }

  const sessionStart = createSessionStartRunner({ agyPath });
  let sendToAgent = null;
  let abandonSteeringTurn = null;
  let detachSteering = null;
  let stdoutRelay = null;
  const idleTimeoutMs = resolveIdleTimeoutMs({
    onError: (error) => {
      process.stderr.write(`[agy-acp] Ignoring invalid idle watchdog settings: ${describe(error)}\n`);
    },
  });
  const idleWatchdog = createStreamIdleWatchdog({
    timeoutMs: idleTimeoutMs,
    log: (line) => {
      try { process.stderr.write(line + '\n'); } catch {}
    },
    onTimeout: ({ sessionId, promptIds, message }) => {
      if (finished || stopCode !== null) return;
      const steeringAbandoned = abandonSteeringTurn?.(sessionId, promptIds) || [];
      if (steeringAbandoned.length) idleWatchdog.forgetTimedOutIds(steeringAbandoned);
      if (sendToAgent) {
        sendToAgent(JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } }) + '\n');
      }
      for (const promptId of promptIds) {
        replyJson({
          jsonrpc: '2.0',
          id: promptId,
          error: { code: -32603, message },
        });
      }
    },
  });

  const verification = hostModelRoute
    ? null
    : createVerification(agyPath, options && options.accountDir ? { accountDir: options.accountDir } : undefined);
  const hostLog = hostModelRoute ? createHostRoutedTaskLog() : null;
  const taskLog = verification ? verification.taskLog : (hostLog ? hostLog.taskLog : null);
  const disposeDiagnostics = () => {
    verification?.dispose();
    hostLog?.dispose();
  };
  let child;
  try {
    child = spawnAgy(agyPath, acpArgs, {
      ...options,
      ...(taskLog ? { logFile: taskLog } : {}),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (error) {
    disposeDiagnostics();
    idleWatchdog.close();
    sessionStart.killAllNow();
    exitAfterStderr(`[agy-acp] Could not start Antigravity at ${agyPath} (${describe(error)}).`, NOT_FOUND_EXIT_CODE);
    return;
  }

  let initializeId;
  let sessionCapabilities;
  let nextOpenToken = 0;
  const pendingOpenJobs = new Map();
  const sessionJobs = new Map();
  const latestTokenBySession = new Map();
  let childExited = false;
  let finished = false;
  let stopCode = null;
  let forceTimer = null;

  const invalidateSessionOpen = (sid, minToken) => {
    if (!sid) return;
    const prev = latestTokenBySession.get(sid) || 0;
    if (minToken > prev) boundedSet(latestTokenBySession, sid, minToken);
    const existing = sessionJobs.get(sid);
    if (existing && existing.token < minToken) {
      existing.consumed = true;
      sessionJobs.delete(sid);
    }
    for (const [reqId, pendingOpen] of pendingOpenJobs) {
      if (pendingOpen.sessionId === sid && pendingOpen.open.token < minToken) {
        pendingOpen.open.consumed = true;
        pendingOpenJobs.delete(reqId);
      }
    }
  };

  const bindSessionOpen = (sid, open) => {
    if (!sid || !open || open.consumed) return false;
    const latest = latestTokenBySession.get(sid) || 0;
    if (open.token < latest) return false;
    if (open.token > latest) boundedSet(latestTokenBySession, sid, open.token);
    boundedSet(sessionJobs, sid, open);
    return true;
  };

  const finish = (code) => {
    if (finished) return;
    finished = true;
    clearTimeout(forceTimer);
    verification?.cancel?.();
    idleWatchdog.close();
    sessionStart.killAllNow();
    detachSteering?.();
    const done = () => process.exit(code);
    const flushStdout = () => {
      if (process.stdout.writableLength > 0) process.stdout.write('', done);
      else done();
    };
    const flushOutput = () => {
      if (output.readableEnded) {
        flushStdout();
        return;
      }
      output.once('end', flushStdout);
      if (!output.writableEnded) output.end();
    };
    setTimeout(done, FLUSH_TIMEOUT_MS);
    // When agy exits by itself, Cindy gets everything it wrote first: part of it can still be
    // inside the steering relay or output line transform. After a stop nobody is waiting for it any more.
    if (stopCode !== null || !stdoutRelay) flushStdout();
    else if (stdoutRelay.readableEnded) flushOutput();
    else stdoutRelay.once('end', flushOutput);
  };

  const terminate = () => {
    if (childExited) return;
    if (process.platform === 'win32') {
      killTree(child);
      return;
    }
    killTree(child, 'SIGTERM');
    setTimeout(() => {
      if (!childExited) killTree(child, 'SIGKILL');
    }, SIGNAL_GRACE_MS).unref();
  };

  const stop = (signal) => {
    if (stopCode !== null) return;
    stopCode = 128 + (os.constants.signals[signal] || os.constants.signals.SIGTERM);
    idleWatchdog.close();
    sessionStart.close();
    terminate();
    verification?.cancel?.();
    setTimeout(() => finish(stopCode), SIGNAL_GRACE_MS + 300).unref();
  };

  // agy -> Cindy. Frames end at LF; Unicode line separators may appear inside JSON strings.
  const output = lineTransform((line) => {
    let message;
    try { message = JSON.parse(line); } catch {}
    if (message?.id !== undefined && message.method === undefined && message.id === initializeId) {
      // agy 1.5.14 reports these under agentCapabilities; older shapes put them on the result.
      const agentCapabilities = message.result?.agentCapabilities ?? {};
      const capabilities = agentCapabilities.sessionCapabilities ?? agentCapabilities.session_capabilities
        ?? message.result?.sessionCapabilities ?? message.result?.session_capabilities;
      if (capabilities && typeof capabilities === 'object') sessionCapabilities = capabilities;
    }
    if (message?.id !== undefined && message.method === undefined && pendingOpenJobs.has(message.id)) {
      const pending = pendingOpenJobs.get(message.id);
      pendingOpenJobs.delete(message.id);
      const okResult = message.error === undefined && 'result' in message;
      const resultSid = message.result && typeof message.result === 'object' && !Array.isArray(message.result)
        && typeof message.result.sessionId === 'string' && message.result.sessionId
        ? message.result.sessionId
        : null;
      const sid = resultSid || pending.sessionId;
      if (okResult && sid && !pending.open.consumed) {
        if (pending.sessionId && resultSid && pending.sessionId !== resultSid
            && sessionJobs.get(pending.sessionId)?.token === pending.open.token) {
          sessionJobs.delete(pending.sessionId);
        }
        bindSessionOpen(sid, pending.open);
      } else if (!okResult && pending.sessionId && sessionJobs.get(pending.sessionId)?.token === pending.open.token) {
        sessionJobs.delete(pending.sessionId);
      }
    }
    if (idleWatchdog.shouldDropTimedOutMessage(message)) return null;
    return idleWatchdog.transformAgentMessage(message, line);
  });
  output.on('error', () => stop('SIGTERM'));
  output.pipe(process.stdout, { end: false });

  function replyJson(message) {
    if (finished || stopCode !== null || output.readableEnded || output.destroyed) return;
    try {
      output.push(JSON.stringify(message) + '\n');
    } catch {
      // ignore
    }
  }

  function reject(id, message) {
    replyJson({ jsonrpc: '2.0', id, error: { code: -32602, message } });
  }

  // Cindy -> agy. Rewrites session-open frames (project directories and linked-worktree .git),
  // starts local SessionStart bootstrap in parallel, and injects bootstrap context ahead of the first prompt.
  const inputStream = new PassThrough();
  const input = inputStream;
  {
    input.on('error', () => stop('SIGTERM'));

    const waitingBySession = new Map();
    const decoder = new StringDecoder('utf8');
    let pendingParts = [];
    let pendingBytes = 0;
    let stdinStopped = false;

    const clearPending = () => {
      pendingParts = [];
      pendingBytes = 0;
    };

    const failStdin = (error) => {
      if (stdinStopped) return;
      stdinStopped = true;
      clearPending();
      process.stdin.pause();
      inputStream.destroy(error);
    };

    const writeToAgent = (data) => {
      if (stdinStopped || finished || stopCode !== null || inputStream.writableEnded || inputStream.destroyed) return;
      if (!inputStream.write(data) && !process.stdin.isPaused()) {
        process.stdin.pause();
        inputStream.once('drain', () => {
          if (!stdinStopped && !finished && stopCode === null) process.stdin.resume();
        });
      }
    };
    sendToAgent = writeToAgent;

    const emitPromptWithResult = (request, rawLine, result) => {
      idleWatchdog.trackClientMessage(request);
      const rewritten = result?.contextText ? injectPromptContext(request, result.contextText) : null;
      writeToAgent(rewritten ? JSON.stringify(rewritten) + '\n' : rawLine);
    };

    const replayQueue = (sid, queue) => {
      for (let i = 0; i < queue.length; i += 1) {
        if (stdinStopped || finished || stopCode !== null) break;
        if (waitingBySession.has(sid)) {
          waitingBySession.get(sid).queue.push(...queue.slice(i));
          break;
        }
        handleLine(queue[i].rawLine);
      }
    };

    const handleSessionPrompt = (request, rawLine, sid) => {
      const binding = sessionJobs.get(sid);
      if (!binding || binding.consumed) {
        idleWatchdog.trackClientMessage(request);
        writeToAgent(rawLine);
        return;
      }
      binding.consumed = true;
      sessionJobs.delete(sid);
      if (binding.job.settled) {
        emitPromptWithResult(request, rawLine, binding.job.result);
        return;
      }
      const entry = { sessionId: sid, request, rawLine, open: binding, cancelled: false, queue: [] };
      waitingBySession.set(sid, entry);
      binding.job.promise.then((result) => {
        if (entry.cancelled || stdinStopped || finished || stopCode !== null) return;
        try {
          if (waitingBySession.get(sid) === entry) waitingBySession.delete(sid);
          emitPromptWithResult(entry.request, entry.rawLine, result);
          replayQueue(sid, entry.queue);
        } catch (error) {
          failStdin(error);
        }
      });
    };

    const handleLine = (line) => {
      if (stdinStopped || finished || stopCode !== null) return;
      let request;
      try { request = JSON.parse(line); } catch {
        writeToAgent(line);
        return;
      }
      if (request?.method === undefined && request?.id !== undefined) {
        idleWatchdog.trackClientMessage(request);
        writeToAgent(line);
        return;
      }
      if (request?.method === 'initialize') {
        if (initializeId === undefined) initializeId = request.id;
        idleWatchdog.trackClientMessage(request);
        writeToAgent(line);
        return;
      }
      const sid = typeof request?.params?.sessionId === 'string' && request.params.sessionId
        ? request.params.sessionId
        : null;
      if (request?.method === 'session/cancel' && sid && waitingBySession.has(sid)) {
        const entry = waitingBySession.get(sid);
        waitingBySession.delete(sid);
        entry.cancelled = true;
        if (entry.open.token >= (latestTokenBySession.get(sid) || 0)) {
          entry.open.consumed = false;
          bindSessionOpen(sid, entry.open);
        }
        if (entry.request.id !== undefined) {
          replyJson({ jsonrpc: '2.0', id: entry.request.id, result: { stopReason: 'cancelled' } });
        }
        for (let i = 0; i < entry.queue.length; i += 1) {
          if (stdinStopped || finished || stopCode !== null) break;
          if (waitingBySession.has(sid)) {
            waitingBySession.get(sid).queue.push(...entry.queue.slice(i));
            break;
          }
          const { request: qReq, rawLine: qLine } = entry.queue[i];
          if (qReq?.method === '_session/steering') {
            if (qReq.id !== undefined) {
              replyJson({ jsonrpc: '2.0', id: qReq.id, result: { outcome: 'promptRequired', reason: 'noRunningTurn' } });
            }
            continue;
          }
          handleLine(qLine);
        }
        return;
      }
      if (request?.method === 'session/close' && sid) {
        idleWatchdog.trackClientMessage(request);
        invalidateSessionOpen(sid, ++nextOpenToken);
        const entry = waitingBySession.get(sid);
        if (entry) {
          waitingBySession.delete(sid);
          entry.cancelled = true;
          if (entry.request.id !== undefined) {
            replyJson({ jsonrpc: '2.0', id: entry.request.id, result: { stopReason: 'cancelled' } });
          }
          for (const { request: qReq } of entry.queue) {
            if (qReq?.method === '_session/steering' && qReq.id !== undefined) {
              replyJson({ jsonrpc: '2.0', id: qReq.id, result: { outcome: 'promptRequired', reason: 'noRunningTurn' } });
            } else if (qReq?.method === 'session/prompt' && qReq.id !== undefined) {
              replyJson({ jsonrpc: '2.0', id: qReq.id, result: { stopReason: 'cancelled' } });
            } else if (qReq && qReq.id !== undefined) {
              replyJson({ jsonrpc: '2.0', id: qReq.id, error: { code: -32603, message: 'Session closed' } });
            }
          }
        }
        writeToAgent(line);
        return;
      }
      if (sid && waitingBySession.has(sid)) {
        waitingBySession.get(sid).queue.push({ request, rawLine: line });
        return;
      }
      if (request?.method === 'session/prompt' && sid) {
        handleSessionPrompt(request, line, sid);
        return;
      }
      if (!isSessionOpen(request?.method)) {
        idleWatchdog.trackClientMessage(request);
        writeToAgent(line);
        return;
      }
      let nextParams = null;
      let directories = [];
      if (configPath) {
        try {
          directories = projectDirectories(configPath, request.params?.cwd);
        } catch (error) {
          reject(request.id, describe(error));
          return;
        }
      }
      const supportsAdditionalDirs = Boolean(sessionCapabilities && ('additionalDirectories' in sessionCapabilities));
      if (directories.length && !supportsAdditionalDirs) {
        reject(request.id, 'This Antigravity version does not accept additional directories; update the Antigravity CLI to open this project.');
        return;
      }
      const worktreeGitDir = supportsAdditionalDirs ? worktreeGitCommonDir(request.params?.cwd) : null;
      const mergedExtraDirs = worktreeGitDir ? [...directories, worktreeGitDir] : directories;
      if (mergedExtraDirs.length) {
        const existing = Array.isArray(request.params?.additionalDirectories) ? request.params.additionalDirectories : [];
        nextParams = {
          ...(request.params || {}),
          additionalDirectories: [...new Set([...existing, ...mergedExtraDirs])],
        };
      }
      const openToken = sessionStart.enabled || sid ? ++nextOpenToken : 0;
      if (sid) invalidateSessionOpen(sid, openToken);
      if (sessionStart.enabled && typeof request.params?.cwd === 'string' && request.params.cwd) {
        const job = sessionStart.start(request.params.cwd);
        if (job) {
          const open = { job, token: openToken, consumed: false };
          if (sid) bindSessionOpen(sid, open);
          if (request.id !== undefined) boundedSet(pendingOpenJobs, request.id, { sessionId: sid, open });
        }
      }
      idleWatchdog.trackClientMessage(request);
      writeToAgent(nextParams ? JSON.stringify({ ...request, params: nextParams }) + '\n' : line);
    };

    process.stdin.on('data', (chunk) => {
      if (stdinStopped || finished || stopCode !== null) return;
      try {
        const decoded = decoder.write(chunk);
        if (!decoded) return;
        let start = 0;
        let end;
        while ((end = decoded.indexOf('\n', start)) !== -1) {
          if (stdinStopped || finished || stopCode !== null) {
            clearPending();
            return;
          }
          const tail = decoded.slice(start, end + 1);
          const tailBytes = Buffer.byteLength(tail);
          if (pendingBytes + tailBytes > MAX_ACP_LINE_BYTES) {
            failStdin(new Error('ACP line exceeds 64 MiB'));
            return;
          }
          const line = pendingParts.length ? pendingParts.join('') + tail : tail;
          pendingParts = [];
          pendingBytes = 0;
          start = end + 1;
          handleLine(line);
        }
        if (stdinStopped || finished || stopCode !== null) {
          clearPending();
          return;
        }
        if (start < decoded.length) {
          const rest = start === 0 ? decoded : decoded.slice(start);
          pendingBytes += Buffer.byteLength(rest);
          if (pendingBytes > MAX_ACP_LINE_BYTES) {
            failStdin(new Error('ACP line exceeds 64 MiB'));
            return;
          }
          pendingParts.push(rest);
        }
      } catch (error) {
        failStdin(error);
      }
    });
    process.stdin.on('end', () => {
      const trailing = stdinStopped || finished || stopCode !== null
        ? ''
        : (pendingParts.length ? pendingParts.join('') : '') + decoder.end();
      clearPending();
      idleWatchdog.close();
      const hadWaiting = waitingBySession.size > 0;
      for (const entry of waitingBySession.values()) {
        entry.cancelled = true;
      }
      waitingBySession.clear();
      sessionStart.close();
      if (!stdinStopped && !hadWaiting && trailing) writeToAgent(trailing);
      stdinStopped = true;
      if (!inputStream.destroyed && !inputStream.writableEnded) inputStream.end();
    });
    process.stdin.on('error', () => stop('SIGTERM'));
  }

  const hostRoutingRelay = hostModelRoute ? createHostRoutingRelay(hostModelRoute) : null;
  const effectiveAppDataDir = hostModelRoute
    ? hostRoutedAppDataDir()
    : remoteWorkspace.sourceAppDataDir(options && options.accountDir ? { accountDir: options.accountDir } : undefined);
  const steeringAttachment = attachSteering(
    input,
    output,
    child,
    () => stop('SIGTERM'),
    accountErrorRelay(Date.now, {
      ...(taskLog ? { taskLog } : {}),
      ...(hostModelRoute ? { hostRouted: true } : {}),
      ...(!hostModelRoute && options && options.accountDir ? {
        accountDir: options.accountDir,
        onIsolationViolation: (violation) => {
          try {
            process.stderr.write(isolationViolationLine(violation));
          } catch { /* ignore */ }
          setImmediate(() => stop('SIGTERM'));
        },
      } : {}),
    }),
    verification,
    createRequestUsageRelay(
      hostModelRoute
        ? { appDataDir: effectiveAppDataDir }
        : (options && options.accountDir ? { accountDir: options.accountDir } : undefined),
    ),
    (push) => createGeneratedImageRelay({
      conversationDir: (sessionId) => path.join(effectiveAppDataDir, 'brain', sessionId),
      push,
      log: (text) => {
        try {
          process.stderr.write(`[agy-acp] ${text}\n`);
        } catch { /* ignore */ }
      },
    }),
    hostRoutingRelay,
  );
  detachSteering = steeringAttachment.detach;
  stdoutRelay = steeringAttachment.relay;
  abandonSteeringTurn = steeringAttachment.abandonTurn;

  child.on('error', (error) => {
    if (child.pid === undefined) {
      // Never started (missing file, permission denied): there will be no exit event.
      childExited = true;
      finished = true;
      disposeDiagnostics();
      idleWatchdog.close();
      sessionStart.killAllNow();
      exitAfterStderr(`[agy-acp] Could not start Antigravity at ${agyPath} (${describe(error)}).`, NOT_FOUND_EXIT_CODE);
      return;
    }
    process.stderr.write(`[agy-acp] Antigravity process error: ${describe(error)}\n`);
  });

  child.on('exit', (code, signal) => {
    childExited = true;
    const status = stopCode !== null ? stopCode : exitCodeFor(code, signal);
    // Let the remaining stdout bytes reach Cindy, but don't wait forever for pipes
    // that a grandchild may still hold open.
    const closeTimer = setTimeout(() => finish(status), FLUSH_TIMEOUT_MS);
    child.once('close', () => {
      clearTimeout(closeTimer);
      finish(status);
    });
  });
  child.stdin.on('error', () => {
    // EPIPE after agy exited; the exit handler takes care of shutting down.
  });
  child.stderr.pipe(process.stderr, { end: false });

  process.stdin.on('end', () => {
    // pipe() has already ended agy's stdin; agy treats that as disconnect.
    if (childExited || forceTimer) return;
    forceTimer = setTimeout(terminate, STDIN_END_GRACE_MS);
    forceTimer.unref();
  });
  process.stdout.on('error', () => {
    // Cindy stopped reading: nobody can receive ACP output any more.
    stop('SIGTERM');
  });

  const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'];
  if (process.platform === 'win32') signals.push('SIGBREAK');
  for (const signal of signals) process.on(signal, () => stop(signal));
  process.on('disconnect', () => stop('SIGTERM'));
  process.on('uncaughtException', (error) => {
    try {
      process.stderr.write(`[agy-acp] internal error: ${describe(error)}\n`);
    } catch {
      // ignore
    }
    stop('SIGTERM');
  });
  // Last line of defence for any exit path: never leave agy running.
  process.on('exit', () => {
    sessionStart.killAllNow();
    if (!childExited) killTree(child, 'SIGKILL');
    disposeDiagnostics();
  });
}

const NOT_FOUND_MESSAGE =
  '[agy-acp] The Antigravity CLI (agy) was not found on this computer. Install it from https://antigravity.google, then start the task again.';

function missingAgyMessage() {
  const cfg = readCustomAgyConfig();
  if (cfg.kind === 'configured') {
    return `[agy-acp] The configured Antigravity CLI path (${cfg.path}) was not found or is not executable. Update or clear the custom path in Antigravity plugin settings.`;
  }
  if (cfg.kind === 'invalid') {
    return '[agy-acp] The Antigravity custom path configuration could not be read. Update or clear the custom path in Antigravity plugin settings.';
  }
  return NOT_FOUND_MESSAGE;
}

/**
 * The project is on another computer: only an agy that is known to honour the restricted agent
 * may run the task. Any doubt ends here, before agy sees a single message.
 */
async function runRemoteWorkspace(options) {
  const found = await detectAgy();
  if (!found.path) {
    exitAfterStderr(missingAgyMessage(), NOT_FOUND_EXIT_CODE);
    return;
  }
  if (!found.available) {
    exitAfterStderr(`[agy-acp] The Antigravity CLI at ${found.path} could not be run (${found.detail || 'unknown reason'}).`, NOT_FOUND_EXIT_CODE);
    return;
  }
  if (!remoteWorkspace.versionSupported(found.version)) {
    exitAfterStderr(
      `[agy-acp] Antigravity ${found.version || '(unknown version)'} cannot run a task whose files are on another computer; it needs ${remoteWorkspace.MIN_VERSION.join('.')} or later. It was not started.`,
      remoteWorkspace.REMOTE_WORKSPACE_EXIT_CODE,
    );
    return;
  }
  let acpArgs;
  try {
    acpArgs = acpArgsFor(options);
  } catch (error) {
    exitAfterStderr(`[agy-acp] Cannot use the requested Antigravity account directory (${describe(error)}).`, ACCOUNT_DIR_EXIT_CODE);
    return;
  }
  remoteWorkspace.startRemoteWorkspace(found.path, {
    acpArgs,
    ...(options && options.accountDir ? { accountDir: options.accountDir } : {}),
    agyVersion: found.version,
    guest: remoteWorkspace.isGuestWorkspaceLaunch(process.argv),
    spawnAgy,
    killTree,
    exitAfterStderr,
    describe,
    exitCodeFor,
    notFoundExitCode: NOT_FOUND_EXIT_CODE,
    timings: { stdinEndGrace: STDIN_END_GRACE_MS, signalGrace: SIGNAL_GRACE_MS, flush: FLUSH_TIMEOUT_MS },
  });
}

function resolveAccountLaunchOptions() {
  const parsed = parseAccountDirArg(process.argv);
  if (!parsed.present) return {};
  if (parsed.error) {
    exitAfterStderr(`[agy-acp] Invalid account directory argument: ${parsed.error}.`, ACCOUNT_DIR_EXIT_CODE);
    return null;
  }
  const problem = accountDirProblem(parsed.accountDir);
  if (problem) {
    exitAfterStderr(`[agy-acp] Account directory is unavailable (${problem}); refusing to fall back to the default login.`, ACCOUNT_DIR_EXIT_CODE);
    return null;
  }
  try {
    ensureAccountSubdirs(parsed.accountDir);
  } catch (error) {
    exitAfterStderr(`[agy-acp] Could not prepare account directory (${describe(error)}); refusing to fall back to the default login.`, ACCOUNT_DIR_EXIT_CODE);
    return null;
  }
  return { accountDir: parsed.accountDir };
}

const hostModelRoute = parseHostModelRouteEnv(process.env);
if (hostModelRoute.active) {
  if (!hostModelRoute.ok) {
    exitAfterStderr(`[agy-acp] ${hostModelRoute.error}`, HOST_ROUTING_EXIT_CODE);
  } else if (parseAccountDirArg(process.argv).present) {
    exitAfterStderr('[agy-acp] Host model routing cannot be combined with an Antigravity account directory.', HOST_ROUTING_EXIT_CODE);
  } else if (remoteWorkspace.isRemoteWorkspaceLaunch(process.argv)) {
    exitAfterStderr('[agy-acp] Host model routing is only supported for local Antigravity tasks.', HOST_ROUTING_EXIT_CODE);
  } else {
    const agyPath = resolveAgy();
    if (agyPath) {
      run(agyPath, { hostModelRoute }).catch((error) => {
        exitAfterStderr(`[agy-acp] Failed to start Antigravity bridge (${describe(error)}).`, NOT_FOUND_EXIT_CODE);
      });
    } else exitAfterStderr(missingAgyMessage(), NOT_FOUND_EXIT_CODE);
  }
} else {
  const accountOptions = resolveAccountLaunchOptions();
  if (accountOptions !== null) {
    if (remoteWorkspace.isRemoteWorkspaceLaunch(process.argv)) {
      runRemoteWorkspace(accountOptions);
    } else {
      const agyPath = resolveAgy();
      if (agyPath) {
        run(agyPath, accountOptions).catch((error) => {
          exitAfterStderr(`[agy-acp] Failed to start Antigravity bridge (${describe(error)}).`, NOT_FOUND_EXIT_CODE);
        });
      } else exitAfterStderr(missingAgyMessage(), NOT_FOUND_EXIT_CODE);
    }
  }
}
