// Run: node --test
//
// Exercises the real entry files (worker.js, agy-acp.js) as child processes against
// a fake `agy` placed on PATH (a Node script plus a `.cmd` wrapper on Windows or a
// `sh` wrapper elsewhere). Each test gets its own temp directory, HOME and PATH, so
// the tests run in parallel and do not see a real agy installation.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const isWin = process.platform === 'win32';

const RESULT_JSON =
  '{"protocolVersion":1,"agentCapabilities":{"loadSession":false,"promptCapabilities":{"image":false},' +
  '"sessionCapabilities":{"additionalDirectories":{}}},' +
  '"agentInfo":{"name":"fake-agy","title":"假 AGY ✓","version":"0.2.2"},"authMethods":[]}';
const INITIALIZE =
  '{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{}}}\n';
const EXPECTED_RESPONSE = Buffer.from(`{"jsonrpc":"2.0","id":0,"result":${RESULT_JSON}}\n`, 'utf8');
const FOLLOWUP_REQUEST = '{"jsonrpc":"2.0","id":1,"method":"ping","params":{}}\n';
const EXPECTED_FOLLOWUP = Buffer.from('{"jsonrpc":"2.0","id":1,"result":{"ok":"假 AGY ✓"}}\n', 'utf8');

const EXPECTED_ACP_ARGS = ['--settings', '{"useG1Credits":false}', 'acp', '--disable-telemetry'];

const FAKE_AGY_SOURCE = `'use strict';
const fs = require('node:fs');
const args = process.argv.slice(2);
if (process.env.FAKE_AGY_IGNORE_TERM === '1') process.on('SIGTERM', () => {});
// A pinned FAKE_AGY_VERSION (custom-path test) makes usage report that version; otherwise the generic block below answers.
if (process.env.FAKE_AGY_VERSION && args.includes('/usage')) {
  process.stdout.write(JSON.stringify({ status: 'SUCCESS', num_turns: 0,
    command: { name: 'usage', data: { groups: [{ name: process.env.FAKE_AGY_VERSION, buckets: [{ window: '5h', remaining_fraction: 0.75 }] }] } } }));
  process.exit(0);
}
if (args.at(-1) === '/usage') {
  if (process.env.FAKE_AGY_LAUNCHFILE) {
    fs.writeFileSync(process.env.FAKE_AGY_LAUNCHFILE, process.env.AGY_CLI_DISABLE_AUTO_UPDATE ?? '');
  }
  const groups = [{ name: 'Test', buckets: [{ window: 'weekly', remaining_fraction: 0.5 }] }];
  process.stdout.write(JSON.stringify({ status: 'SUCCESS', num_turns: 0, command: { name: 'usage', data: { groups } } }));
  process.exit(0);
}
if (args.length === 1 && args[0] === '--version') {
  if (process.env.FAKE_AGY_BROKEN === '1') {
    process.stderr.write('agy requires Node.js >= 24.9.0\\n');
    process.exit(1);
  }
  process.stdout.write('agy ' + (process.env.FAKE_AGY_VERSION || '0.2.2') + '\\n');
  process.exit(0);
}
// Remote-workspace mode: the session process runs under the restricted agent of its working directory.
const REMOTE_ARGS = ${JSON.stringify(JSON.stringify([...EXPECTED_ACP_ARGS, '--agent', 'cindy-remote']))};
if (JSON.stringify(args) === REMOTE_ARGS) {
  const record = (extra) => fs.writeFileSync(process.env.FAKE_AGY_LAUNCHFILE, JSON.stringify(Object.assign({
    args, cwd: process.cwd(), files: fs.readdirSync(process.cwd()),
    definition: fs.readFileSync('.agents/agents/cindy-remote.md', 'utf8'),
  }, extra)));
  record({});
  if (process.env.FAKE_AGY_PIDFILE) fs.writeFileSync(process.env.FAKE_AGY_PIDFILE, String(process.pid));
  const send = (message) => process.stdout.write(JSON.stringify(Object.assign({ jsonrpc: '2.0' }, message)) + '\\n');
  const MCP_CALL = { toolCallId: 'call-1', name: 'call_mcp_tool', kind: 'execute', title: 'MCP Tool Bash',
    args: { Arguments: { command: 'ls' }, ServerName: 'cindy_exec', ToolName: 'Bash' },
    rawInput: { Arguments: { command: 'ls' }, ServerName: 'cindy_exec', ToolName: 'Bash' } };
  // In a resumed session agy 1.5.13 reports the same call as a tool of its own name, with a summary it adds.
  const DIRECT_CALL = { toolCallId: 'call-1', name: 'mcp_cindy_exec_Bash', kind: 'other', title: 'Run mcp_cindy_exec_Bash',
    args: { command: 'ls', toolSummary: 'List files' }, rawInput: { command: 'ls', toolSummary: 'List files' } };
  let call = MCP_CALL;
  let promptId = null;
  let lines = '';
  process.stdin.on('data', (chunk) => {
    lines += chunk.toString('utf8');
    let index;
    while ((index = lines.indexOf('\\n')) !== -1) {
      const line = lines.slice(0, index);
      lines = lines.slice(index + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      if (message.method === 'initialize') {
        send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] } });
      } else if (message.method === 'session/new' || message.method === 'session/resume') {
        record({ method: message.method, session: message.params });
        if (message.method === 'session/resume') call = DIRECT_CALL;
        send({ id: message.id, result: { sessionId: 'sess-1', configOptions: [] } });
      } else if (message.method === 'session/prompt' && process.env.FAKE_AGY_SCRIPT === 'native') {
        // An agy that ignored the agent's tool list: one of its own tools runs, and the turn stays open.
        send({ method: 'session/update', params: { sessionId: 'sess-1', update: { sessionUpdate: 'tool_call', toolCallId: 'call-n',
          name: 'write_to_file', kind: 'edit', title: 'note.txt', status: 'in_progress' } } });
      } else if (message.method === 'session/prompt') {
        promptId = message.id;
        send({ id: 'perm-1', method: 'session/request_permission', params: { sessionId: 'sess-1',
          toolCall: Object.assign({ sessionUpdate: 'tool_call', status: 'pending' }, call),
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] } });
      } else if (message.id === 'perm-1') {
        send({ method: 'session/update', params: { sessionId: 'sess-1', update: Object.assign({ sessionUpdate: 'tool_call', status: 'in_progress' }, call) } });
        // A later update without the arguments still carries agy's own name for the call.
        send({ method: 'session/update', params: { sessionId: 'sess-1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'call-1',
          kind: call.kind, title: call.title, status: 'completed', rawOutput: 'a.txt\\n' } } });
        send({ id: promptId, result: { stopReason: 'end_turn', answered: message.result.outcome.optionId } });
      }
    }
  });
  process.stdin.on('end', () => process.stdout.write('', () => process.exit(0)));
  return;
}
// The arguments Cindy's entry must use: session settings (no paid credits), ACP, no telemetry.
const SKIP_ARG = '--dangerously-skip-permissions';
const expectedAcpArgs = process.env.FAKE_AGY_ALLOW_SKIP_PERMISSIONS === '1' && args.at(-1) === SKIP_ARG
  ? ${JSON.stringify(JSON.stringify([...EXPECTED_ACP_ARGS, '--dangerously-skip-permissions']))}
  : ${JSON.stringify(JSON.stringify(EXPECTED_ACP_ARGS))};
if (JSON.stringify(args) !== expectedAcpArgs) {
  process.stderr.write('fake-agy: unexpected arguments ' + JSON.stringify(args) + '\\n');
  process.exit(2);
}
if (process.env.FAKE_AGY_ARGSFILE) fs.writeFileSync(process.env.FAKE_AGY_ARGSFILE, JSON.stringify(args));
if (process.env.FAKE_AGY_PIDFILE) fs.writeFileSync(process.env.FAKE_AGY_PIDFILE, String(process.pid));
if (process.env.FAKE_AGY_HOLD_TERM === '1') {
  process.on('SIGTERM', () => {
    if (process.env.FAKE_AGY_TERM_FILE) fs.writeFileSync(process.env.FAKE_AGY_TERM_FILE, 'term');
  });
}
// An agy that dies before answering ACP (e.g. a broken update).
if (process.env.FAKE_AGY_CRASH === '1') process.exit(3);
process.stderr.write('fake-agy: ready\\n');
const STATE = process.env.FAKE_AGY_STATE;
if (STATE) {
  // Sign-in mode: an agent that offers Google sign-in and logout (like agy 1.5.12), keeps its sign-in
  // in FAKE_AGY_STATE and logs every ACP method it receives to FAKE_AGY_STATE + '.log'.
  const signedIn = () => fs.existsSync(STATE) && fs.readFileSync(STATE, 'utf8') === 'signed-in';
  const TIER = { antigravity: { tier: { name: 'Google AI Pro', id: 'g1-pro-tier', upgradeUri: 'https://example.test/upgrade' } } };
  const send = (message) => process.stdout.write(JSON.stringify(Object.assign({ jsonrpc: '2.0' }, message)) + '\\n');
  const authRequired = (id) => send({ id, error: { code: -32000, message: 'Authentication required' } });
  let lines = '';
  process.stdin.on('data', (chunk) => {
    lines += chunk.toString('utf8');
    let index;
    while ((index = lines.indexOf('\\n')) !== -1) {
      const line = lines.slice(0, index);
      lines = lines.slice(index + 1);
      if (!line.trim()) continue;
      const { id, method, params } = JSON.parse(line);
      fs.appendFileSync(STATE + '.log', method + (method === 'authenticate' ? ':' + params.methodId : '') + '\\n');
      if (method === 'initialize') {
        if (process.env.FAKE_AGY_LOGIN === 'hang-init') continue;
        send({ id, result: { protocolVersion: 1, authMethods: [{ id: 'oauth-personal', name: 'Log in with Google' }],
          agentCapabilities: { auth: { logout: {} }, sessionCapabilities: { list: {}, resume: {}, close: {} } } } });
      } else if (method === 'authenticate') {
        if (params.methodId !== 'oauth-personal') send({ id, error: { code: -32602, message: 'Unsupported auth method' } });
        else if (process.env.FAKE_AGY_LOGIN !== 'hang') {
          fs.writeFileSync(STATE, 'signed-in');
          send({ id, result: { _meta: TIER } });
        }
      } else if (method === 'logout') {
        fs.writeFileSync(STATE, 'signed-out');
        send({ id, result: {} });
      } else if (method === 'session/list' || method === 'session/resume') {
        if (!signedIn()) authRequired(id);
        else send({ id, result: method === 'session/list' ? { sessions: [] } : { _meta: TIER } });
      } else if (method === 'session/new') {
        if (!signedIn()) authRequired(id);
        else send({ id, result: { sessionId: 'fake-session', configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: 'fake-model',
          options: [{ value: 'fake-model', name: 'Fake ' + (process.env.FAKE_AGY_VERSION || '0.2.2') }] }] } });
      } else {
        send({ id, result: {} });
      }
    }
  });
  process.stdin.on('end', () => process.exit(0));
}
const RESULT_JSON = ${JSON.stringify(RESULT_JSON)};
let buffered = '';
if (!STATE) process.stdin.on('data', (chunk) => {
  buffered += chunk.toString('utf8');
  let index;
  while ((index = buffered.indexOf('\\n')) !== -1) {
    const line = buffered.slice(0, index);
    buffered = buffered.slice(index + 1);
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    let bytes;
    if (message.method === 'initialize') {
      let result = RESULT_JSON;
      if (process.env.FAKE_AGY_NO_SESSION_DIRS === '1') {
        const info = JSON.parse(result);
        delete info.agentCapabilities.sessionCapabilities;
        result = JSON.stringify(info);
      }
      if (process.env.FAKE_AGY_STEERING === '1') {
        const info = JSON.parse(result);
        info.agentInfo.name = 'Antigravity ACP Server';
        info.agentInfo.version = '1.5.14';
        result = JSON.stringify(info);
      }
      bytes = Buffer.from('{"jsonrpc":"2.0","id":' + JSON.stringify(message.id) + ',"result":' + result + '}\\n', 'utf8');
    } else if (message.method === 'session/resume') {
      if (process.env.FAKE_AGY_ALLOW_RESUME === '1') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { sessionId: message.params.sessionId, cwd: message.params.cwd } }) + '\\n');
        continue;
      }
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'Unknown session' } }) + '\\n');
      continue;
    } else if (message.method === 'session/new' || message.method === 'session/load') {
      if (message.method === 'session/load' && process.env.FAKE_AGY_NULL_LOAD_RESULT === '1') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: null }) + '\\n');
        continue;
      }
      const result = { cwd: message.params.cwd, additionalDirectories: message.params.additionalDirectories ?? [] };
      if (message.method === 'session/new' && process.env.FAKE_AGY_SESSION_ID) result.sessionId = process.env.FAKE_AGY_SESSION_ID;
      if (message.method === 'session/new' && process.env.FAKE_AGY_SESSION_BY_CWD === '1') {
        result.sessionId = 'sess-' + require('node:path').basename(message.params.cwd);
      }
      if (message.method === 'session/load' && process.env.FAKE_AGY_ECHO_PROMPT === '1') {
        result.sessionId = message.params.testResultSid || message.params.sessionId;
      }
      if (process.env.FAKE_AGY_ECHO_MCP === '1') result.mcpServers = message.params.mcpServers ?? [];
      if (process.env.FAKE_AGY_ECHO_ARGS === '1') result.args = args;
      const outLine = JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\\n';
      if (message.params.testDelayMs > 0) {
        setTimeout(() => process.stdout.write(outLine), message.params.testDelayMs);
      } else {
        process.stdout.write(outLine);
      }
      continue;
    } else if (process.env.FAKE_AGY_ECHO_CLOSE === '1' && message.method === 'session/close') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { closed: message.params.sessionId } }) + '\\n');
      continue;
    } else if (process.env.FAKE_AGY_STEERING === '1' && message.method === 'session/prompt') {
      if (String(message.id).startsWith('cindy-steer-')) {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 4, result: { stopReason: 'cancelled' } }) + '\\n');
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } }) + '\\n');
      }
      continue;
    } else if (process.env.FAKE_AGY_ECHO_PROMPT === '1' && message.method === 'session/prompt') {
      const result = {
        stopReason: 'end_turn',
        sessionId: message.params.sessionId,
        prompt: message.params.prompt,
        markerExists: process.env.FAKE_AGY_CHECK_FILE ? fs.existsSync(process.env.FAKE_AGY_CHECK_FILE) : null,
      };
      if (process.env.FAKE_AGY_PROMPT_LOG) {
        fs.appendFileSync(process.env.FAKE_AGY_PROMPT_LOG, JSON.stringify({ id: message.id, sessionId: message.params.sessionId }) + '\\n');
      }
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\\n');
      continue;
    } else if (message.method === 'fixture/echo') {
      bytes = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: message.params.text }) + String.fromCharCode(10));
    } else if (message.method === 'fixture/callback') {
      const callback = { jsonrpc: '2.0', id: 'from-agy', method: 'fixture/check', params: {} };
      process.stdout.write(JSON.stringify(callback) + String.fromCharCode(10));
      bytes = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} }) + String.fromCharCode(10));
    } else if (message.method === 'ping') {
      bytes = Buffer.from('{"jsonrpc":"2.0","id":' + JSON.stringify(message.id) + ',"result":{"ok":"假 AGY ✓"}}\\n', 'utf8');
    } else {
      continue;
    }
    // Split inside a multi-byte character: the bridge must relay bytes, not text.
    const cut = bytes.indexOf(Buffer.from('\\u2713', 'utf8')) + 1;
    process.stdout.write(bytes.subarray(0, cut));
    setTimeout(() => process.stdout.write(bytes.subarray(cut)), 50);
  }
});
if (!STATE) process.stdin.on('end', () => {
  if (process.env.FAKE_AGY_EOF_FILE) {
    fs.writeFileSync(process.env.FAKE_AGY_EOF_FILE, buffered);
  }
  if (process.env.FAKE_AGY_IGNORE_EOF === '1') {
    setInterval(() => {}, 1000);
    return;
  }
  process.stdout.write('', () => process.exit(0));
});
`;

function makeFixture(t, { withAgy = true, extraEnv = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-acp-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'bin');
  const home = path.join(dir, 'home');
  fs.mkdirSync(bin);
  fs.mkdirSync(home);
  const script = path.join(dir, 'fake-agy.js');
  fs.writeFileSync(script, FAKE_AGY_SOURCE, 'utf8');
  let agyPath = null;
  if (withAgy) {
    if (isWin) {
      agyPath = path.join(bin, 'agy.cmd');
      fs.writeFileSync(agyPath, `@"${process.execPath}" "${script}" %*\r\n`);
    } else {
      agyPath = path.join(bin, 'agy');
      fs.writeFileSync(agyPath, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
      fs.chmodSync(agyPath, 0o755);
    }
  }
  const pidFile = path.join(dir, 'agy.pid');
  const env = { FAKE_AGY_PIDFILE: pidFile, ...extraEnv };
  if (isWin) {
    const systemRoot = process.env.SystemRoot || 'C:\\Windows';
    Object.assign(env, {
      SystemRoot: systemRoot,
      PATH: [bin, path.join(systemRoot, 'System32')].join(';'),
      USERPROFILE: home,
      APPDATA: path.join(home, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
      TEMP: os.tmpdir(),
      TMP: os.tmpdir(),
    });
  } else {
    Object.assign(env, { PATH: [bin, '/usr/bin', '/bin'].join(':'), HOME: home, TMPDIR: os.tmpdir() });
  }
  return { dir, agyPath, pidFile, env };
}

/** Real installs in fixed system directories would make "not installed" untestable. */
function systemHasAgy() {
  if (isWin) return false;
  return ['/usr/local/bin', '/opt/homebrew/bin'].some((dir) => fs.existsSync(path.join(dir, 'agy')));
}

function samePath(a, b) {
  return isWin ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function collect(stream) {
  const chunks = [];
  stream.on('data', (chunk) => chunks.push(chunk));
  return {
    bytes: () => Buffer.concat(chunks),
    text: () => Buffer.concat(chunks).toString('utf8'),
  };
}

function waitClose(child) {
  return new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal })));
}

async function waitFor(predicate, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function readPid(file) {
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : '';
  return text ? Number(text) : null;
}

function startWorker(env) {
  const child = spawn(process.execPath, [path.join(root, 'worker.js')], { env, cwd: os.tmpdir(), stdio: 'pipe' });
  const stderr = collect(child.stderr);
  const closed = waitClose(child);
  const waiting = new Map();
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    const next = waiting.get(message.id);
    waiting.delete(message.id);
    if (next) next(message);
  });
  return {
    call(request) {
      return new Promise((resolve) => {
        waiting.set(request.id, resolve);
        child.stdin.write(JSON.stringify(request) + '\n');
      });
    },
    async close() {
      child.stdin.end();
      const result = await closed;
      assert.equal(result.code, 0, `worker exit code (stderr: ${stderr.text()})`);
    },
  };
}

function startBridge(env, args = []) {
  const child = spawn(process.execPath, [path.join(root, 'agy-acp.js'), ...args], { env, cwd: os.tmpdir(), stdio: 'pipe' });
  return { child, stdout: collect(child.stdout), stderr: collect(child.stderr), closed: waitClose(child) };
}

describe('agy-acp plugin', { concurrency: 8, timeout: 20_000 }, () => {
  test('detect finds agy on PATH and reports its version', async (t) => {
    const fixture = makeFixture(t);
    const worker = startWorker(fixture.env);
    const response = await worker.call({ jsonrpc: '2.0', id: 1, method: 'detect', params: { locale: 'zh-CN' } });
    assert.equal(response.id, 1);
    assert.equal(response.result.available, true);
    assert.equal(response.result.version, '0.2.2');
    assert.ok(samePath(response.result.path, fixture.agyPath), `path ${response.result.path}`);
    assert.equal(response.result.reason, undefined);

    const unknown = await worker.call({ jsonrpc: '2.0', id: 2, method: 'no/such-method' });
    assert.deepEqual(unknown, { jsonrpc: '2.0', id: 2, error: { code: -32601, message: 'Method not found' } });
    await worker.close();
  });

  test('detect reports not-installed with an install hint when agy is missing', async (t) => {
    if (systemHasAgy()) {
      t.skip('a real agy is installed in a fixed system directory on this machine');
      return;
    }
    const fixture = makeFixture(t, { withAgy: false });
    const worker = startWorker(fixture.env);
    const zh = await worker.call({ jsonrpc: '2.0', id: 'a', method: 'detect', params: { locale: 'zh-CN' } });
    assert.equal(zh.result.available, false);
    assert.equal(zh.result.reason, 'not-installed');
    assert.equal(zh.result.message, '未找到 Antigravity 命令行（agy）。请先从 https://antigravity.google 安装，然后点「重新检测」。');
    assert.equal(zh.result.path, undefined);
    const en = await worker.call({ jsonrpc: '2.0', id: 'b', method: 'detect', params: { locale: 'fr' } });
    assert.match(en.result.message, /^The Antigravity CLI \(agy\) was not found\. Install it from https:\/\/antigravity\.google/);
    assert.equal(en.result.messages['zh-CN'], zh.result.message);
    await worker.close();
  });

  test('detect reports not-runnable when agy --version fails', async (t) => {
    const fixture = makeFixture(t, { extraEnv: { FAKE_AGY_BROKEN: '1' } });
    const worker = startWorker(fixture.env);
    const response = await worker.call({ jsonrpc: '2.0', id: 3, method: 'detect', params: { locale: 'en' } });
    assert.equal(response.result.available, false);
    assert.equal(response.result.reason, 'not-runnable');
    assert.ok(samePath(response.result.path, fixture.agyPath));
    assert.match(response.result.detail, /exit code 1: agy requires Node\.js >= 24\.9\.0/);
    await worker.close();
  });

  test('agy-acp relays initialize and follow-up messages and exits with agy', async (t) => {
    const fixture = makeFixture(t);
    const bridge = startBridge(fixture.env);
    bridge.child.stdin.write(INITIALIZE);
    await waitFor(() => bridge.stdout.bytes().length >= EXPECTED_RESPONSE.length, 8_000, 'initialize response');
    assert.ok(bridge.stdout.bytes().equals(EXPECTED_RESPONSE), `stdout was ${JSON.stringify(bridge.stdout.text())}`);

    bridge.child.stdin.write(FOLLOWUP_REQUEST);
    const expectedAll = Buffer.concat([EXPECTED_RESPONSE, EXPECTED_FOLLOWUP]);
    await waitFor(() => bridge.stdout.bytes().length >= expectedAll.length, 8_000, 'followup response');
    assert.ok(bridge.stdout.bytes().equals(expectedAll), `stdout was ${JSON.stringify(bridge.stdout.text())}`);

    const pid = readPid(fixture.pidFile);
    assert.ok(pid, 'fake agy wrote its pid');
    assert.ok(isAlive(pid), 'fake agy is running before stdin closes');

    bridge.child.stdin.end();
    const { code } = await bridge.closed;
    assert.equal(code, 0);
    assert.ok(bridge.stdout.bytes().equals(expectedAll), 'no extra bytes on stdout');
    assert.match(bridge.stderr.text(), /fake-agy: ready/);
    await waitFor(() => !isAlive(pid), 3_000, 'fake agy to exit');
  });

  test('project settings save one trusted relative path and can disable lookup', async (t) => {
    const fixture = makeFixture(t);
    const worker = startWorker(fixture.env);
    t.after(() => worker.close());
    let id = 0;
    const call = async (params) => (await worker.call({
      jsonrpc: '2.0', id: ++id, method: 'projectSettings', params,
    })).result;
    assert.deepEqual(await call({ action: 'list' }), { configPath: null });
    for (const invalid of [path.join(fixture.dir, 'config.json'), '../config.json', '.']) {
      assert.match((await call({ action: 'save', configPath: invalid, expectedConfigPath: null })).error, /inside/);
    }
    const configPath = '.antigravity/refine-os.local.json';
    assert.deepEqual(await call({ action: 'save', configPath, expectedConfigPath: null }), { configPath, changed: true });
    assert.deepEqual(await call({ action: 'list' }), { configPath });
    assert.deepEqual(await call({ action: 'save', configPath: '', expectedConfigPath: null }), { configPath, conflict: true });
    assert.deepEqual(await call({ action: 'save', configPath: '', expectedConfigPath: configPath }), { configPath: '', changed: true });
    assert.deepEqual(await call({ action: 'list' }), { configPath: '' });
  });

  test('local worktree uses its main project config as session directories', { skip: isWin }, async (t) => {
    const fixture = makeFixture(t, { extraEnv: { FAKE_AGY_STEERING: '1' } });
    const container = fs.realpathSync(fixture.dir);
    const outer = path.join(container, 'outer');
    const main = path.join(container, 'main');
    const worktree = path.join(outer, 'linked ');
    const independent = path.join(outer, 'independent');
    const git = (...args) => execFileSync('git', args, { stdio: 'ignore' });
    for (const directory of [outer, main, independent]) git('init', '-q', directory);
    git('-C', main, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'fixture');
    git('-C', main, 'worktree', 'add', '-qb', 'linked', worktree);
    const configPath = '.antigravity/refine-os.local.json';
    const updatedDir = path.join(main, 'updated skills');
    const expectedDirs = [updatedDir, main];
    const mainConfig = path.join(main, configPath);
    fs.mkdirSync(path.dirname(mainConfig));
    fs.mkdirSync(updatedDir);
    fs.writeFileSync(mainConfig, JSON.stringify({ addDirs: ['updated skills', '.'] }));
    const outerConfig = path.join(outer, configPath);
    fs.mkdirSync(path.dirname(outerConfig));
    fs.writeFileSync(outerConfig, JSON.stringify({ addDirs: ['.'] }));
    const linkedConfig = path.join(worktree, configPath);
    fs.mkdirSync(path.dirname(linkedConfig));
    fs.writeFileSync(linkedConfig, JSON.stringify({ addDirs: ['.'] }));
    const settings = path.join(fixture.env.HOME, '.config', 'cindy-antigravity');
    fs.mkdirSync(settings, { recursive: true });
    fs.writeFileSync(path.join(settings, 'settings.json'), JSON.stringify({ configPath }));

    const bridge = startBridge(fixture.env);
    t.after(() => bridge.child.kill());
    bridge.child.stdin.write(INITIALIZE);
    await waitFor(() => bridge.stdout.bytes().length >= EXPECTED_RESPONSE.length, 8_000, 'initialize response');
    const initialPid = readPid(fixture.pidFile);
    const rpc = (id, method, params) => JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
    const open = (cwd, id = 2) => rpc(id, 'session/new', { cwd });
    const replies = () => bridge.stdout.text().trim().split(String.fromCharCode(10)).map(JSON.parse);
    const reply = (id) => replies().find((message) => message.id === id);

    // The linked worktree opens with the main checkout's directories and keeps its own cwd.
    bridge.child.stdin.write(open(worktree));
    await waitFor(() => bridge.stdout.text().includes('"id":2'), 8_000, 'worktree session response');
    assert.equal(replies()[0].result._meta.steering.supported, true);
    assert.equal(replies()[0].result.agentCapabilities.mcpCapabilities.http, true);
    assert.deepEqual(reply(2).result, { cwd: worktree, additionalDirectories: expectedDirs });
    bridge.child.stdin.write(rpc(13, 'session/load', { cwd: worktree, sessionId: 'loaded' }));
    await waitFor(() => bridge.stdout.text().includes('"id":13'), 8_000, 'loaded session response');
    assert.deepEqual(reply(13).result, { cwd: worktree, additionalDirectories: expectedDirs },
      'a loaded session carries the project directories too');

    // Every session reads the configuration as it is now, and a project without one opens unchanged.
    fs.writeFileSync(mainConfig, JSON.stringify({ addDirs: [] }));
    bridge.child.stdin.write(open(worktree, 9));
    await waitFor(() => bridge.stdout.text().includes('"id":9'), 8_000, 'second session response');
    assert.deepEqual(reply(9).result, { cwd: worktree, additionalDirectories: [] });
    bridge.child.stdin.write(open(independent, 3));
    await waitFor(() => bridge.stdout.text().includes('"id":3'), 8_000, 'cross-project response');
    assert.deepEqual(reply(3).result, { cwd: independent, additionalDirectories: [] });

    // Steering and a prompt that carries Unicode line separators still reach agy unchanged.
    for (const [id, method] of [[4, 'session/prompt'], [5, '_session/steering']]) {
      bridge.child.stdin.write(JSON.stringify({
        jsonrpc: '2.0', id, method, params: { sessionId: 'fixture-session', prompt: [{ type: 'text', text: 'test' }] },
      }) + '\n');
    }
    await waitFor(() => bridge.stdout.text().includes('"id":4'), 8_000, 'steered turn completes');
    assert.deepEqual(reply(5).result, { outcome: 'injected' });
    assert.deepEqual(reply(4).result, { stopReason: 'end_turn' });
    const pastedText = '文字'.repeat(750) + String.fromCodePoint(0x2028, 0x2028) + 'Link' + String.fromCodePoint(0x2029) + '末尾';
    bridge.child.stdin.write(rpc(12, 'fixture/echo', { text: pastedText }));
    await waitFor(() => bridge.stdout.text().includes('"id":12'), 8_000, 'pasted text response');
    assert.equal(reply(12).result, pastedText);
    assert.equal(readPid(fixture.pidFile), initialPid, 'one agy process serves every session');
    bridge.child.stdin.end();
    assert.equal((await bridge.closed).code, 0);

    const { projectDirectories } = await import('../project-directories.js');
    const nonGit = path.join(container, 'non-git');
    const nonGitConfig = path.join(nonGit, configPath);
    fs.mkdirSync(path.dirname(nonGitConfig), { recursive: true });
    fs.writeFileSync(nonGitConfig, JSON.stringify({ addDirs: ['.'] }));
    assert.deepEqual(projectDirectories(configPath, nonGit), [nonGit]);
    assert.deepEqual(projectDirectories(configPath, outer), [outer]);
    assert.deepEqual(projectDirectories(configPath, independent), []);
    assert.deepEqual(projectDirectories('', outer), []);
    const bare = path.join(outer, 'bare');
    git('init', '--bare', '-q', bare);
    assert.deepEqual(projectDirectories(configPath, bare), []);
    fs.renameSync(worktree, path.join(container, 'displaced'));
    git('init', '-q', worktree);
    assert.deepEqual(projectDirectories(configPath, worktree), [], 'the new repository has no configuration at the old worktree path');
  });

  const localProject = (t, { config, extraEnv = {} } = {}) => {
    const fixture = makeFixture(t, { extraEnv });
    const project = fs.realpathSync(fixture.dir);
    const settings = path.join(fixture.env.HOME, '.config', 'cindy-antigravity');
    fs.mkdirSync(settings, { recursive: true });
    fs.writeFileSync(path.join(settings, 'settings.json'), JSON.stringify({ configPath: '.antigravity/refine-os.local.json' }));
    if (config !== undefined) {
      const file = path.join(project, '.antigravity', 'refine-os.local.json');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, config);
    }
    return { fixture, project };
  };

  const openLocalSession = async (t, { config, extraEnv } = {}) => {
    const { fixture, project } = localProject(t, { config, extraEnv });
    const bridge = startBridge(fixture.env);
    t.after(() => bridge.child.kill());
    bridge.child.stdin.write(INITIALIZE);
    await waitFor(() => bridge.stdout.text().includes('"id":0'), 8_000, 'initialize response');
    bridge.child.stdin.write(JSON.stringify({
      jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: project },
    }) + '\n');
    await waitFor(() => bridge.stdout.text().includes('"id":2'), 8_000, 'session response');
    return { bridge, messages: bridge.stdout.text().trim().split(String.fromCharCode(10)).map(JSON.parse) };
  };

  test('a prompt larger than 16 MiB still reaches agy', async (t) => {
    const fixture = makeFixture(t);
    const bridge = startBridge(fixture.env);
    t.after(() => bridge.child.kill());
    bridge.child.stdin.write(INITIALIZE);
    await waitFor(() => bridge.stdout.text().includes('"id":0'), 8_000, 'initialize response');
    // A base64 image can make one ACP line this large; the relay must not cut the turn off.
    const text = 'A'.repeat(17 * 1024 * 1024);
    bridge.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'fixture/echo', params: { text } }) + '\n');
    await waitFor(() => bridge.stdout.bytes().length > text.length, 30_000, 'large prompt response');
    const reply = bridge.stdout.text().trim().split(String.fromCharCode(10)).map(JSON.parse).at(-1);
    assert.equal(reply.id, 2);
    assert.equal(reply.result.length, text.length);
    bridge.child.stdin.end();
    assert.equal((await bridge.closed).code, 0);
  });

  test('a broken project configuration rejects the session before agy sees it', { skip: isWin }, async (t) => {
    const { bridge, messages } = await openLocalSession(t, { config: '{ not json' });
    const answers = messages.filter((message) => message.id === 2);
    assert.equal(answers.length, 1, 'agy did not answer the rejected session');
    assert.equal(answers[0].error.code, -32602);
    assert.match(answers[0].error.message, /JSON|Unexpected|Expected/i);
    bridge.child.stdin.end();
    assert.equal((await bridge.closed).code, 0);
  });

  test('an Antigravity that cannot take session directories is reported, not skipped', { skip: isWin }, async (t) => {
    const { bridge, messages } = await openLocalSession(t, {
      config: JSON.stringify({ addDirs: ['.'] }),
      extraEnv: { FAKE_AGY_NO_SESSION_DIRS: '1' },
    });
    const answers = messages.filter((message) => message.id === 2);
    assert.equal(answers.length, 1, 'agy did not answer the rejected session');
    assert.equal(answers[0].error.code, -32602);
    assert.match(answers[0].error.message, /additional directories/);
    bridge.child.stdin.end();
    assert.equal((await bridge.closed).code, 0);
  });

  /**
   * Remote-workspace mode (`--cindy-remote-workspace`): the task's files and commands are on another
   * computer, so Antigravity's own file and command tools would act on the wrong one.
   * Why these tests: the mode replaces the byte-for-byte relay with one that reads ACP, starts agy
   * twice and rewrites what Cindy sees; the existing relay tests cover none of it. Each case below is
   * the smallest input for one promise of the mode: tools only through Cindy, no session without them,
   * a stop when agy uses a tool of its own, and no start on an agy that was never checked.
   */
  const remoteSession = (t, extraEnv = {}) => {
    const launchFile = path.join(os.tmpdir(), `agy-acp-launch-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
    t.after(() => fs.rmSync(launchFile, { force: true }));
    const fixture = makeFixture(t, { extraEnv: { FAKE_AGY_VERSION: '1.5.13', FAKE_AGY_LAUNCHFILE: launchFile, ...extraEnv } });
    const bridge = startBridge(fixture.env, ['--cindy-remote-workspace']);
    // A failing case must not leave the entry (and the fake agy behind it) running.
    t.after(() => bridge.child.kill());
    const messages = () => bridge.stdout.text().split('\n').filter(Boolean).map((line) => JSON.parse(line));
    const send = (message) => bridge.child.stdin.write(JSON.stringify(message) + '\n');
    const reply = async (id, what) => {
      await waitFor(() => messages().some((m) => m.id === id && !m.method), 8_000, what);
      return messages().find((m) => m.id === id && !m.method);
    };
    const server = (name) => ({ type: 'http', name, url: `http://127.0.0.1:4711/mcp/${name}`, headers: [{ name: 'Authorization', value: 'Bearer task-secret' }] });
    return { launchFile, fixture, bridge, messages, send, reply, server };
  };

  test('remote-workspace mode runs the session under an agent that only has Cindy’s tools', async (t) => {
    const { launchFile, bridge, messages, send, reply, server } = remoteSession(t);
    bridge.child.stdin.write(INITIALIZE);
    const init = await reply(0, 'initialize answer');
    // agy connects to HTTP MCP servers without declaring it; Cindy hands its tools only to an agent that does.
    assert.deepEqual(init.result.agentCapabilities.mcpCapabilities, { http: true });
    assert.equal(init.result.agentInfo.title, '假 AGY ✓');

    send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: '/shadow/p',
      mcpServers: [server('cindy_exec'), server('cindy'), server('not a name'), { name: 'local', command: 'tool', args: [], env: [] }] } });
    assert.deepEqual((await reply(1, 'session/new answer')).result, { sessionId: 'sess-1', configOptions: [] });
    const launch = JSON.parse(fs.readFileSync(launchFile, 'utf8'));
    assert.deepEqual(launch.args.slice(-2), ['--agent', 'cindy-remote']);
    assert.deepEqual(launch.files, ['.agents'], 'agy runs in a directory holding only the agent definition');
    assert.ok(!samePath(launch.cwd, os.tmpdir()), 'not the shared temp folder');
    // One harmless tool of agy's own; the servers by name only. Their address and the task token stay in session/new.
    assert.match(launch.definition, /^tools:\n  - search_web\nmcpServers:\n  - name: cindy_exec\n  - name: cindy\n---$/m);
    assert.doesNotMatch(launch.definition, /task-secret|127\.0\.0\.1/);
    assert.deepEqual(launch.session, { cwd: '/shadow/p', mcpServers: [server('cindy_exec'), server('cindy')] });

    send({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: 'list the files' }] } });
    await waitFor(() => messages().some((m) => m.method === 'session/request_permission'), 8_000, 'permission request');
    const permission = messages().find((m) => m.method === 'session/request_permission');
    // agy reports its generic MCP caller; Cindy must see (and check) its own Bash tool with the real arguments.
    const asked = permission.params.toolCall;
    assert.deepEqual({ title: asked.title, kind: asked.kind, rawInput: asked.rawInput, args: asked.args },
      { title: 'Bash', kind: 'execute', rawInput: { command: 'ls' }, args: undefined });
    send({ jsonrpc: '2.0', id: permission.id, result: { outcome: { outcome: 'selected', optionId: 'allow' } } });
    assert.deepEqual((await reply(2, 'prompt answer')).result, { stopReason: 'end_turn', answered: 'allow' });
    const updates = messages().filter((m) => m.method === 'session/update').map((m) => m.params.update);
    assert.deepEqual(updates.map((update) => [update.sessionUpdate, update.title, update.kind]),
      [['tool_call', 'Bash', 'execute'], ['tool_call_update', 'Bash', 'execute']]);
    assert.deepEqual(updates[0].rawInput, { command: 'ls' });

    bridge.child.stdin.end();
    assert.equal((await bridge.closed).code, 0);
    assert.ok(!fs.existsSync(launch.cwd), 'the private directory is removed when the task ends');
  });

  // Why: a task is resumed every time it is reopened (and after Cindy releases an idle connection). agy then
  // reports Cindy's tools in another form than in a new session; left as it is, Cindy would show
  // "Run mcp_cindy_exec_Bash" and could not match an approved command to the one that runs.
  test('remote-workspace mode names Cindy’s tools the same way in a resumed session', async (t) => {
    const { launchFile, bridge, messages, send, reply, server } = remoteSession(t);
    bridge.child.stdin.write(INITIALIZE);
    await reply(0, 'initialize answer');
    send({ jsonrpc: '2.0', id: 1, method: 'session/resume', params: { sessionId: 'sess-1', cwd: '/shadow/p', mcpServers: [server('cindy_exec')] } });
    await reply(1, 'session/resume answer');
    const launch = JSON.parse(fs.readFileSync(launchFile, 'utf8'));
    assert.equal(launch.method, 'session/resume');
    assert.deepEqual(launch.args.slice(-2), ['--agent', 'cindy-remote'], 'a resumed session runs under the restricted agent too');

    send({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: 'list the files' }] } });
    await waitFor(() => messages().some((m) => m.method === 'session/request_permission'), 8_000, 'permission request');
    const permission = messages().find((m) => m.method === 'session/request_permission');
    const asked = permission.params.toolCall;
    assert.deepEqual({ title: asked.title, kind: asked.kind, rawInput: asked.rawInput, args: asked.args },
      { title: 'Bash', kind: 'execute', rawInput: { command: 'ls' }, args: undefined });
    send({ jsonrpc: '2.0', id: permission.id, result: { outcome: { outcome: 'selected', optionId: 'allow' } } });
    await reply(2, 'prompt answer');
    const updates = messages().filter((m) => m.method === 'session/update').map((m) => m.params.update);
    assert.deepEqual(updates.map((update) => [update.sessionUpdate, update.title, update.kind]),
      [['tool_call', 'Bash', 'execute'], ['tool_call_update', 'Bash', 'execute']]);
    bridge.child.stdin.end();
    assert.equal((await bridge.closed).code, 0);
  });

  test('remote-workspace mode does not start a session without Cindy’s file and command tools', async (t) => {
    const { launchFile, bridge, send, reply, server } = remoteSession(t);
    bridge.child.stdin.write(INITIALIZE);
    await reply(0, 'initialize answer');
    send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: '/shadow/p', mcpServers: [server('cindy')] } });
    const refused = await reply(1, 'session/new answer');
    assert.equal(refused.error.code, -32602);
    assert.match(refused.error.message, /cindy_exec/);
    assert.ok(!fs.existsSync(launchFile), 'the session process was never started');
    bridge.child.stdin.end();
    assert.equal((await bridge.closed).code, 0);
  });

  test('remote-workspace mode stops the task when Antigravity uses a tool of its own', async (t) => {
    const { fixture, bridge, messages, send, reply, server } = remoteSession(t, { FAKE_AGY_SCRIPT: 'native' });
    bridge.child.stdin.write(INITIALIZE);
    await reply(0, 'initialize answer');
    send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: '/shadow/p', mcpServers: [server('cindy_exec')] } });
    await reply(1, 'session/new answer');
    send({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: 'write a note' }] } });
    // Nothing else ends this turn: the entry has to stop the task by itself.
    const closed = await Promise.race([bridge.closed, new Promise((resolve) => setTimeout(() => resolve(null), 8_000))]);
    assert.ok(closed, 'the entry ended the task');
    assert.equal(closed.code, 78);
    assert.match(bridge.stderr.text(), /its own tool "write_to_file"/);
    // The user is told why the task ended; the call is not passed on as work that was done.
    const updates = messages().filter((m) => m.method === 'session/update').map((m) => m.params.update);
    assert.deepEqual(updates.map((update) => update.sessionUpdate), ['agent_message_chunk']);
    const pid = readPid(fixture.pidFile);
    assert.ok(pid, 'the session process had started');
    await waitFor(() => !isAlive(pid), 4_000, 'fake agy to be stopped');
  });

  test('remote-workspace mode refuses an Antigravity CLI older than the version it was checked with', async (t) => {
    const fixture = makeFixture(t); // the fake reports 0.2.2
    const bridge = startBridge(fixture.env, ['--cindy-remote-workspace']);
    const { code } = await bridge.closed;
    assert.equal(code, 78);
    assert.equal(bridge.stdout.bytes().length, 0);
    assert.match(bridge.stderr.text(), /needs 1\.5\.13 or later/);
    assert.equal(readPid(fixture.pidFile), null, 'agy was never started for ACP');
  });

  // Why: Cindy shows 「允许被远程调用」 only for an engine that reports remoteWorkspace. main.js runs in the
  // plugin page and cannot load remote-workspace.js, so it carries its own copy of the version check; if
  // the two drift apart the switch is offered for an agy the entry then refuses (or never offered).
  test('main.js offers the engine to other computers exactly from the agy version the entry accepts', async () => {
    const { versionSupported } = (await import(pathToFileURL(path.join(root, 'remote-workspace.js')).href)).default;
    const published = async (version) => {
      const puts = [];
      class Channel { constructor() { this.onmessage = null; } postMessage() {} }
      const context = vm.createContext({
        BroadcastChannel: Channel,
        setTimeout,
        clearTimeout,
        cindy: {
          request: async () => ({ ok: true, context: { locale: 'en', uiLocale: 'en' } }),
          node: {
            request: async (request) => (request.method === 'detect'
              ? { ok: true, result: { available: true, version } }
              : { ok: true, result: { supported: true, sessionId: 'probe-1', models: [], modes: [] } }),
          },
          onHostMessage: () => () => {},
        },
        fetch: async (url, init) => {
          if (url === '/kv' && !init) return { ok: true, json: async () => ({}) };
          if (url === '/harnesses') puts.push(JSON.parse(init.body));
          return { ok: true, status: 204 };
        },
      });
      vm.runInContext(fs.readFileSync(path.join(root, 'main.js'), 'utf8'), context, { filename: 'main.js' });
      await waitFor(() => puts.some((body) => body.harnesses[0].available), 3_000, `engine published for ${version}`);
      return puts.findLast((body) => body.harnesses[0].available).harnesses[0];
    };
    assert.deepEqual(['1.5.12', '1.5.13', '1.6.0', '2.0.1'].map(versionSupported), [false, true, true, true]);
    for (const version of ['1.5.12', '1.5.13', '1.6.0', '2.0.1']) {
      const entry = await published(version);
      assert.equal(entry.remoteWorkspace === true, versionSupported(version), version);
      assert.equal(entry.guestWorkspace === true, versionSupported(version), version);
    }
  });

  test('guest-workspace mode runs under the restricted agent and refuses session/list', async (t) => {
    const launchFile = path.join(os.tmpdir(), `agy-acp-guest-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
    t.after(() => fs.rmSync(launchFile, { force: true }));
    const fixture = makeFixture(t, { extraEnv: { FAKE_AGY_VERSION: '1.5.13', FAKE_AGY_LAUNCHFILE: launchFile } });
    const bridge = startBridge(fixture.env, ['--cindy-remote-workspace', '--cindy-guest-workspace']);
    t.after(() => bridge.child.kill());
    const messages = () => bridge.stdout.text().split('\n').filter(Boolean).map((line) => JSON.parse(line));
    const send = (message) => bridge.child.stdin.write(JSON.stringify(message) + '\n');
    const reply = async (id, what) => {
      await waitFor(() => messages().some((m) => m.id === id && !m.method), 8_000, what);
      return messages().find((m) => m.id === id && !m.method);
    };
    bridge.child.stdin.write(INITIALIZE);
    await reply(0, 'initialize answer');
    send({ jsonrpc: '2.0', id: 7, method: 'session/list', params: {} });
    assert.equal((await reply(7, 'session/list refusal')).error.code, -32601);
    bridge.child.stdin.end();
    assert.equal((await bridge.closed).code, 0);
  });

  test('stopping agy-acp leaves no agy process behind', async (t) => {
    // POSIX: the SIGTERM handler must stop a agy that ignores stdin EOF.
    // Windows: TerminateProcess skips handlers; agy must see EOF on its stdin and exit.
    const fixture = makeFixture(t, { extraEnv: isWin ? {} : { FAKE_AGY_IGNORE_EOF: '1' } });
    const bridge = startBridge(fixture.env);
    await waitFor(() => readPid(fixture.pidFile) !== null, 8_000, 'fake agy to start');
    const pid = readPid(fixture.pidFile);
    assert.ok(isAlive(pid), 'fake agy is running before the stop');
    bridge.child.kill('SIGTERM');
    const { code } = await bridge.closed;
    if (!isWin) assert.equal(code, 143);
    await waitFor(() => !isAlive(pid), 4_000, 'fake agy to be stopped');
    assert.equal(bridge.stdout.bytes().length, 0);
  });

  test('agy-acp force-stops a agy that lingers after stdin closes', async (t) => {
    // Windows: exercises the taskkill /T tree kill (cmd.exe shim and node).
    const fixture = makeFixture(t, { extraEnv: { FAKE_AGY_IGNORE_EOF: '1' } });
    const bridge = startBridge(fixture.env);
    await waitFor(() => readPid(fixture.pidFile) !== null, 8_000, 'fake agy to start');
    const pid = readPid(fixture.pidFile);
    assert.ok(isAlive(pid), 'fake agy is running before stdin closes');
    bridge.child.stdin.end();
    const { code } = await bridge.closed;
    assert.notEqual(code, 0);
    await waitFor(() => !isAlive(pid), 3_000, 'fake agy to be stopped');
  });

  test('main.js publishes detection with PUT /harnesses and answers the settings page', async (t) => {
    const ZH = '未找到 Antigravity 命令行（agy）。请先从 https://antigravity.google 安装，然后点「重新检测」。';
    const EN = 'The Antigravity CLI (agy) was not found. Install it from https://antigravity.google, then select Check again.';
    const channels = [];
    class TrackedChannel extends BroadcastChannel {
      constructor(name) {
        super(name);
        channels.push(this);
      }
    }
    t.after(() => channels.forEach((channel) => channel.close()));
    const puts = [];
    const nodeCalls = [];
    const hostListeners = [];
    let putStatus = 404; // an older Cindy without the endpoint
    const context = vm.createContext({
      BroadcastChannel: TrackedChannel,
      setTimeout,
      clearTimeout,
      cindy: {
        request: async (request) =>
          request.kind === 'app-context' ? { ok: true, context: { region: 'cn', locale: 'zh-CN', uiLocale: 'zh-CN' } } : { ok: false },
        node: {
          request: async (request) => {
            nodeCalls.push(JSON.parse(JSON.stringify(request))); // copy out of the vm realm
            return {
              ok: true,
              result: { available: false, reason: 'not-installed', message: ZH, messages: { 'zh-CN': ZH, en: EN } },
            };
          },
        },
        onHostMessage: (listener) => {
          hostListeners.push(listener);
          return () => {};
        },
      },
      fetch: async (url, init) => {
        puts.push({ url, method: init && init.method, body: JSON.parse(init.body) });
        return { ok: putStatus < 300, status: putStatus };
      },
    });
    vm.runInContext(fs.readFileSync(path.join(root, 'main.js'), 'utf8'), context, { filename: 'main.js' });

    await waitFor(() => puts.length === 1, 3_000, 'publish on start');
    assert.deepEqual(nodeCalls[0], { method: 'detect', params: { locale: 'zh-CN' }, timeoutMs: 30_000 });
    assert.deepEqual(puts[0], {
      url: '/harnesses',
      method: 'PUT',
      body: { harnesses: [{ id: 'agy', available: false, reason: 'not-installed', message: ZH }] },
    });

    const page = new TrackedChannel('agy-acp');
    const received = [];
    page.onmessage = (event) => received.push(event.data);
    putStatus = 204;
    page.postMessage({ type: 'detect-request', reqId: 'r1' });
    await waitFor(() => received.some((m) => m.type === 'detect-result'), 3_000, 'detect-result');
    assert.ok(received.some((m) => m.type === 'detect-ack' && m.reqId === 'r1'));
    const { snapshot } = received.find((m) => m.type === 'detect-result');
    assert.equal(snapshot.result.reason, 'not-installed');
    assert.deepEqual(snapshot.publish, { status: 'published' });
    assert.equal(nodeCalls.length, 2);

    // A resent request is only acknowledged again, never detected twice.
    page.postMessage({ type: 'detect-request', reqId: 'r1' });
    await waitFor(() => received.filter((m) => m.type === 'detect-ack').length === 2, 3_000, 'second ack');
    assert.equal(nodeCalls.length, 2);

    // Switching Cindy to English republishes the stored hint in English without re-detecting.
    hostListeners[0]({ type: 'host-context-changed', ok: true, context: { region: 'cn', locale: 'en', uiLocale: 'en' } });
    await waitFor(() => puts.length === 3, 3_000, 'republish after language change');
    assert.equal(puts[2].body.harnesses[0].message, EN);
    assert.equal(nodeCalls.length, 2);
  });

  // 2026-11-19:agy 未登录时会话起不来；登录后点「重新检测」要立即恢复，并发布模型与 Agent 自己的模式。
  test('main.js shows a sign-in hint until agy signs in, then publishes its models and modes', async () => {
    class Channel {
      static all = [];
      constructor(name) {
        this.name = name;
        this.onmessage = null;
        Channel.all.push(this);
      }
      postMessage(data) {
        const copy = JSON.parse(JSON.stringify(data));
        for (const other of Channel.all) {
          if (other !== this && other.name === this.name && other.onmessage) setTimeout(() => other.onmessage({ data: copy }), 0);
        }
      }
    }
    const nodeCalls = [];
    const puts = [];
    let savedState = null;
    let signedIn = false;
    const context = vm.createContext({
      BroadcastChannel: Channel,
      setTimeout,
      clearTimeout,
      cindy: {
        request: async () => ({ ok: true, context: { locale: 'en', uiLocale: 'en' } }),
        node: {
          request: async (request) => {
            nodeCalls.push(JSON.parse(JSON.stringify(request)));
            if (request.method === 'detect') return { ok: true, result: { available: true, version: '1.5.12' } };
            if (!signedIn) return { ok: true, result: { supported: false, reason: 'not-signed-in' } };
            return { ok: true, result: { supported: true, sessionId: 'probe-1',
              models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' }],
              modes: ['default', 'acceptEdits', 'auto', 'plan', 'yolo'], defaultMode: 'default' } };
          },
        },
        onHostMessage: () => () => {},
      },
      fetch: async (url, init) => {
        if (url === '/kv' && !init) return { ok: true, json: async () => ({}) };
        if (url === '/kv') savedState = JSON.parse(init.body);
        if (url === '/harnesses') puts.push(JSON.parse(init.body));
        return { ok: true, status: 204 };
      },
    });
    const calls = (method) => nodeCalls.filter((call) => call.method === method);
    vm.runInContext(fs.readFileSync(path.join(root, 'main.js'), 'utf8'), context, { filename: 'main.js' });

    // Start-up: agy is installed but refuses a session: unavailable with the sign-in hint.
    await waitFor(() => puts.some((body) => body.harnesses[0].reason === 'not-signed-in'), 3_000, 'sign-in hint');
    assert.deepEqual(puts.at(-1), { harnesses: [{ id: 'agy', available: false, reason: 'not-signed-in', version: '1.5.12',
      message: 'Antigravity is not signed in. Open the Antigravity plugin settings and select Sign in with Google.' }] });

    // Signed in, then "Check again": listed right away (no one-minute wait) and published with the modes.
    signedIn = true;
    const page = new Channel('agy-acp');
    const received = [];
    page.onmessage = (event) => received.push(event.data);
    page.postMessage({ type: 'detect-request', reqId: 'r1' });
    await waitFor(() => puts.some((body) => body.harnesses[0].modes), 3_000, 'models and modes published');
    // Cindy may show agy's one login, but is never offered a way to add another (methods: []).
    assert.deepEqual(puts.at(-1), { harnesses: [{ id: 'agy', available: true, reportsUsage: true, accounts: { methods: [] }, version: '1.5.12',
      models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' }],
      modes: ['default', 'acceptEdits', 'auto', 'plan'], defaultMode: 'default' }] });
    assert.equal(calls('listModels').length, 2);
    assert.deepEqual(savedState.modes, ['default', 'acceptEdits', 'auto', 'plan']);
    assert.equal(savedState.modelSessionId, 'probe-1');
    // The page hears the cleared hint without asking again.
    await waitFor(() => received.some((m) => m.type === 'detect-result' && m.snapshot.signInRequired === false), 3_000, 'updated snapshot');
  });

  // 2026-11-19 实测 agy 1.5.12:ACP 的 authenticate(oauth-personal)由 agy 打开浏览器登录；logout 一调用就登出。
  test('the worker signs agy in and out over ACP and reports only the sign-in and the tier', async (t) => {
    const fixture = makeFixture(t);
    const state = path.join(fixture.dir, 'agy-state');
    fixture.env.FAKE_AGY_STATE = state;
    const worker = startWorker(fixture.env);
    const call = async (id, method, params) => (await worker.call({ jsonrpc: '2.0', id, method, params })).result;
    const capabilities = { canSignIn: true, canSignOut: true };
    assert.deepEqual(await call(1, 'account', {}), { supported: true, ...capabilities, signedIn: false });
    assert.deepEqual(await call(2, 'login', {}), { ok: true, tier: { name: 'Google AI Pro' } });
    assert.deepEqual(await call(3, 'account', { sessionId: 'probe-1' }),
      { supported: true, ...capabilities, signedIn: true, tier: { name: 'Google AI Pro' } });
    assert.deepEqual(await call(4, 'logout', {}), { ok: true });
    assert.deepEqual(await call(5, 'account', {}), { supported: true, ...capabilities, signedIn: false });
    const sent = fs.readFileSync(state + '.log', 'utf8').trim().split('\n');
    assert.deepEqual(sent.filter((method) => method.startsWith('authenticate') || method === 'logout'),
      ['authenticate:oauth-personal', 'logout']);
    await worker.close();
  });

  test('cancelling a sign-in stops agy and reports it as cancelled', async (t) => {
    const fixture = makeFixture(t, { extraEnv: { FAKE_AGY_LOGIN: 'hang' } });
    const state = path.join(fixture.dir, 'agy-state');
    fixture.env.FAKE_AGY_STATE = state;
    const worker = startWorker(fixture.env);
    // A failing assertion must still stop the worker; a hung agy behind it keeps the runner alive.
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      await worker.close();
    };
    t.after(close);
    const login = worker.call({ jsonrpc: '2.0', id: 1, method: 'login' });
    // The suite runs every test at once, so a freshly spawned worker and agy can take a while.
    await waitFor(() => fs.existsSync(state + '.log') && fs.readFileSync(state + '.log', 'utf8').includes('authenticate'),
      15_000, 'sign-in sent to agy');
    const agyPid = readPid(fixture.pidFile);
    assert.deepEqual((await worker.call({ jsonrpc: '2.0', id: 2, method: 'cancelLogin' })).result, { ok: true, cancelled: true });
    assert.deepEqual((await login).result, { ok: false, error: 'cancelled' });
    await waitFor(() => !isAlive(agyPid), 5_000, 'agy stopped');
    await close();
  });

  // 2026-11-23:agy 把 Google 登录放在系统凭据存储的固定位置，一台电脑只有一个登录。Cindy 的引擎账号
  // 只读这个登录的状态与订阅档位；读取复用模型探测会话，不能每次查询都在 agy 历史里留一个新会话。
  test('accountStatus reports agy’s one login with its tier as the plan, without opening agy sessions', async (t) => {
    const fixture = makeFixture(t);
    const state = path.join(fixture.dir, 'agy-state');
    fixture.env.FAKE_AGY_STATE = state;
    const worker = startWorker(fixture.env);
    t.after(() => worker.close());
    let id = 0;
    const call = async (method, params) => (await worker.call({ jsonrpc: '2.0', id: ++id, method, params })).result;
    const accountStatus = (params = { harnessId: 'agy' }) => call('accountStatus', params);
    const sent = (method) => fs.readFileSync(state + '.log', 'utf8').trim().split('\n').filter((line) => line === method).length;

    assert.deepEqual(await accountStatus(), { state: 'signed-out' });
    assert.equal((await call('login', {})).ok, true);
    // Signed in before any model listing: there is no session to read the tier from, so no plan.
    assert.deepEqual(await accountStatus(), { state: 'signed-in' });
    assert.equal((await call('listModels', {})).sessionId, 'fake-session');
    const opened = sent('session/new');
    const resumed = sent('session/resume');
    assert.deepEqual(await accountStatus(), { state: 'signed-in', plan: 'Google AI Pro' });
    assert.equal(sent('session/new'), opened, 'accountStatus opened no session');
    assert.equal(sent('session/resume'), resumed + 1, 'accountStatus resumed the model-list session');

    // Cindy can never add an Antigravity account: an account directory or another engine has no status.
    assert.equal(await accountStatus({ harnessId: 'agy', accountDir: path.join(fixture.dir, 'account-1') }), null);
    assert.equal(await accountStatus({ harnessId: 'other' }), null);

    assert.deepEqual(await call('logout', {}), { ok: true });
    assert.deepEqual(await accountStatus(), { state: 'signed-out' });
  });

  // Why: 0.4.x kept the model-list session only in main.js's /kv, and start-up skips the listing when a
  // list was saved; without the hand-over Cindy shows the upgraded login without its plan until models
  // are listed again.
  test('after an upgrade, start-up hands the saved model-list session to the worker so accountStatus reports the plan', async (t) => {
    const fixture = makeFixture(t);
    const state = path.join(fixture.dir, 'agy-state');
    fs.writeFileSync(state, 'signed-in');
    fixture.env.FAKE_AGY_STATE = state;
    const worker = startWorker(fixture.env);
    t.after(() => worker.close());
    let id = 0;
    const call = async (method, params) => (await worker.call({ jsonrpc: '2.0', id: ++id, method, params })).result;
    const sent = (method) => (fs.existsSync(state + '.log')
      ? fs.readFileSync(state + '.log', 'utf8').trim().split('\n').filter((line) => line === method).length
      : 0);
    // Before main.js starts, the worker has no session of its own to read the tier from.
    assert.deepEqual(await call('accountStatus', { harnessId: 'agy' }), { state: 'signed-in' });

    const answered = [];
    class Channel { constructor() { this.onmessage = null; } postMessage() {} }
    const context = vm.createContext({
      BroadcastChannel: Channel,
      setTimeout,
      clearTimeout,
      cindy: {
        request: async () => ({ ok: true, context: { locale: 'en', uiLocale: 'en' } }),
        node: {
          request: async (request) => {
            const result = await call(request.method, JSON.parse(JSON.stringify(request.params || {})));
            answered.push(request.method);
            return { ok: true, result };
          },
        },
        onHostMessage: () => () => {},
      },
      fetch: async (url, init) => {
        if (url === '/kv' && !init) {
          return { ok: true, json: async () => ({ models: [{ id: 'fake-model', name: 'Fake' }], modelsListedAt: Date.now(),
            modelSessionId: 'saved-session' }) };
        }
        return { ok: true, status: 204 };
      },
    });
    vm.runInContext(fs.readFileSync(path.join(root, 'main.js'), 'utf8'), context, { filename: 'main.js' });
    await waitFor(() => answered.includes('adoptModelSession'), 8_000, 'saved session handed to the worker');
    assert.ok(!answered.includes('listModels'), 'start-up with a saved list does not list models');

    const opened = sent('session/new');
    const resumed = sent('session/resume');
    assert.deepEqual(await call('accountStatus', { harnessId: 'agy' }), { state: 'signed-in', plan: 'Google AI Pro' });
    assert.equal(sent('session/new'), opened, 'no agy session was opened');
    assert.equal(sent('session/resume'), resumed + 1);
    // A session the worker already remembers is kept.
    assert.deepEqual(await call('adoptModelSession', { sessionId: 'older-session' }), { ok: true, adopted: false });
  });

  test('accountStatus answers null instead of guessing when agy is missing or the check fails', async (t) => {
    if (systemHasAgy()) {
      t.skip('a real agy is installed in a fixed system directory on this machine');
      return;
    }
    const request = { jsonrpc: '2.0', id: 1, method: 'accountStatus', params: { harnessId: 'agy' } };
    const missing = startWorker(makeFixture(t, { withAgy: false }).env);
    t.after(() => missing.close());
    assert.equal((await missing.call(request)).result, null);

    const crashing = makeFixture(t, { extraEnv: { FAKE_AGY_CRASH: '1' } });
    crashing.env.FAKE_AGY_STATE = path.join(crashing.dir, 'agy-state');
    const worker = startWorker(crashing.env);
    t.after(() => worker.close());
    assert.equal((await worker.call(request)).result, null);
    // The settings page still sees the failure itself.
    assert.equal((await worker.call({ jsonrpc: '2.0', id: 2, method: 'account', params: {} })).result.error, 'status-failed');
  });

  // 登录前就开始读取模型时，它晚于登录返回的「未登录」不能把引擎改回未登录。
  test('main.js signs in and out for the settings page and keeps Cindy’s engine status in step', async () => {
    class Channel {
      static all = [];
      constructor(name) {
        this.name = name;
        this.onmessage = null;
        Channel.all.push(this);
      }
      postMessage(data) {
        const copy = JSON.parse(JSON.stringify(data));
        for (const other of Channel.all) {
          if (other !== this && other.name === this.name && other.onmessage) setTimeout(() => other.onmessage({ data: copy }), 0);
        }
      }
    }
    const nodeCalls = [];
    const puts = [];
    let finishFirstListing = null;
    const context = vm.createContext({
      BroadcastChannel: Channel,
      setTimeout,
      clearTimeout,
      cindy: {
        request: async () => ({ ok: true, context: { locale: 'zh-CN', uiLocale: 'zh-CN' } }),
        node: {
          request: async (request) => {
            nodeCalls.push(JSON.parse(JSON.stringify(request)));
            if (request.method === 'detect') return { ok: true, result: { available: true, version: '1.5.12' } };
            if (request.method === 'listModels' && !finishFirstListing) {
              // The start-up listing began while agy was signed out and answers only after the sign-in.
              return new Promise((resolve) => {
                finishFirstListing = () => resolve({ ok: true, result: { supported: false, reason: 'not-signed-in' } });
              });
            }
            if (request.method === 'listModels') {
              return { ok: true, result: { supported: true, sessionId: 'probe-1', tier: { name: 'Google AI Pro' },
                models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }] } };
            }
            if (request.method === 'login') return { ok: true, result: { ok: true, tier: { name: 'Google AI Pro' } } };
            if (request.method === 'logout') return { ok: true, result: { ok: true } };
            return { ok: false };
          },
        },
        onHostMessage: () => () => {},
      },
      fetch: async (url, init) => {
        if (url === '/kv' && !init) return { ok: true, json: async () => ({}) };
        if (url === '/harnesses') puts.push(JSON.parse(init.body).harnesses[0]);
        return { ok: true, status: 204 };
      },
    });
    const calls = (method) => nodeCalls.filter((call) => call.method === method);
    vm.runInContext(fs.readFileSync(path.join(root, 'main.js'), 'utf8'), context, { filename: 'main.js' });
    await waitFor(() => finishFirstListing, 3_000, 'start-up listing');

    const page = new Channel('agy-acp');
    const received = [];
    page.onmessage = (event) => received.push(event.data);
    const result = (reqId) => received.find((m) => m.type === 'account-result' && m.reqId === reqId);
    page.postMessage({ type: 'account-request', reqId: 'a1', op: 'login' });
    page.postMessage({ type: 'account-request', reqId: 'a1', op: 'login' }); // resent before the ack
    await waitFor(() => result('a1'), 3_000, 'sign-in result');
    assert.deepEqual(calls('login'), [{ method: 'login', params: {}, timeoutMs: 30_000, maxTotalMs: 330_000 }]);
    assert.deepEqual(result('a1').account, { signedIn: true, tier: 'Google AI Pro', canSignIn: true, canSignOut: true, busy: null });

    finishFirstListing();
    await waitFor(() => puts.length && puts.at(-1).models, 3_000, 'models read again after the sign-in');
    assert.ok(puts.every((entry) => entry.available), 'the late listing never marks the engine signed out');
    assert.deepEqual(puts.at(-1), { id: 'agy', available: true, reportsUsage: true, accounts: { methods: [] }, version: '1.5.12',
      models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }] });

    page.postMessage({ type: 'account-request', reqId: 'a2', op: 'logout' });
    await waitFor(() => result('a2'), 3_000, 'sign-out result');
    assert.equal(calls('logout').length, 1);
    assert.equal(result('a2').account.signedIn, false);
    assert.deepEqual(puts.at(-1), { id: 'agy', available: false, reason: 'not-signed-in', version: '1.5.12',
      message: 'Antigravity 还没有登录。请打开 Antigravity 插件设置，点「用 Google 登录」。' });
  });

  // agy 的 logout 一调用就登出(2026-11-19 实测)：设置页只在用户确认后才发出退出请求。
  test('the settings page resumes a CLI update after reopening and confirms sign-out', async () => {
    class Channel {
      static all = [];
      constructor(name) {
        this.name = name;
        this.onmessage = null;
        this.listeners = [];

        Channel.all.push(this);
      }
      addEventListener(type, listener) { if (type === 'message') this.listeners.push(listener); }
      postMessage(data) {
        const copy = JSON.parse(JSON.stringify(data));
        for (const other of Channel.all) {
          if (other === this || other.name !== this.name) continue;
          setTimeout(() => {
            other.onmessage?.({ data: copy });
            for (const listener of other.listeners) listener({ data: copy });
          }, 0);
        }
      }
    }
    const elements = new Map();
    const element = (id) => {
      if (!elements.has(id)) {
        const listeners = {};
        elements.set(id, { id, textContent: '', hidden: false, disabled: false, attributes: {}, dataset: {}, listeners,
          setAttribute(name, value) { this.attributes[name] = value; },
          addEventListener(type, listener) { listeners[type] = listener; },
          focus() {},
          click() { listeners.click(); } });
      }
      return elements.get(id);
    };
    const context = vm.createContext({
      BroadcastChannel: Channel, crypto: globalThis.crypto, setTimeout, clearTimeout, setInterval, clearInterval,
      document: { getElementById: element, documentElement: {}, visibilityState: 'visible', addEventListener() {} },
      fetch: async (url) => ({ ok: true,
        json: async () => (url === '/app-context' ? { context: { uiLocale: 'zh-CN' } } : { state: 'on' }) }),
    });
    // Stands in for main.js: agy is installed and signed in.
    const main = new Channel('agy-acp');
    const requests = [];
    const maintenance = [];
    let version = '1.5.11';
    let maintenanceState = { type: 'cli-state' };
    let finishUpdate;
    const account = { signedIn: true, tier: 'Google AI Pro', canSignIn: true, canSignOut: true, busy: null };
    main.onmessage = ({ data }) => {
      if (data.type === 'detect-request') {
        main.postMessage({ type: 'detect-ack', reqId: data.reqId });
        main.postMessage({ type: 'detect-result', reqId: data.reqId, snapshot: { ok: true, account,
          result: { available: true, version }, signInRequired: false, publish: { status: 'published' }, checkedAt: 1 } });
      }
      if (data.type === 'cli-state-request') main.postMessage(maintenanceState);
      if (data.type === 'cli-maintenance') {
        maintenance.push(data);
        const status = { type: 'cli-state', reqId: data.reqId, action: data.action };
        if (data.action === 'check') {
          maintenanceState = { ...status, result: { state: 'newer', version: '1.5.12' } };
        } else {
          maintenanceState = { ...status, active: true };
          finishUpdate = () => {
            version = data.version;
            maintenanceState = { ...status, result: { state: 'installed', version } };
            main.postMessage(maintenanceState);
          };
        }
        main.postMessage(maintenanceState);
      }
      if (data.type === 'account-request') {
        requests.push(data.op);
        main.postMessage({ type: 'account-ack', reqId: data.reqId });
        main.postMessage({ type: 'account-result', reqId: data.reqId, op: data.op, account });
      }
    };
    context.window = context;
    vm.runInContext(fs.readFileSync(path.join(root, 'cli-settings.js'), 'utf8'), context, { filename: 'cli-settings.js' });
    const openSettings = () => vm.runInContext(fs.readFileSync(path.join(root, 'settings.js'), 'utf8'), context, { filename: 'settings.js' });
    openSettings();

    await waitFor(() => element('account-status').textContent === '已登录 · Google AI Pro', 3_000, 'signed-in status');
    assert.equal(element('badge').textContent, '可以使用');
    assert.equal(element('account-logout').hidden, false);
    assert.equal(element('account-login').hidden, true);
    // After each detection the page also asks once whether agy is signed in.
    await waitFor(() => requests.length > 0, 3_000, 'sign-in check after detection');
    assert.deepEqual(requests, ['status']);
    element('account-logout').click();
    assert.equal(element('account-confirm').hidden, false);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(requests, ['status'], 'choosing Sign out only asks for confirmation');
    element('account-confirm-yes').click();
    await waitFor(() => requests.includes('logout'), 3_000, 'sign-out request after confirming');

    await waitFor(() => element('cli-action').textContent === '更新到 1.5.12', 3_000, 'automatic update check');
    assert.deepEqual(maintenance.map(item => item.action), ['check']);
    assert.equal(element('recheck').attributes['aria-label'], '检测 CLI 版本和更新');
    element('recheck').click();
    await waitFor(() => maintenance.length === 2 && !element('recheck').disabled, 3_000, 'manual check completed');
    assert.deepEqual(maintenance.map(item => item.action), ['check', 'check']);
    element('cli-action').click();
    await waitFor(() => !!finishUpdate, 3_000, 'CLI update started');
    await waitFor(() => maintenanceState.active, 3_000, 'active state published');
    Channel.all = [main];
    elements.clear();
    openSettings();
    await waitFor(() => element('cli-status').textContent === '正在更新…', 3_000, 'restored update in progress');
    assert.equal(element('recheck').disabled, true);
    assert.equal(element('cli-action').hidden, true);
    finishUpdate();
    await waitFor(() => element('version').textContent === '1.5.12', 3_000, 'local CLI version after refresh');
    assert.equal(element('recheck').disabled, false);
    assert.equal(element('cli-action').hidden, true);
    assert.deepEqual(maintenance.map(item => item.action), ['check', 'check', 'update']);
    assert.equal(maintenance[2].version, '1.5.12');
  });

  test('listModels reads the model option agy offers, flattening its groups', async () => {
    const { modelsFromConfigOptions } = await import(pathToFileURL(path.join(root, 'agy-models.js')).href);
    assert.deepEqual(modelsFromConfigOptions([
      { id: 'reasoning_effort', category: 'thought_level', type: 'select', currentValue: 'high', options: [{ value: 'high', name: 'High' }] },
      { id: 'model', category: 'model', type: 'select', currentValue: 'gemini-4-neon', options: [
        { name: 'Models', options: [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'claude-opus-5-5', name: 'Claude Opus 5.5', description: 'Anthropic via Antigravity' },
          { value: 'claude-opus-5-5', name: 'duplicate' },
          { name: 'no value' },
        ] },
      ] },
    ]), [
      { id: 'gemini-4-neon', name: 'Gemini 4 Neon', group: 'Models' },
      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', description: 'Anthropic via Antigravity', group: 'Models' },
    ]);
    assert.deepEqual(modelsFromConfigOptions(undefined), []);
  });

  // 测试的是与 DSH 插件同一套档位规则(DSH 的 off 在 Cindy 中没有对应档)；agy 1.5.12 是 low / medium / high / xhigh。
  test('reasoning levels come from the thought_level option, keeping only Cindy level ids', async () => {
    const { effortsFromConfigOptions } = await import(pathToFileURL(path.join(root, 'agy-models.js')).href);
    const thought = (currentValue, values) => [{ id: 'reasoning_effort', category: 'thought_level', type: 'select', currentValue,
      options: values.map((value) => ({ value, name: value })) }];
    assert.deepEqual(effortsFromConfigOptions(thought('high', ['off', 'low', 'high', 'max'])),
      { efforts: ['low', 'high', 'max'], defaultEffort: 'high' });
    assert.deepEqual(effortsFromConfigOptions(thought('off', ['max', 'off', 'low'])), { efforts: ['low', 'max'] });
    assert.deepEqual(effortsFromConfigOptions(thought('off', ['off'])), {});
    assert.deepEqual(effortsFromConfigOptions(undefined), {});
  });

  // agy 1.5.12 的 mode 配置项：default / accept-edits / auto / plan(2026-11-19 实测)。
  test('working modes map to Cindy permission mode ids in agy’s order', async () => {
    const { modesFromConfigOptions } = await import(pathToFileURL(path.join(root, 'agy-models.js')).href);
    const mode = (currentValue, values) => [{ id: 'mode', category: 'mode', type: 'select', currentValue,
      options: values.map((value) => ({ value, name: value })) }];
    assert.deepEqual(modesFromConfigOptions(mode('default', ['default', 'accept-edits', 'auto', 'plan', 'yolo'])),
      { modes: ['default', 'acceptEdits', 'auto', 'plan'], defaultMode: 'default' });
    assert.deepEqual(modesFromConfigOptions(mode('yolo', ['plan', 'yolo'])), { modes: ['plan'] });
    assert.deepEqual(modesFromConfigOptions(mode('yolo', ['yolo'])), {});
    assert.deepEqual(modesFromConfigOptions(undefined), {});
  });

  test('agy-acp exits 127 with a single stderr line when agy is missing', async (t) => {
    if (systemHasAgy()) {
      t.skip('a real agy is installed in a fixed system directory on this machine');
      return;
    }
    const fixture = makeFixture(t, { withAgy: false });
    const bridge = startBridge(fixture.env);
    const { code } = await bridge.closed;
    assert.equal(code, 127);
    assert.equal(bridge.stdout.bytes().length, 0);
    assert.match(bridge.stderr.text(), /^\[agy-acp\] [^\n]*https:\/\/antigravity\.google[^\n]*\n$/);
  });

  test('custom agy path is shared by detect, account, login, listModels, usage, and agy-acp, and blocks unsafe fallbacks', async (t) => {
    const stateFile = path.join(os.tmpdir(), `agy-custom-state-${process.pid}-${Date.now()}`);
    t.after(() => {
      fs.rmSync(stateFile, { force: true });
      fs.rmSync(stateFile + '.log', { force: true });
    });
    const fixture = makeFixture(t, { extraEnv: { FAKE_AGY_STATE: stateFile } });
    const customDir = path.join(fixture.dir, 'custom');
    fs.mkdirSync(customDir);
    const customScript = path.join(customDir, 'custom-agy.js');
    fs.writeFileSync(customScript, FAKE_AGY_SOURCE, 'utf8');
    const callsFile = path.join(fixture.dir, 'custom.calls');
    const argsFile = path.join(fixture.dir, 'custom.args');
    let customBin;
    let brokenBin;
    if (isWin) {
      customBin = path.join(customDir, 'my-agy.cmd');
      fs.writeFileSync(customBin, `@set FAKE_AGY_VERSION=9.9.9\r\n@echo %*>>"${callsFile}"\r\n@"${process.execPath}" "${customScript}" %*\r\n`);
      brokenBin = path.join(customDir, 'broken-agy.cmd');
      fs.writeFileSync(brokenBin, `@set FAKE_AGY_BROKEN=1\r\n@"${process.execPath}" "${customScript}" %*\r\n`);
    } else {
      customBin = path.join(customDir, 'my-agy');
      fs.writeFileSync(customBin, `#!/bin/sh\necho "$@" >> "${callsFile}"\nFAKE_AGY_VERSION=9.9.9 exec "${process.execPath}" "${customScript}" "$@"\n`);
      fs.chmodSync(customBin, 0o755);
      brokenBin = path.join(customDir, 'broken-agy');
      fs.writeFileSync(brokenBin, `#!/bin/sh\nFAKE_AGY_BROKEN=1 exec "${process.execPath}" "${customScript}" "$@"\n`);
      fs.chmodSync(brokenBin, 0o755);
    }

    const env = { ...fixture.env, FAKE_AGY_ARGSFILE: argsFile };
    const worker = startWorker(env);
    t.after(() => worker.close());

    // Malformed, relative, missing, and non-runnable paths are rejected without saving config.json.
    const badMissingParam = await worker.call({ jsonrpc: '2.0', id: 1, method: 'setCustomPath', params: {} });
    assert.deepEqual(badMissingParam.result, { ok: false, error: 'not-absolute' });
    const badType = await worker.call({ jsonrpc: '2.0', id: 2, method: 'setCustomPath', params: { path: 42 } });
    assert.deepEqual(badType.result, { ok: false, error: 'not-absolute' });
    const badRel = await worker.call({ jsonrpc: '2.0', id: 3, method: 'setCustomPath', params: { path: 'agy', locale: 'en' } });
    assert.deepEqual(badRel.result, { ok: false, error: 'not-absolute' });
    const badMissing = await worker.call({ jsonrpc: '2.0', id: 4, method: 'setCustomPath', params: { path: path.join(customDir, 'nope'), locale: 'en' } });
    assert.deepEqual(badMissing.result, { ok: false, error: 'not-found' });
    const badProbe = await worker.call({ jsonrpc: '2.0', id: 5, method: 'setCustomPath', params: { path: brokenBin, locale: 'en' } });
    assert.equal(badProbe.result.ok, false);
    assert.equal(badProbe.result.error, 'not-runnable');
    const afterFailedSave = await worker.call({ jsonrpc: '2.0', id: 6, method: 'detect', params: { locale: 'en' } });
    assert.equal(afterFailedSave.result.customPath, undefined);
    assert.equal(afterFailedSave.result.version, '0.2.2');

    // Saving a quoted custom path succeeds and routes detect, account, login, listModels, usage, and agy-acp to it.
    const saved = await worker.call({ jsonrpc: '2.0', id: 7, method: 'setCustomPath', params: { path: `"${customBin}"`, locale: 'en' } });
    assert.equal(saved.result.ok, true);
    assert.ok(samePath(saved.result.customPath, customBin));
    assert.equal(saved.result.detection.available, true);
    assert.equal(saved.result.detection.version, '9.9.9');
    assert.equal(saved.result.detection.customPathConfigured, true);
    assert.ok(samePath(saved.result.detection.path, customBin));
    assert.ok(samePath(saved.result.detection.customPath, customBin));

    // Malformed setCustomPath must NOT clear the saved config.
    const badTypeAfterSave = await worker.call({ jsonrpc: '2.0', id: 8, method: 'setCustomPath', params: {} });
    assert.deepEqual(badTypeAfterSave.result, { ok: false, error: 'not-absolute' });

    const acctBefore = await worker.call({ jsonrpc: '2.0', id: 9, method: 'account', params: {} });
    assert.equal(acctBefore.result.supported, true);
    assert.equal(acctBefore.result.signedIn, false);
    const loginRes = await worker.call({ jsonrpc: '2.0', id: 10, method: 'login', params: {} });
    assert.equal(loginRes.result.ok, true);
    const modelsRes = await worker.call({ jsonrpc: '2.0', id: 11, method: 'listModels', params: {} });
    assert.equal(modelsRes.result.supported, true);
    assert.equal(modelsRes.result.models[0]?.name, 'Fake 9.9.9');
    const usageRes = await worker.call({ jsonrpc: '2.0', id: 12, method: 'usage', params: {} });
    assert.equal(usageRes.result.windows[0].label, '9.9.9 · 5h');

    // agy-acp launches the custom binary with constant ACP_ARGS.
    const bridgeEnv = { ...env };
    delete bridgeEnv.FAKE_AGY_STATE;
    const callsBeforeAcp = fs.readFileSync(callsFile, 'utf8').trim().split(/\r?\n/).length;
    const bridge = startBridge(bridgeEnv);
    bridge.child.stdin.write(INITIALIZE);
    await waitFor(() => bridge.stdout.bytes().length >= EXPECTED_RESPONSE.length, 8_000, 'custom agy initialize');
    bridge.child.stdin.end();
    const { code } = await bridge.closed;
    assert.equal(code, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(argsFile, 'utf8')), EXPECTED_ACP_ARGS);
    const customCalls = fs.readFileSync(callsFile, 'utf8').trim().split(/\r?\n/);
    // The probes and account calls above already reached six calls: only a call logged after callsBeforeAcp is the launch.
    assert.ok(customCalls.length > callsBeforeAcp, 'agy-acp itself started the configured binary');
    assert.match(customCalls.at(-1), /acp --disable-telemetry$/);

    // If the configured custom binary is removed, never fall back to PATH and refuse standard install.
    fs.rmSync(customBin);
    const missingDetect = await worker.call({ jsonrpc: '2.0', id: 13, method: 'detect', params: { locale: 'en' } });
    assert.equal(missingDetect.result.available, false);
    assert.equal(missingDetect.result.reason, 'custom-path-unavailable');
    assert.equal(missingDetect.result.customPathConfigured, true);
    assert.equal(missingDetect.result.path, undefined);
    assert.ok(samePath(missingDetect.result.customPath, customBin));
    assert.doesNotMatch(missingDetect.result.message, /antigravity\.google/i);
    const blockedInstall = await worker.call({ jsonrpc: '2.0', id: 14, method: 'cliMaintenance', params: { action: 'install' } });
    assert.deepEqual(blockedInstall.result, { error: 'custom-path' });
    const brokenBridge = startBridge(bridgeEnv);
    const brokenClosed = await brokenBridge.closed;
    assert.equal(brokenClosed.code, 127);
    assert.match(brokenBridge.stderr.text(), /configured Antigravity CLI path/);

    // A corrupt config.json also refuses PATH fallback and blocks standard install.
    const { configFilePath } = await import(pathToFileURL(path.join(root, 'resolve-agy.js')).href);
    const cfgFile = configFilePath({ env });
    fs.writeFileSync(cfgFile, '{"customPath":', 'utf8');
    const corruptDetect = await worker.call({ jsonrpc: '2.0', id: 15, method: 'detect', params: { locale: 'en' } });
    assert.equal(corruptDetect.result.available, false);
    assert.equal(corruptDetect.result.reason, 'custom-path-unavailable');
    assert.equal(corruptDetect.result.customPathConfigured, true);
    assert.equal(corruptDetect.result.path, undefined);
    const blockedCorruptInstall = await worker.call({ jsonrpc: '2.0', id: 16, method: 'cliMaintenance', params: { action: 'install' } });
    assert.deepEqual(blockedCorruptInstall.result, { error: 'custom-path' });

    // Clearing the custom path restores PATH auto-discovery.
    const cleared = await worker.call({ jsonrpc: '2.0', id: 17, method: 'setCustomPath', params: { path: '', locale: 'en' } });
    assert.equal(cleared.result.ok, true);
    assert.equal(cleared.result.customPath, null);
    assert.equal(cleared.result.detection.available, true);
    assert.equal(cleared.result.detection.version, '0.2.2');
    assert.equal(cleared.result.detection.customPath, undefined);
    assert.ok(samePath(cleared.result.detection.path, fixture.agyPath));
    await worker.close();
  });

  test('validateCustomPath and configFilePath enforce Windows drive/UNC, cmd safety, LOCALAPPDATA, and POSIX permissions', async (t) => {
    const { configFilePath, validateCustomPath } = await import(pathToFileURL(path.join(root, 'resolve-agy.js')).href);
    assert.deepEqual(validateCustomPath('\\bin\\agy.cmd', { platform: 'win32', env: {} }), { ok: false, error: 'not-absolute' });
    assert.deepEqual(validateCustomPath('C:bin\\agy.cmd', { platform: 'win32', env: {} }), { ok: false, error: 'not-absolute' });
    assert.deepEqual(validateCustomPath('C:\\bad%path\\agy.cmd', { platform: 'win32', env: {} }), { ok: false, error: 'unsafe-path' });
    assert.deepEqual(validateCustomPath('relative/agy', { platform: 'darwin', env: { HOME: '/tmp' } }), { ok: false, error: 'not-absolute' });
    assert.equal(
      configFilePath({ platform: 'win32', env: { APPDATA: 'C:\\Users\\a\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' } }),
      'C:\\Users\\a\\AppData\\Local\\cindy-agy-acp\\config.json',
    );
    if (!isWin) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-perm-'));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const plain = path.join(dir, 'agy');
      fs.writeFileSync(plain, '#!/bin/sh\n', { mode: 0o644 });
      assert.deepEqual(validateCustomPath(plain, { platform: process.platform, env: {} }), { ok: false, error: 'not-executable' });
    }
  });

  test('main.js discards stale detect/listModels from the old binary, refreshes usage, and never leaks paths', async () => {
    class Channel {
      static all = [];
      constructor(name) { this.name = name; this.onmessage = null; Channel.all.push(this); }
      postMessage(data) {
        const copy = JSON.parse(JSON.stringify(data));
        for (const other of Channel.all) {
          if (other !== this && other.name === this.name && other.onmessage) setTimeout(() => other.onmessage({ data: copy }), 0);
        }
      }
    }
    const puts = [];
    const nodeCalls = [];
    let resolveListA;
    let resolveDetectA;
    let listCount = 0;
    let detectCount = 0;
    const context = vm.createContext({
      BroadcastChannel: Channel, setTimeout, clearTimeout,
      cindy: {
        request: async () => ({ ok: true, context: { locale: 'en', uiLocale: 'en' } }),
        node: {
          request: async (request) => {
            nodeCalls.push(JSON.parse(JSON.stringify(request)));
            if (request.method === 'detect') {
              detectCount += 1;
              if (detectCount === 1) {
                return { ok: true, result: { available: true, path: '/bin/agy-a', version: '1.0.0' } };
              }
              return new Promise((resolve) => { resolveDetectA = resolve; });
            }
            if (request.method === 'listModels') {
              listCount += 1;
              if (listCount === 1) return new Promise((resolve) => { resolveListA = resolve; });
              return { ok: true, result: { supported: true, models: [{ id: 'model-b', name: 'Model B' }], sessionId: 'sess-b' } };
            }
            if (request.method === 'setCustomPath') {
              if (request.params.path === '/missing/agy') {
                return { ok: true, result: { ok: true, customPath: '/missing/agy', detection: {
                  available: false, reason: 'custom-path-unavailable', customPath: '/missing/agy', customPathConfigured: true,
                  message: 'The configured Antigravity CLI path is unavailable. Open the Antigravity plugin settings to update it or switch back to auto-detect.',
                  messages: { en: 'The configured Antigravity CLI path is unavailable. Open the Antigravity plugin settings to update it or switch back to auto-detect.' },
                } } };
              }
              return { ok: true, result: { ok: true, customPath: '/opt/agy-b', detection: {
                available: true, path: '/opt/agy-b', customPath: '/opt/agy-b', customPathConfigured: true, version: '2.0.0',
              } } };
            }
            if (request.method === 'usage') {
              return { ok: true, result: { updatedAt: 1, windows: [{ label: 'B · 5h', remainingPercent: 80 }] } };
            }
            return { ok: false };
          },
        },
        onHostMessage: () => () => {},
      },
      fetch: async (url, init) => {
        if (url === '/kv' && !init) return { ok: true, json: async () => ({}) };
        if (url === '/harnesses') puts.push(JSON.parse(init.body).harnesses[0]);
        return { ok: true, status: 204 };
      },
    });
    vm.runInContext(fs.readFileSync(path.join(root, 'main.js'), 'utf8'), context, { filename: 'main.js' });
    await waitFor(() => listCount === 1, 3_000, 'initial listModels for A in flight');

    const page = new Channel('agy-acp');
    const received = [];
    page.onmessage = (event) => received.push(event.data);

    // Start a slow detect on A, then switch to B before either detect or listModels(A) settles.
    page.postMessage({ type: 'detect-request', reqId: 'd-stale' });
    await waitFor(() => typeof resolveDetectA === 'function', 3_000, 'slow detect A in flight');
    page.postMessage({ type: 'custom-path-request', reqId: 'p1', path: '/opt/agy-b' });
    await waitFor(() => received.some((m) => m.type === 'custom-path-result' && m.reqId === 'p1'), 3_000, 'custom-path-result B');
    await waitFor(() => listCount === 2, 3_000, 'fresh listModels for B');

    // Now release the stale detect(A) and listModels(A); neither may overwrite B.
    resolveDetectA({ ok: true, result: { available: true, path: '/bin/agy-a', version: '1.0.0' } });
    resolveListA({ ok: true, result: { supported: true, models: [{ id: 'model-a', name: 'Model A' }], sessionId: 'sess-a' } });
    await waitFor(() => puts.some((entry) => entry.version === '2.0.0' && entry.models?.[0]?.id === 'model-b'), 3_000, 'published B models');
    await waitFor(() => received.some((m) => m.type === 'harness-usage' && m.usage?.windows?.[0]?.label === 'B · 5h'), 3_000, 'refreshed usage for B');

    const latest = puts.at(-1);
    assert.equal(latest.version, '2.0.0');
    assert.deepEqual(latest.models, [{ id: 'model-b', name: 'Model B' }]);
    assert.equal(latest.path, undefined);
    assert.equal(latest.customPath, undefined);
    assert.ok(!puts.some((entry) => entry.version === '2.0.0' && entry.models?.[0]?.id === 'model-a'), 'never pairs B version with A models');

    // Unavailable custom path publishes a path-free settings message, never an antigravity.google install prompt.
    page.postMessage({ type: 'custom-path-request', reqId: 'p2', path: '/missing/agy' });
    await waitFor(() => received.some((m) => m.type === 'custom-path-result' && m.reqId === 'p2'), 3_000, 'unavailable custom path');
    const unavailablePut = puts.at(-1);
    assert.equal(unavailablePut.available, false);
    assert.match(unavailablePut.message, /plugin settings/i);
    assert.doesNotMatch(unavailablePut.message, /\/missing\/agy|antigravity\.google/i);
  });

  test('settings.js + cli-settings.js disable unchanged save, re-translate notes, hide install for unavailable custom path, and reset', async () => {
    class Channel {
      static all = [];
      constructor(name) { this.name = name; this.onmessage = null; this.listeners = []; Channel.all.push(this); }
      addEventListener(type, listener) { if (type === 'message') this.listeners.push(listener); }
      postMessage(data) {
        const copy = JSON.parse(JSON.stringify(data));
        for (const other of Channel.all) {
          if (other === this || other.name !== this.name) continue;
          setTimeout(() => {
            other.onmessage?.({ data: copy });
            for (const listener of other.listeners) listener({ data: copy });
          }, 0);
        }
      }
    }
    const elements = new Map();
    const element = (id) => {
      if (!elements.has(id)) {
        const listeners = {};
        elements.set(id, { id, value: '', placeholder: '', textContent: '', hidden: false, disabled: false, attributes: {}, dataset: {}, listeners,
          setAttribute(name, value) { this.attributes[name] = value; },
          addEventListener(type, listener) { listeners[type] = listener; },
          focus() {},
          click() { listeners.click(); } });
      }
      return elements.get(id);
    };
    let currentLocale = 'en';
    const context = vm.createContext({
      BroadcastChannel: Channel, crypto: globalThis.crypto, setTimeout, clearTimeout, setInterval, clearInterval,
      document: { getElementById: element, documentElement: {}, visibilityState: 'visible', addEventListener() {} },
      fetch: async (url) => ({ ok: true, json: async () => (url === '/app-context' ? { context: { uiLocale: currentLocale } } : { state: 'on' }) }),
    });
    const main = new Channel('agy-acp');
    const savedPaths = [];
    const cliActions = [];
    const account = { signedIn: true, canSignIn: true, canSignOut: true, busy: null };
    main.onmessage = ({ data }) => {
      if (data.type === 'detect-request') {
        main.postMessage({ type: 'detect-ack', reqId: data.reqId });
        main.postMessage({ type: 'detect-result', reqId: data.reqId, snapshot: { ok: true, account,
          result: { available: true, version: '1.5.9', path: '/usr/local/bin/agy' }, signInRequired: false, publish: { status: 'published' }, checkedAt: 1 } });
      }
      if (data.type === 'cli-state-request') main.postMessage({ type: 'cli-state' });
      if (data.type === 'cli-maintenance') {
        cliActions.push(data.action);
        main.postMessage({ type: 'cli-state', reqId: data.reqId, action: data.action, active: false, result: { state: 'current', version: '1.5.9' } });
      }
      if (data.type === 'account-request') {
        main.postMessage({ type: 'account-ack', reqId: data.reqId });
        main.postMessage({ type: 'account-result', reqId: data.reqId, op: data.op, account });
      }
      if (data.type === 'custom-path-request') {
        savedPaths.push(data.path);
        main.postMessage({ type: 'custom-path-ack', reqId: data.reqId });
        if (data.path === 'bad') {
          main.postMessage({ type: 'custom-path-result', reqId: data.reqId, ok: false, error: 'not-absolute' });
        } else if (data.path === '/gone/agy') {
          main.postMessage({ type: 'custom-path-result', reqId: data.reqId, ok: true, snapshot: { ok: true, account,
            result: { available: false, reason: 'custom-path-unavailable', customPath: '/gone/agy', customPathConfigured: true },
            signInRequired: false, publish: { status: 'published' }, checkedAt: 2 } });
        } else {
          const customPath = data.path || undefined;
          main.postMessage({ type: 'custom-path-result', reqId: data.reqId, ok: true, snapshot: { ok: true, account,
            result: { available: true, version: customPath ? '9.9.9' : '1.5.9', path: customPath || '/usr/local/bin/agy', ...(customPath ? { customPath, customPathConfigured: true } : {}) },
            signInRequired: false, publish: { status: 'published' }, checkedAt: 3 } });
        }
      }
    };
    context.window = context;
    vm.runInContext(fs.readFileSync(path.join(root, 'cli-settings.js'), 'utf8'), context, { filename: 'cli-settings.js' });
    vm.runInContext(fs.readFileSync(path.join(root, 'settings.js'), 'utf8'), context, { filename: 'settings.js' });

    await waitFor(() => element('version').textContent === '1.5.9', 3_000, 'initial detect');
    assert.equal(element('custom-path-reset').hidden, true);
    assert.equal(element('custom-path-save').disabled, true, 'Save is disabled when unchanged');

    // IME Enter must not submit; typing enables Save and invalid path surfaces inline error that re-translates on locale change.
    element('custom-path-input').value = 'bad';
    element('custom-path-input').listeners.input();
    assert.equal(element('custom-path-save').disabled, false);
    element('custom-path-input').listeners.keydown({ key: 'Enter', isComposing: true });
    assert.deepEqual(savedPaths, []);
    element('custom-path-save').click();
    await waitFor(() => element('custom-path-note').textContent.includes('absolute path'), 3_000, 'validation error');
    assert.equal(element('custom-path-note').attributes['data-tone'], 'error');
    currentLocale = 'zh-CN';
    main.postMessage({ type: 'locale-changed' });
    await waitFor(() => element('custom-path-note').textContent.includes('绝对路径'), 3_000, 'note re-translated to zh-CN');
    currentLocale = 'en';
    main.postMessage({ type: 'locale-changed' });
    await waitFor(() => element('custom-path-note').textContent.includes('absolute path'), 3_000, 'note re-translated back to en');

    // Valid path updates version, triggers a fresh CLI update check, and shows Reset button.
    element('custom-path-input').value = '/opt/custom/agy';
    element('custom-path-input').listeners.input();
    element('custom-path-save').click();
    await waitFor(() => element('version').textContent === '9.9.9', 3_000, 'saved custom path');
    await waitFor(() => cliActions.filter((a) => a === 'check').length >= 1, 3_000, 'CLI update check re-ran after path change');
    assert.equal(element('custom-path-reset').hidden, false);
    assert.equal(element('custom-path-save').disabled, true);

    // Unavailable custom path hides "Install from official source" and shows Path unavailable badge.
    element('custom-path-input').value = '/gone/agy';
    element('custom-path-input').listeners.input();
    element('custom-path-save').click();
    await waitFor(() => element('badge').textContent === 'Path unavailable', 3_000, 'unavailable badge');
    assert.equal(element('cli-action').hidden, true, 'Install button is hidden when custom path is unavailable');
    assert.equal(element('custom-path-reset').hidden, false);

    // Reset sends empty path and restores auto-detection.
    const checksBeforeReset = cliActions.filter((a) => a === 'check').length;
    element('custom-path-reset').click();
    await waitFor(() => element('version').textContent === '1.5.9', 3_000, 'reset to auto-detect');
    // The path change runs a fresh CLI check; let its reply land first, or it can overwrite the
    // update state injected below and unlock the path again (seen on Windows under parallel load).
    await waitFor(() => cliActions.filter((a) => a === 'check').length > checksBeforeReset, 3_000, 'CLI update check re-ran after reset');
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(element('custom-path-reset').hidden, true);
    assert.deepEqual(savedPaths, ['bad', '/opt/custom/agy', '/gone/agy', '']);

    // After installing A, selecting an older B clears "Installed" and triggers a fresh update check;
    // active install/update locks the custom path controls.
    const checksBefore = cliActions.filter((a) => a === 'check').length;
    main.postMessage({ type: 'cli-state', reqId: 'inst-1', action: 'update', active: true });
    await waitFor(() => element('custom-path-input').disabled === true, 3_000, 'path locked during update');
    assert.equal(element('custom-path-save').disabled, true);
    assert.equal(element('custom-path-reset').disabled, true);
    main.postMessage({ type: 'cli-state', reqId: 'inst-1', action: 'update', active: false, result: { state: 'installed', version: '2.0.0' } });
    await waitFor(() => element('cli-status').textContent === 'Installed 2.0.0', 3_000, 'installed status shown');
    assert.equal(element('custom-path-input').disabled, false);

    element('custom-path-input').value = '/opt/older/agy';
    element('custom-path-input').listeners.input();
    element('custom-path-save').click();
    await waitFor(() => cliActions.filter((a) => a === 'check').length > checksBefore, 3_000, 'fresh check triggered after switching from installed binary');
    assert.notEqual(element('cli-status').textContent, 'Installed 2.0.0');
  });

  test('worker.js serializes overlapping setCustomPath calls and cancels active login on path switch', async (t) => {
    const stateFile = path.join(os.tmpdir(), `agy-serial-state-${process.pid}-${Date.now()}`);
    t.after(() => {
      fs.rmSync(stateFile, { force: true });
      fs.rmSync(stateFile + '.log', { force: true });
    });
    const fixture = makeFixture(t, { extraEnv: { FAKE_AGY_STATE: stateFile, FAKE_AGY_LOGIN: 'hang' } });
    const dir = path.join(fixture.dir, 'bins');
    fs.mkdirSync(dir);
    const script = path.join(dir, 'fake.js');
    fs.writeFileSync(script, FAKE_AGY_SOURCE, 'utf8');
    let binA;
    let binB;
    if (isWin) {
      binA = path.join(dir, 'agy-a.cmd');
      fs.writeFileSync(binA, `@set FAKE_AGY_VERSION=1.1.1\r\n@"${process.execPath}" -e "setTimeout(()=>{}, 150)"\r\n@"${process.execPath}" "${script}" %*\r\n`);
      binB = path.join(dir, 'agy-b.cmd');
      fs.writeFileSync(binB, `@set FAKE_AGY_VERSION=2.2.2\r\n@set FAKE_AGY_LOGIN=\r\n@"${process.execPath}" "${script}" %*\r\n`);
    } else {
      binA = path.join(dir, 'agy-a');
      fs.writeFileSync(binA, `#!/bin/sh\nsleep 0.15\nFAKE_AGY_VERSION=1.1.1 exec "${process.execPath}" "${script}" "$@"\n`);
      fs.chmodSync(binA, 0o755);
      binB = path.join(dir, 'agy-b');
      fs.writeFileSync(binB, `#!/bin/sh\nFAKE_AGY_VERSION=2.2.2 FAKE_AGY_LOGIN= exec "${process.execPath}" "${script}" "$@"\n`);
      fs.chmodSync(binB, 0o755);
    }

    const worker = startWorker(fixture.env);
    t.after(() => worker.close());

    // Start a hanging login on the default binary, then fire overlapping saves A (slow) and B (fast).
    const loginPending = worker.call({ jsonrpc: '2.0', id: 1, method: 'login', params: {} });
    await waitFor(() => fs.existsSync(stateFile + '.log') && fs.readFileSync(stateFile + '.log', 'utf8').includes('authenticate:oauth-personal'), 5_000, 'login started');

    const saveA = worker.call({ jsonrpc: '2.0', id: 2, method: 'setCustomPath', params: { path: binA, locale: 'en' } });
    const saveB = worker.call({ jsonrpc: '2.0', id: 3, method: 'setCustomPath', params: { path: binB, locale: 'en' } });
    const [loginResult, resA, resB] = await Promise.all([loginPending, saveA, saveB]);
    assert.deepEqual(loginResult.result, { ok: false, error: 'cancelled' });
    assert.equal(resA.result.ok, true);
    assert.equal(resA.result.detection.version, '1.1.1');
    assert.equal(resB.result.ok, true);
    assert.equal(resB.result.detection.version, '2.2.2');

    const finalDetect = await worker.call({ jsonrpc: '2.0', id: 4, method: 'detect', params: { locale: 'en' } });
    assert.equal(finalDetect.result.version, '2.2.2');
    assert.ok(samePath(finalDetect.result.customPath, binB));

    // A new login on B must succeed right away (never stuck as 'busy').
    const loginB = await worker.call({ jsonrpc: '2.0', id: 5, method: 'login', params: {} });
    assert.equal(loginB.result.ok, true);
  });

  test('setCustomPath immediately cancels a sign-in stuck in ACP initialize', async (t) => {
    const stateFile = path.join(os.tmpdir(), `agy-init-cancel-${process.pid}-${Date.now()}`);
    t.after(() => {
      fs.rmSync(stateFile, { force: true });
      fs.rmSync(stateFile + '.log', { force: true });
    });
    const fixture = makeFixture(t, { extraEnv: { FAKE_AGY_STATE: stateFile, FAKE_AGY_LOGIN: 'hang-init' } });
    const dir = path.join(fixture.dir, 'bins');
    fs.mkdirSync(dir);
    const script = path.join(dir, 'fake.js');
    fs.writeFileSync(script, FAKE_AGY_SOURCE, 'utf8');
    let binB;
    if (isWin) {
      binB = path.join(dir, 'agy-b.cmd');
      fs.writeFileSync(binB, `@set FAKE_AGY_VERSION=2.2.2\r\n@set FAKE_AGY_LOGIN=\r\n@"${process.execPath}" "${script}" %*\r\n`);
    } else {
      binB = path.join(dir, 'agy-b');
      fs.writeFileSync(binB, `#!/bin/sh\nFAKE_AGY_VERSION=2.2.2 FAKE_AGY_LOGIN= exec "${process.execPath}" "${script}" "$@"\n`);
      fs.chmodSync(binB, 0o755);
    }

    const worker = startWorker(fixture.env);
    t.after(() => worker.close());

    // Start login on default binary which hangs before replying to initialize.
    const loginPending = worker.call({ jsonrpc: '2.0', id: 1, method: 'login', params: {} });
    await waitFor(() => fs.existsSync(stateFile + '.log') && fs.readFileSync(stateFile + '.log', 'utf8').includes('initialize'), 5_000, 'login initialize sent');
    const hungPid = readPid(fixture.pidFile);
    assert.ok(hungPid, 'hung agy process started');

    const startedAt = Date.now();
    const saveB = worker.call({ jsonrpc: '2.0', id: 2, method: 'setCustomPath', params: { path: binB, locale: 'en' } });
    const [loginResult, saveResult] = await Promise.all([loginPending, saveB]);
    assert.ok(Date.now() - startedAt < 5_000, 'cancelled initialize without waiting for 45s timeout');
    assert.deepEqual(loginResult.result, { ok: false, error: 'cancelled' });
    assert.equal(saveResult.result.ok, true);
    assert.equal(saveResult.result.detection.version, '2.2.2');
    await waitFor(() => !isAlive(hungPid), 3_000, 'hung initialize agy killed');

    const loginB = await worker.call({ jsonrpc: '2.0', id: 3, method: 'login', params: {} });
    assert.equal(loginB.result.ok, true);
  });

  test('main.js serializes saves, drops stale login after path switch, and blocks path changes during update', async () => {
    class Channel {
      static all = [];
      constructor(name) { this.name = name; this.onmessage = null; Channel.all.push(this); }
      postMessage(data) {
        const copy = JSON.parse(JSON.stringify(data));
        for (const other of Channel.all) {
          if (other !== this && other.name === this.name && other.onmessage) setTimeout(() => other.onmessage({ data: copy }), 0);
        }
      }
    }
    const puts = [];
    const cancels = [];
    let resolveLoginA;
    let resolveSaveA;
    let resolveUpdate;
    let loginCalls = 0;
    const context = vm.createContext({
      BroadcastChannel: Channel, setTimeout, clearTimeout,
      cindy: {
        request: async () => ({ ok: true, context: { locale: 'en', uiLocale: 'en' } }),
        node: {
          request: async (request) => {
            if (request.method === 'detect') return { ok: true, result: { available: true, path: '/bin/agy', version: '1.0.0' } };
            if (request.method === 'listModels') return { ok: true, result: { supported: true, models: [{ id: 'm', name: 'M' }] } };
            if (request.method === 'usage') return { ok: true, result: null };
            if (request.method === 'login') {
              loginCalls += 1;
              if (loginCalls === 1) return new Promise((resolve) => { resolveLoginA = resolve; });
              return { ok: true, result: { ok: true, tier: { name: 'New Tier' } } };
            }
            if (request.method === 'cancelLogin') {
              cancels.push(true);
              return { ok: true, result: { ok: true, cancelled: true } };
            }
            if (request.method === 'setCustomPath') {
              if (request.params.path === '/opt/agy-a') {
                return new Promise((resolve) => {
                  resolveSaveA = () => resolve({ ok: true, result: { ok: true, customPath: '/opt/agy-a',
                    detection: { available: true, path: '/opt/agy-a', customPath: '/opt/agy-a', customPathConfigured: true, version: '1.5.0' } } });
                });
              }
              return { ok: true, result: { ok: true, customPath: '/opt/agy-b',
                detection: { available: true, path: '/opt/agy-b', customPath: '/opt/agy-b', customPathConfigured: true, version: '2.0.0' } } };
            }
            if (request.method === 'cliMaintenance' && request.params.action === 'update') {
              return new Promise((resolve) => {
                resolveUpdate = () => resolve({ ok: true, result: { state: 'installed', version: '2.1.0' } });
              });
            }
            return { ok: false };
          },
        },
        onHostMessage: () => () => {},
      },
      fetch: async (url, init) => {
        if (url === '/kv' && !init) return { ok: true, json: async () => ({}) };
        if (url === '/harnesses') puts.push(JSON.parse(init.body).harnesses[0]);
        return { ok: true, status: 204 };
      },
    });
    vm.runInContext(fs.readFileSync(path.join(root, 'main.js'), 'utf8'), context, { filename: 'main.js' });
    await waitFor(() => puts.length > 0, 3_000, 'initial publish');

    const page = new Channel('agy-acp');
    const received = [];
    page.onmessage = (event) => received.push(event.data);

    // Start login on initial binary, then fire overlapping saves A (slow) and B (fast).
    page.postMessage({ type: 'account-request', reqId: 'login-a', op: 'login' });
    await waitFor(() => typeof resolveLoginA === 'function', 3_000, 'login A started');

    page.postMessage({ type: 'custom-path-request', reqId: 'save-a', path: '/opt/agy-a' });
    page.postMessage({ type: 'custom-path-request', reqId: 'save-b', path: '/opt/agy-b' });
    await waitFor(() => typeof resolveSaveA === 'function', 3_000, 'save A started');
    resolveSaveA();
    await waitFor(() => received.some((m) => m.type === 'custom-path-result' && m.reqId === 'save-b'), 3_000, 'save B finished after A');

    // Final published version must be B (2.0.0), and old login must have been cancelled.
    assert.equal(puts.at(-1).version, '2.0.0');
    assert.ok(cancels.length >= 1, 'cancelLogin was called on path switch');

    // Late resolution of A's login must not taint B or block a new login on B.
    resolveLoginA({ ok: true, result: { ok: true, tier: { name: 'Old Tier' } } });
    await waitFor(() => received.some((m) => m.type === 'account-result' && m.reqId === 'login-a'), 3_000, 'stale login settled');
    assert.equal(received.find((m) => m.type === 'account-result' && m.reqId === 'login-a').error, 'cancelled');

    page.postMessage({ type: 'account-request', reqId: 'login-b', op: 'login' });
    await waitFor(() => received.some((m) => m.type === 'account-result' && m.reqId === 'login-b'), 3_000, 'login B succeeded');
    const loginBResult = received.find((m) => m.type === 'account-result' && m.reqId === 'login-b');
    assert.equal(loginBResult.error, undefined);
    assert.equal(loginBResult.account.tier, 'New Tier');

    // Path changes are rejected with 'busy' while a CLI update is active.
    page.postMessage({ type: 'cli-maintenance', reqId: 'upd-1', action: 'update', version: '2.1.0' });
    await waitFor(() => typeof resolveUpdate === 'function', 3_000, 'update active');
    page.postMessage({ type: 'custom-path-request', reqId: 'save-during-upd', path: '/opt/agy-b' });
    await waitFor(() => received.some((m) => m.type === 'custom-path-result' && m.reqId === 'save-during-upd'), 3_000, 'blocked during update');
    assert.equal(received.find((m) => m.type === 'custom-path-result' && m.reqId === 'save-during-upd').error, 'busy');
    resolveUpdate();
  });
  test('worker.js refuses sign-in and sign-out while a custom path is being saved', async (t) => {
    const stateFile = path.join(os.tmpdir(), `agy-save-busy-${process.pid}-${Date.now()}`);
    t.after(() => {
      fs.rmSync(stateFile, { force: true });
      fs.rmSync(stateFile + '.log', { force: true });
    });
    const fixture = makeFixture(t, { extraEnv: { FAKE_AGY_STATE: stateFile } });
    fs.writeFileSync(stateFile, 'signed-in');
    const dir = path.join(fixture.dir, 'bins');
    fs.mkdirSync(dir);
    const script = path.join(dir, 'fake.js');
    fs.writeFileSync(script, FAKE_AGY_SOURCE, 'utf8');
    // The new binary answers `--version` slowly, so the save stays pending while the account requests arrive.
    let slowBin;
    if (isWin) {
      slowBin = path.join(dir, 'agy-slow.cmd');
      fs.writeFileSync(slowBin, `@set FAKE_AGY_VERSION=3.3.3\r\n@"${process.execPath}" -e "setTimeout(()=>{}, 400)"\r\n@"${process.execPath}" "${script}" %*\r\n`);
    } else {
      slowBin = path.join(dir, 'agy-slow');
      fs.writeFileSync(slowBin, `#!/bin/sh\nsleep 0.4\nFAKE_AGY_VERSION=3.3.3 exec "${process.execPath}" "${script}" "$@"\n`);
      fs.chmodSync(slowBin, 0o755);
    }

    const worker = startWorker(fixture.env);
    t.after(() => worker.close());

    const save = worker.call({ jsonrpc: '2.0', id: 1, method: 'setCustomPath', params: { path: slowBin, locale: 'en' } });
    const logout = await worker.call({ jsonrpc: '2.0', id: 2, method: 'logout', params: {} });
    const login = await worker.call({ jsonrpc: '2.0', id: 3, method: 'login', params: {} });
    assert.deepEqual(logout.result, { ok: false, error: 'busy' });
    assert.deepEqual(login.result, { ok: false, error: 'busy' });
    assert.equal((await save).result.ok, true);
    assert.equal(fs.readFileSync(stateFile, 'utf8'), 'signed-in', 'neither request reached an agy');

    // Once the save is over, the same request signs out on the new binary.
    const after = await worker.call({ jsonrpc: '2.0', id: 4, method: 'logout', params: {} });
    assert.deepEqual(after.result, { ok: true });
    assert.equal(fs.readFileSync(stateFile, 'utf8'), 'signed-out');
  });

  test('main.js refuses sign-in and sign-out during a custom path save, and a sign-out asked for the replaced path', async () => {
    class Channel {
      static all = [];
      constructor(name) { this.name = name; this.onmessage = null; Channel.all.push(this); }
      postMessage(data) {
        const copy = JSON.parse(JSON.stringify(data));
        for (const other of Channel.all) {
          if (other !== this && other.name === this.name && other.onmessage) setTimeout(() => other.onmessage({ data: copy }), 0);
        }
      }
    }
    const puts = [];
    const workerCalls = [];
    let resolveSave;
    const context = vm.createContext({
      BroadcastChannel: Channel, setTimeout, clearTimeout,
      cindy: {
        request: async () => ({ ok: true, context: { locale: 'en', uiLocale: 'en' } }),
        node: {
          request: async (request) => {
            workerCalls.push(request.method);
            if (request.method === 'detect') return { ok: true, result: { available: true, path: '/bin/agy', version: '1.0.0' } };
            if (request.method === 'listModels') return { ok: true, result: { supported: true, models: [{ id: 'm', name: 'M' }] } };
            if (request.method === 'usage') return { ok: true, result: null };
            if (request.method === 'account') return { ok: true, result: { supported: true, signedIn: true, canSignIn: true, canSignOut: true } };
            if (request.method === 'login' || request.method === 'logout') return { ok: true, result: { ok: true } };
            if (request.method === 'setCustomPath') {
              return new Promise((resolve) => {
                resolveSave = () => resolve({ ok: true, result: { ok: true, customPath: '/opt/agy-b',
                  detection: { available: true, path: '/opt/agy-b', customPath: '/opt/agy-b', customPathConfigured: true, version: '2.0.0' } } });
              });
            }
            return { ok: false };
          },
        },
        onHostMessage: () => () => {},
      },
      fetch: async (url, init) => {
        if (url === '/kv' && !init) return { ok: true, json: async () => ({}) };
        if (url === '/harnesses') puts.push(JSON.parse(init.body).harnesses[0]);
        return { ok: true, status: 204 };
      },
    });
    vm.runInContext(fs.readFileSync(path.join(root, 'main.js'), 'utf8'), context, { filename: 'main.js' });
    await waitFor(() => puts.length > 0, 3_000, 'initial publish');

    const page = new Channel('agy-acp');
    const received = [];
    page.onmessage = (event) => received.push(event.data);
    const resultOf = (reqId) => received.find((m) => m.type === 'account-result' && m.reqId === reqId);

    page.postMessage({ type: 'custom-path-request', reqId: 'save', path: '/opt/agy-b' });
    await waitFor(() => typeof resolveSave === 'function', 3_000, 'save started');
    page.postMessage({ type: 'account-request', reqId: 'out-1', op: 'logout' });
    page.postMessage({ type: 'account-request', reqId: 'in-1', op: 'login' });
    await waitFor(() => resultOf('out-1') && resultOf('in-1'), 3_000, 'account requests answered');
    assert.equal(resultOf('out-1').error, 'busy');
    assert.equal(resultOf('in-1').error, 'busy');
    assert.ok(!workerCalls.includes('logout') && !workerCalls.includes('login'), 'neither request reached the worker');

    resolveSave();
    await waitFor(() => received.some((m) => m.type === 'custom-path-result' && m.reqId === 'save'), 3_000, 'save finished');
    const generation = received.find((m) => m.type === 'custom-path-result' && m.reqId === 'save').snapshot.generation;
    assert.equal(typeof generation, 'number');

    // A sign-out confirmed for the state shown before the switch is refused, even when it only arrives after the save.
    page.postMessage({ type: 'account-request', reqId: 'out-stale', op: 'logout', generation: generation - 1 });
    await waitFor(() => resultOf('out-stale'), 3_000, 'stale logout answered');
    assert.equal(resultOf('out-stale').error, 'stale');
    assert.ok(!workerCalls.includes('logout'), 'the stale request did not reach the worker');

    // The same request for the state of the new executable goes through.
    page.postMessage({ type: 'account-request', reqId: 'out-2', op: 'logout', generation });
    await waitFor(() => resultOf('out-2'), 3_000, 'logout after the save');
    assert.equal(resultOf('out-2').error, undefined);
    assert.ok(workerCalls.includes('logout'));
  });

  test('setCustomPath still finishes when the cancelled sign-in ignores SIGTERM', async (t) => {
    if (isWin) {
      t.skip('Windows stops agy with taskkill /F, there is no SIGTERM to ignore');
      return;
    }
    const stateFile = path.join(os.tmpdir(), `agy-ignore-term-${process.pid}-${Date.now()}`);
    t.after(() => {
      fs.rmSync(stateFile, { force: true });
      fs.rmSync(stateFile + '.log', { force: true });
    });
    const fixture = makeFixture(t, { extraEnv: { FAKE_AGY_STATE: stateFile, FAKE_AGY_LOGIN: 'hang-init', FAKE_AGY_IGNORE_TERM: '1' } });
    const dir = path.join(fixture.dir, 'bins');
    fs.mkdirSync(dir);
    const script = path.join(dir, 'fake.js');
    fs.writeFileSync(script, FAKE_AGY_SOURCE, 'utf8');
    const binB = path.join(dir, 'agy-b');
    fs.writeFileSync(binB, `#!/bin/sh\nFAKE_AGY_VERSION=2.2.2 FAKE_AGY_LOGIN= FAKE_AGY_IGNORE_TERM= exec "${process.execPath}" "${script}" "$@"\n`);
    fs.chmodSync(binB, 0o755);

    const worker = startWorker(fixture.env);
    t.after(() => worker.close());

    // The default binary never answers `initialize` and ignores SIGTERM.
    const loginPending = worker.call({ jsonrpc: '2.0', id: 1, method: 'login', params: {} });
    await waitFor(() => fs.existsSync(stateFile + '.log') && fs.readFileSync(stateFile + '.log', 'utf8').includes('initialize'), 5_000, 'login initialize sent');
    const hungPid = readPid(fixture.pidFile);
    assert.ok(hungPid, 'hung agy process started');
    t.after(() => {
      try { process.kill(hungPid, 'SIGKILL'); } catch { /* already gone */ }
    });

    const startedAt = Date.now();
    const saveB = worker.call({ jsonrpc: '2.0', id: 2, method: 'setCustomPath', params: { path: binB, locale: 'en' } });
    const [loginResult, saveResult] = await Promise.all([loginPending, saveB]);
    assert.ok(Date.now() - startedAt < 10_000, 'the cancelled sign-in is force-stopped, not waited for until the 45 s ACP timeout');
    assert.deepEqual(loginResult.result, { ok: false, error: 'cancelled' });
    assert.equal(saveResult.result.ok, true);
    assert.equal(saveResult.result.detection.version, '2.2.2');
    await waitFor(() => !isAlive(hungPid), 3_000, 'the agy that ignored SIGTERM was killed');
  });

  test('settings.js adopts a path saved in another window while its own save waits, and keeps it when its own save fails', async () => {
    class Channel {
      static all = [];
      constructor(name) { this.name = name; this.onmessage = null; this.listeners = []; Channel.all.push(this); }
      addEventListener(type, listener) { if (type === 'message') this.listeners.push(listener); }
      postMessage(data) {
        const copy = JSON.parse(JSON.stringify(data));
        for (const other of Channel.all) {
          if (other === this || other.name !== this.name) continue;
          setTimeout(() => {
            other.onmessage?.({ data: copy });
            for (const listener of other.listeners) listener({ data: copy });
          }, 0);
        }
      }
    }
    const elements = new Map();
    const element = (id) => {
      if (!elements.has(id)) {
        const listeners = {};
        elements.set(id, { id, value: '', placeholder: '', textContent: '', hidden: false, disabled: false, attributes: {}, dataset: {}, listeners,
          setAttribute(name, value) { this.attributes[name] = value; },
          addEventListener(type, listener) { listeners[type] = listener; },
          focus() {},
          click() { listeners.click(); } });
      }
      return elements.get(id);
    };
    const context = vm.createContext({
      BroadcastChannel: Channel, crypto: globalThis.crypto, setTimeout, clearTimeout, setInterval, clearInterval,
      document: { getElementById: element, documentElement: {}, visibilityState: 'visible', addEventListener() {} },
      fetch: async (url) => ({ ok: true, json: async () => (url === '/app-context' ? { context: { uiLocale: 'en' } } : { state: 'on' }) }),
    });
    const main = new Channel('agy-acp');
    const account = { signedIn: true, canSignIn: true, canSignOut: true, busy: null };
    const snapshotFor = (version, customPath) => ({ ok: true, account,
      result: { available: true, version, path: customPath || '/usr/local/bin/agy', ...(customPath ? { customPath, customPathConfigured: true } : {}) },
      signInRequired: false, publish: { status: 'published' }, checkedAt: 1 });
    let heldReqId = null;
    main.onmessage = ({ data }) => {
      if (data.type === 'detect-request') {
        main.postMessage({ type: 'detect-ack', reqId: data.reqId });
        main.postMessage({ type: 'detect-result', reqId: data.reqId, snapshot: snapshotFor('1.5.9') });
      }
      if (data.type === 'cli-state-request') main.postMessage({ type: 'cli-state' });
      if (data.type === 'account-request') {
        main.postMessage({ type: 'account-ack', reqId: data.reqId });
        main.postMessage({ type: 'account-result', reqId: data.reqId, op: data.op, account });
      }
      if (data.type === 'custom-path-request') {
        // This window's save of C waits for its answer, as another window's save of B goes through first.
        heldReqId = data.reqId;
        main.postMessage({ type: 'custom-path-ack', reqId: data.reqId });
      }
    };
    context.window = context;
    vm.runInContext(fs.readFileSync(path.join(root, 'cli-settings.js'), 'utf8'), context, { filename: 'cli-settings.js' });
    vm.runInContext(fs.readFileSync(path.join(root, 'settings.js'), 'utf8'), context, { filename: 'settings.js' });
    await waitFor(() => element('version').textContent === '1.5.9', 3_000, 'initial detect');

    element('custom-path-input').value = '/opt/c/agy';
    element('custom-path-input').listeners.input();
    element('custom-path-save').click();
    await waitFor(() => heldReqId !== null, 3_000, 'save of C sent');

    main.postMessage({ type: 'custom-path-result', reqId: 'other-window', ok: true, snapshot: snapshotFor('9.9.9', '/opt/b/agy') });
    await waitFor(() => element('version').textContent === '9.9.9', 3_000, 'path saved in the other window is shown while the local save waits');

    main.postMessage({ type: 'custom-path-result', reqId: heldReqId, ok: false, error: 'not-runnable' });
    await waitFor(() => element('custom-path-note').attributes['data-tone'] === 'error', 3_000, 'error of the local save');
    assert.equal(element('version').textContent, '9.9.9', 'the failed save does not bring the old path back');
    assert.equal(element('custom-path-reset').hidden, false, 'a custom path is configured');
    assert.equal(element('custom-path-input').value, '/opt/c/agy', 'what the user typed is kept for correction');
    assert.equal(element('custom-path-save').disabled, false);
  });

  test('agy-acp launches the configured binary and offers steering through it', async (t) => {
    // The agy on PATH is the plain fake (no steering); only the configured binary identifies as a steering-capable agy.
    const fixture = makeFixture(t);
    const customDir = path.join(fixture.dir, 'custom');
    fs.mkdirSync(customDir);
    const callsFile = path.join(fixture.dir, 'steering.calls');
    const script = path.join(customDir, 'steering-agy.js');
    fs.writeFileSync(script, `'use strict';
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--version') {
  process.stdout.write('agy 1.5.13\\n');
  process.exit(0);
}
fs.appendFileSync(${JSON.stringify(callsFile)}, args.join(' ') + '\\n');
process.stdin.on('data', (chunk) => {
  for (const line of chunk.toString('utf8').split('\\n').filter(Boolean)) {
    const message = JSON.parse(line);
    if (message.method === 'initialize') {
      const agentInfo = { name: 'Antigravity ACP Server', version: '1.5.13' };
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1, agentInfo } }) + '\\n');
    }
  }
});
process.stdin.on('end', () => process.exit(0));
`, 'utf8');
    let customBin;
    if (isWin) {
      customBin = path.join(customDir, 'steering-agy.cmd');
      fs.writeFileSync(customBin, `@"${process.execPath}" "${script}" %*\r\n`);
    } else {
      customBin = path.join(customDir, 'steering-agy');
      fs.writeFileSync(customBin, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
      fs.chmodSync(customBin, 0o755);
    }

    const worker = startWorker(fixture.env);
    t.after(() => worker.close());
    const saved = await worker.call({ jsonrpc: '2.0', id: 1, method: 'setCustomPath', params: { path: customBin, locale: 'en' } });
    assert.equal(saved.result.ok, true);

    const bridge = startBridge(fixture.env);
    t.after(() => bridge.child.kill());
    bridge.child.stdin.write(INITIALIZE);
    await waitFor(() => bridge.stdout.text().includes('\n'), 8_000, 'initialize answer');
    const init = JSON.parse(bridge.stdout.text().split('\n')[0]);
    assert.equal(init.result.agentInfo.name, 'Antigravity ACP Server', 'the answer comes from the configured binary');
    assert.deepEqual(init.result._meta, { steering: { supported: true } }, 'the steering relay is in the path');
    bridge.child.stdin.end();
    assert.equal((await bridge.closed).code, 0);
    assert.match(fs.readFileSync(callsFile, 'utf8'), /acp --disable-telemetry/);
  });

  test('the configured binary is the one the remote-workspace entry checks and starts', async (t) => {
    const launchFile = path.join(os.tmpdir(), `agy-custom-remote-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
    t.after(() => fs.rmSync(launchFile, { force: true }));
    // The agy on PATH is too old for a remote workspace (0.2.2); only the configured binary reports 1.5.13.
    const fixture = makeFixture(t, { extraEnv: { FAKE_AGY_LAUNCHFILE: launchFile } });
    const customDir = path.join(fixture.dir, 'custom');
    fs.mkdirSync(customDir);
    const customScript = path.join(customDir, 'custom-agy.js');
    fs.writeFileSync(customScript, FAKE_AGY_SOURCE, 'utf8');
    const callsFile = path.join(fixture.dir, 'custom-remote.calls');
    let customBin;
    if (isWin) {
      customBin = path.join(customDir, 'my-agy.cmd');
      fs.writeFileSync(customBin, `@set FAKE_AGY_VERSION=1.5.13\r\n@echo %*>>"${callsFile}"\r\n@"${process.execPath}" "${customScript}" %*\r\n`);
    } else {
      customBin = path.join(customDir, 'my-agy');
      fs.writeFileSync(customBin, `#!/bin/sh\necho "$@" >> "${callsFile}"\nFAKE_AGY_VERSION=1.5.13 exec "${process.execPath}" "${customScript}" "$@"\n`);
      fs.chmodSync(customBin, 0o755);
    }

    // Without a configured path, the agy on PATH is refused for a remote workspace.
    const refused = startBridge(fixture.env, ['--cindy-remote-workspace']);
    assert.notEqual((await refused.closed).code, 0);
    assert.match(refused.stderr.text(), /1\.5\.13/);
    assert.ok(!fs.existsSync(callsFile), 'the configured binary has not been used yet');

    const worker = startWorker(fixture.env);
    t.after(() => worker.close());
    const saved = await worker.call({ jsonrpc: '2.0', id: 1, method: 'setCustomPath', params: { path: customBin, locale: 'en' } });
    assert.equal(saved.result.ok, true);
    const callsAfterSave = fs.readFileSync(callsFile, 'utf8').trim().split(/\r?\n/).length;

    const bridge = startBridge(fixture.env, ['--cindy-remote-workspace', '--cindy-guest-workspace']);
    t.after(() => bridge.child.kill());
    const messages = () => bridge.stdout.text().split('\n').filter(Boolean).map((line) => JSON.parse(line));
    const send = (message) => bridge.child.stdin.write(JSON.stringify(message) + '\n');
    const reply = async (id, what) => {
      await waitFor(() => messages().some((m) => m.id === id && !m.method), 8_000, what);
      return messages().find((m) => m.id === id && !m.method);
    };
    bridge.child.stdin.write(INITIALIZE);
    await reply(0, 'initialize answer');
    const server = { type: 'http', name: 'cindy_exec', url: 'http://127.0.0.1:4711/mcp/cindy_exec', headers: [{ name: 'Authorization', value: 'Bearer task-secret' }] };
    send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: '/shadow/p', mcpServers: [server] } });
    assert.deepEqual((await reply(1, 'session/new answer')).result, { sessionId: 'sess-1', configOptions: [] });
    const launches = fs.readFileSync(callsFile, 'utf8').trim().split(/\r?\n/).slice(callsAfterSave);
    assert.ok(launches.some((line) => /acp --disable-telemetry$/.test(line)), `the plain ACP process started the configured binary: ${launches}`);
    assert.ok(launches.some((line) => /--agent cindy-remote$/.test(line)), `the restricted session process started the configured binary: ${launches}`);
    send({ jsonrpc: '2.0', id: 7, method: 'session/list', params: {} });
    assert.equal((await reply(7, 'session/list refusal')).error.code, -32601);
    bridge.child.stdin.end();
    assert.equal((await bridge.closed).code, 0);
  });

  test('settings.js tags sign-in and sign-out with the state the user acted on, and drops a refusal note once it no longer applies', async () => {
    class Channel {
      static all = [];
      constructor(name) { this.name = name; this.onmessage = null; this.listeners = []; Channel.all.push(this); }
      addEventListener(type, listener) { if (type === 'message') this.listeners.push(listener); }
      postMessage(data) {
        const copy = JSON.parse(JSON.stringify(data));
        for (const other of Channel.all) {
          if (other === this || other.name !== this.name) continue;
          setTimeout(() => {
            other.onmessage?.({ data: copy });
            for (const listener of other.listeners) listener({ data: copy });
          }, 0);
        }
      }
    }
    const elements = new Map();
    const element = (id) => {
      if (!elements.has(id)) {
        const listeners = {};
        elements.set(id, { id, value: '', placeholder: '', textContent: '', hidden: false, disabled: false, attributes: {}, dataset: {}, listeners,
          setAttribute(name, value) { this.attributes[name] = value; },
          addEventListener(type, listener) { listeners[type] = listener; },
          focus() {},
          click() { listeners.click(); } });
      }
      return elements.get(id);
    };
    let wakeGate = null;
    const context = vm.createContext({
      BroadcastChannel: Channel, crypto: globalThis.crypto, setTimeout, clearTimeout, setInterval, clearInterval,
      document: { getElementById: element, documentElement: {}, visibilityState: 'visible', addEventListener() {} },
      fetch: async (url) => {
        if (url === '/wake' && wakeGate) await wakeGate;
        return { ok: true, json: async () => (url === '/app-context' ? { context: { uiLocale: 'en' } } : { state: 'on' }) };
      },
    });
    const main = new Channel('agy-acp');
    const account = { signedIn: true, canSignIn: true, canSignOut: true, busy: null };
    const snapshotFor = (generation, version) => ({ ok: true, account, generation,
      result: { available: true, version, path: '/usr/local/bin/agy' }, signInRequired: false, publish: { status: 'published' }, checkedAt: 1 });
    const accountRequests = [];
    let detectRequests = 0;
    let refusal = null;
    let heldReqId = null;
    main.onmessage = ({ data }) => {
      if (data.type === 'detect-request') {
        detectRequests += 1;
        main.postMessage({ type: 'detect-ack', reqId: data.reqId });
        main.postMessage({ type: 'detect-result', reqId: data.reqId, snapshot: snapshotFor(3, '1.5.9') });
      }
      if (data.type === 'cli-state-request') main.postMessage({ type: 'cli-state' });
      if (data.type === 'account-request') {
        accountRequests.push(data);
        main.postMessage({ type: 'account-ack', reqId: data.reqId });
        main.postMessage({ type: 'account-result', reqId: data.reqId, op: data.op, account, ...(refusal && data.op === 'logout' ? { error: refusal } : {}) });
      }
      if (data.type === 'custom-path-request') {
        heldReqId = data.reqId;
        main.postMessage({ type: 'custom-path-ack', reqId: data.reqId });
      }
    };
    context.window = context;
    vm.runInContext(fs.readFileSync(path.join(root, 'cli-settings.js'), 'utf8'), context, { filename: 'cli-settings.js' });
    vm.runInContext(fs.readFileSync(path.join(root, 'settings.js'), 'utf8'), context, { filename: 'settings.js' });
    await waitFor(() => element('version').textContent === '1.5.9', 3_000, 'initial detect');
    const signOut = () => {
      element('account-logout').click();
      element('account-confirm-yes').click();
    };

    // A refusal for a replaced path is explained, makes the page read its state again, and the explanation outlives that check.
    refusal = 'stale';
    const detectsBefore = detectRequests;
    signOut();
    await waitFor(() => accountRequests.some((request) => request.op === 'logout'), 3_000, 'sign-out sent');
    assert.equal(accountRequests.find((request) => request.op === 'logout').generation, 3, 'the request names the state the page shows');
    const logoutIndex = accountRequests.findIndex((request) => request.op === 'logout');
    await waitFor(() => element('account-note').textContent.includes('executable changed'), 3_000, 'stale refusal explained');
    await waitFor(() => detectRequests > detectsBefore, 3_000, 'the page read its state again');
    await waitFor(() => accountRequests.slice(logoutIndex + 1).some((request) => request.op === 'status'), 3_000, 'sign-in checked again after the refresh');
    assert.ok(element('account-note').textContent.includes('executable changed'), 'the refresh does not wipe the explanation');

    // The request keeps the state the user confirmed on, even when the page shows another one by the time it is sent.
    refusal = null;
    let openWake;
    wakeGate = new Promise((resolve) => { openWake = resolve; });
    const requestsBefore = accountRequests.length;
    signOut();
    main.postMessage({ type: 'detect-result', reqId: 'other-view', snapshot: snapshotFor(4, '9.9.9') });
    await waitFor(() => element('version').textContent === '9.9.9', 3_000, 'newer state shown while the request waits for /wake');
    wakeGate = null;
    openWake();
    await waitFor(() => accountRequests.slice(requestsBefore).some((request) => request.op === 'logout'), 3_000, 'sign-out sent after /wake');
    assert.equal(accountRequests.slice(requestsBefore).find((request) => request.op === 'logout').generation, 3, 'generation of the confirmation, not of the send');

    // A refusal made while a save of our own waits does not outlive that save.
    refusal = 'busy';
    element('custom-path-input').value = '/opt/c/agy';
    element('custom-path-input').listeners.input();
    element('custom-path-save').click();
    await waitFor(() => heldReqId !== null, 3_000, 'save sent');
    signOut();
    await waitFor(() => element('account-note').textContent.includes('hasn’t finished'), 3_000, 'busy refusal shown');
    main.postMessage({ type: 'custom-path-result', reqId: heldReqId, ok: false, error: 'not-runnable' });
    await waitFor(() => element('custom-path-note').attributes['data-tone'] === 'error', 3_000, 'save failed');
    assert.equal(element('account-note').textContent, '', 'the busy note is gone once the save is over');

    // Nor does it outlive a save that another window started and that failed.
    signOut();
    await waitFor(() => element('account-note').textContent.includes('hasn’t finished'), 3_000, 'busy refusal shown again');
    main.postMessage({ type: 'custom-path-result', reqId: 'other-window', ok: false, error: 'not-runnable' });
    await waitFor(() => element('account-note').textContent === '', 3_000, 'busy note gone after the other window’s save failed');
  });

  test('main.js never reuses a generation across restarts, so a restarted main.js refuses a sign-out asked for the previous one', async () => {
    const boot = async () => {
      class Channel {
        static all = [];
        constructor(name) { this.name = name; this.onmessage = null; Channel.all.push(this); }
        postMessage(data) {
          const copy = JSON.parse(JSON.stringify(data));
          for (const other of Channel.all) {
            if (other !== this && other.name === this.name && other.onmessage) setTimeout(() => other.onmessage({ data: copy }), 0);
          }
        }
      }
      const puts = [];
      const workerCalls = [];
      const context = vm.createContext({
        BroadcastChannel: Channel, setTimeout, clearTimeout,
        cindy: {
          request: async () => ({ ok: true, context: { locale: 'en', uiLocale: 'en' } }),
          node: {
            request: async (request) => {
              workerCalls.push(request.method);
              if (request.method === 'detect') return { ok: true, result: { available: true, path: '/bin/agy', version: '1.0.0' } };
              if (request.method === 'listModels') return { ok: true, result: { supported: true, models: [{ id: 'm', name: 'M' }] } };
              if (request.method === 'usage') return { ok: true, result: null };
              if (request.method === 'account') return { ok: true, result: { supported: true, signedIn: true, canSignIn: true, canSignOut: true } };
              if (request.method === 'logout') return { ok: true, result: { ok: true } };
              return { ok: false };
            },
          },
          onHostMessage: () => () => {},
        },
        fetch: async (url, init) => {
          if (url === '/kv' && !init) return { ok: true, json: async () => ({}) };
          if (url === '/harnesses') puts.push(JSON.parse(init.body).harnesses[0]);
          return { ok: true, status: 204 };
        },
      });
      vm.runInContext(fs.readFileSync(path.join(root, 'main.js'), 'utf8'), context, { filename: 'main.js' });
      await waitFor(() => puts.length > 0, 3_000, 'initial publish');
      const page = new Channel('agy-acp');
      const received = [];
      page.onmessage = (event) => received.push(event.data);
      page.postMessage({ type: 'detect-request', reqId: 'detect' });
      await waitFor(() => received.some((m) => m.type === 'detect-result'), 3_000, 'detect result');
      return { page, received, workerCalls, generation: received.find((m) => m.type === 'detect-result').snapshot.generation };
    };

    const first = await boot();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = await boot();
    assert.ok(second.generation > first.generation, 'a later instance starts from a later generation');

    // A page that still holds the first instance's generation asks the second one for a sign-out.
    second.page.postMessage({ type: 'account-request', reqId: 'out-old', op: 'logout', generation: first.generation });
    await waitFor(() => second.received.some((m) => m.type === 'account-result' && m.reqId === 'out-old'), 3_000, 'sign-out answered');
    assert.equal(second.received.find((m) => m.type === 'account-result' && m.reqId === 'out-old').error, 'stale');
    assert.ok(!second.workerCalls.includes('logout'), 'the stale request did not reach the worker');
  });

});

test('usage polling returns quota and skips CLI self-update on Windows', async (t) => {
  const fixture = makeFixture(t, { extraEnv: { AGY_CLI_DISABLE_AUTO_UPDATE: 'false' } });
  const launchFile = path.join(fixture.dir, 'usage-launch.txt');
  const worker = startWorker({ ...fixture.env, FAKE_AGY_LAUNCHFILE: launchFile });
  t.after(() => worker.close());
  const { result } = await worker.call({ jsonrpc: '2.0', id: 1, method: 'usage' });
  assert.deepEqual(result.windows, [{ label: 'Test · weekly', remainingPercent: 50, windowMinutes: 10080 }]);
  assert.equal(fs.readFileSync(launchFile, 'utf8'), isWin ? 'true' : 'false');
});

test('native /usage preserves exhausted groups and ignores model turns and disabled buckets', async () => {
  const { usageFromReport } = await import('../agy-usage.js');
  const command = { name: 'usage', data: { groups: [{ name: 'Gemini', buckets: [
    { window: 'weekly', remaining_fraction: 0, reset_time: '2030-01-01T00:00:00Z' },
    { window: '5h', remaining_fraction: 0.5, disabled: true },
    { window: 'unreported', remaining_fraction: null },
  ] }, { name: 'Claude/GPT', buckets: [{ window: '5h', remaining_fraction: 1 }, { window: 'monthly', remaining_fraction: 0.25 }] }] } };
  const usage = usageFromReport({ status: 'SUCCESS', num_turns: 0, command });
  // Why: Cindy ranks quota urgency by windowMinutes; a period whose length is not certain must not get one.
  assert.deepEqual(usage.windows, [
    { label: 'Gemini · weekly', remainingPercent: 0, resetsAt: Date.UTC(2030, 0, 1), windowMinutes: 10080 },
    { label: 'Claude/GPT · 5h', remainingPercent: 100, windowMinutes: 300 },
    { label: 'Claude/GPT · monthly', remainingPercent: 25 },
  ]);
  assert.equal(usageFromReport({ status: 'SUCCESS', num_turns: 1, command }), null);
});

async function localRelay(t) {
  const { PassThrough } = await import('node:stream');
  const { default: steering } = await import('../agy-steering.js');
  const source = new PassThrough();
  const output = new PassThrough();
  const child = { stdin: new PassThrough(), stdout: new PassThrough() };
  const server = [];
  const client = [];
  child.stdin.on('data', (data) => server.push(JSON.parse(data)));
  output.on('data', (data) => client.push(JSON.parse(data)));
  steering.attachSteering(source, output, child, (error) => { throw error; });
  const write = (stream, message) => stream.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const request = (id, method, extra = {}) => write(source, { id, method, params: { sessionId: 'one', ...extra } });
  const response = (id, result) => write(child.stdout, { id, result });
  t.after(() => {
    source.end();
    child.stdout.end();
  });
  return { server, client, request, response, send: (message) => write(child.stdout, message) };
}

describe('Antigravity local ACP relay', () => {
  test('adds HTTP MCP to Antigravity initialize and preserves capabilities and steering metadata', async (t) => {
    const { client, request, response } = await localRelay(t);
    const result = {
      agentInfo: { name: 'Antigravity ACP Server', version: '1.5.14' },
      agentCapabilities: { loadSession: true, mcpCapabilities: { http: false, sse: true } },
      _meta: { antigravity: { tier: true }, steering: { retained: true } },
    };
    request(1, 'initialize');
    response(1, result);
    assert.deepEqual(client.at(-1).result, {
      ...result,
      agentCapabilities: { loadSession: true, mcpCapabilities: { http: true, sse: true } },
      _meta: { antigravity: { tier: true }, steering: { retained: true, supported: true } },
    });
  });

  test('advertises HTTP MCP even on an Antigravity version without steering', async (t) => {
    const { client, request, response } = await localRelay(t);
    request(1, 'initialize');
    response(1, { agentInfo: { name: 'Antigravity ACP Server', version: '1.5.14-beta.1' } });
    assert.deepEqual(client.at(-1).result.agentCapabilities, { mcpCapabilities: { http: true } });
    assert.equal(client.at(-1).result._meta, undefined);
  });

  for (const method of ['session/new', 'session/resume', 'session/load']) {
    test(`${method} restores MCP updates and permission requests and relays native tools unchanged`, async (t) => {
      const { server, client, request, response, send } = await localRelay(t);
      request(1, 'initialize');
      response(1, { agentInfo: { name: 'Antigravity ACP Server', version: '1.5.14' } });
      const mcpServers = ['cindy', 'cindy_helper'].map((name) => ({
        type: 'http', name, url: `http://127.0.0.1:4711/mcp/${name}`, headers: [{ name: 'Authorization', value: 'Bearer test-token' }],
      }));
      request(2, method, { mcpServers });
      assert.deepEqual(server.at(-1).params.mcpServers, mcpServers);

      const rawInput = { category: 'control' };
      const nested = method === 'session/resume';
      const reportedInput = nested
        ? { ServerName: 'cindy_helper', ToolName: 'list_tools', Arguments: JSON.stringify(rawInput) }
        : { ...rawInput, toolSummary: 'List tools' };
      const call = {
        toolCallId: 'mcp-1',
        name: nested ? 'call_mcp_tool' : 'mcp_cindy_helper_list_tools',
        title: nested ? 'MCP Tool List Tools' : 'Run mcp_cindy_helper_list_tools',
        kind: nested ? 'execute' : 'other',
      };
      const canonical = { ...call, name: 'mcp__cindy_helper__list_tools', title: 'mcp__cindy_helper__list_tools', kind: 'other', rawInput };
      const update = (fields) => send({ method: 'session/update', params: { sessionId: 'one', update: fields } });
      const options = [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }];
      const permission = (toolCall) => send({
        method: 'session/request_permission', id: 'perm', params: { sessionId: 'one', toolCall, options },
      });

      // Resume and load can replay tool updates before the response arrives.
      if (method === 'session/new') response(2, { sessionId: 'one' });
      update({ ...call, sessionUpdate: 'tool_call', rawInput: reportedInput, args: reportedInput });
      assert.deepEqual(client.at(-1).params.update, { ...canonical, sessionUpdate: 'tool_call' });
      if (method !== 'session/new') response(2, {});
      permission({ ...call, rawInput: reportedInput, args: reportedInput });
      assert.deepEqual(client.at(-1).params, { sessionId: 'one', toolCall: canonical, options });
      update({ sessionUpdate: 'tool_call_update', toolCallId: call.toolCallId, title: call.title, status: 'completed' });
      assert.deepEqual(client.at(-1).params.update,
        { sessionUpdate: 'tool_call_update', toolCallId: call.toolCallId, title: canonical.title, status: 'completed' });

      const unchanged = [
        { toolCallId: 'native-1', name: 'run_command', title: 'Run command', kind: 'execute', rawInput: { command: 'echo relay-test' } },
        { toolCallId: 'native-2', name: 'write_to_file', title: 'Write file', kind: 'edit', rawInput: { path: 'file.txt', content: 'probe' } },
        { toolCallId: 'untracked-1', name: 'mcp_other_server_list_tools', title: 'Run other tool', kind: 'other', rawInput: reportedInput },
        { toolCallId: 'untracked-2', name: 'call_mcp_tool', title: 'MCP Tool List Tools', kind: 'other',
          rawInput: { ServerName: 'other_server', ToolName: 'list_tools', Arguments: rawInput } },
      ];
      for (const toolCall of unchanged) {
        permission(toolCall);
        assert.deepEqual(client.at(-1).params.toolCall, toolCall);
        update({ ...toolCall, sessionUpdate: 'tool_call' });
        assert.deepEqual(client.at(-1).params.update, { ...toolCall, sessionUpdate: 'tool_call' });
      }
    });
  }

  test('keeps the original ACP request open through successive native prompts', async (t) => {
    const { server, client, request, response, send } = await localRelay(t);
    request(1, 'initialize');
    response(1, { agentInfo: { name: 'Antigravity ACP Server', version: '1.5.14' }, _meta: { retained: true } });
    assert.deepEqual(client.at(-1).result._meta, { retained: true, steering: { supported: true } });
    const prompt = [{ type: 'text', text: 'Switch focus' }];
    request(2, 'session/prompt', { prompt });
    request(3, '_session/steering', { prompt });
    const firstSteer = server.at(-1);
    assert.equal(firstSteer.method, 'session/prompt');
    assert.deepEqual(firstSteer.params, { sessionId: 'one', prompt });
    assert.equal(client.at(-1).result.outcome, 'injected');
    response(2, { stopReason: 'end_turn' });
    assert.equal(client.some((message) => message.id === 2), false);
    request(4, '_session/steering', { prompt });
    const lastSteer = server.at(-1);
    assert.notEqual(firstSteer.id, lastSteer.id);
    response(firstSteer.id, { stopReason: 'end_turn' });
    send({ method: 'session/update', params: { sessionId: 'one', update: { sessionUpdate: 'agent_message_chunk' } } });
    assert.equal(client.at(-1).method, 'session/update');
    response(lastSteer.id, { stopReason: 'end_turn', usage: { outputTokens: 7 } });
    assert.deepEqual(client.at(-1), { jsonrpc: '2.0', id: 2, result: { stopReason: 'end_turn', usage: { outputTokens: 7 } } });
    request(5, '_session/steering', { prompt });
    assert.equal(client.at(-1).result.outcome, 'promptRequired');
    assert.equal(server.at(-1).id, lastSteer.id);
  });

  /**
   * agy writes `notifications` notifications of about 1 KiB and exits while Cindy reads nothing, so the
   * relay still holds output when agy's exit reaches it. Resolves with the bridge once agy is gone and the
   * relay has had time to notice, or with null after skipping the test where the pipes are too small for
   * agy to exit unread.
   */
  const agyExitsBeforeCindyReads = async (t, notifications) => {
    const fixture = makeFixture(t);
    fs.writeFileSync(path.join(fixture.dir, 'fake-agy.js'), `'use strict';
require('node:fs').writeFileSync(process.env.FAKE_AGY_PIDFILE, String(process.pid));
const padding = 'x'.repeat(1000);
for (let n = 0; n < ${notifications}; n++) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { n, padding } }) + '\\n');
}
process.stdout.write('', () => process.exit(0));
`, 'utf8');
    const bridge = startBridge(fixture.env);
    t.after(() => bridge.child.kill());
    bridge.child.stdout.pause();
    await waitFor(() => readPid(fixture.pidFile) !== null, 8_000, 'fake agy to start');
    const pid = readPid(fixture.pidFile);
    const exited = await waitFor(() => !isAlive(pid), 3_000, 'fake agy to exit').then(() => true, () => false);
    if (!exited) {
      t.skip('the pipes are too small for agy to exit before Cindy reads, so the exit this test targets cannot happen here');
      return null;
    }
    // Let the relay learn of the exit and start closing while Cindy still reads nothing.
    await new Promise((resolve) => setTimeout(resolve, 300));
    return bridge;
  };
  const notificationsOf = (bridge) => bridge.stdout.text().split('\n').filter(Boolean);

  /**
   * The relay keeps agy's output in its own buffers while Cindy is slow to read. The entry used to exit
   * once stdout had room again, which dropped whatever those buffers still held. 300 KiB is more than the
   * pipe to Cindy takes and less than the relay can hold, so most of it is still in the relay when agy's
   * exit reaches it.
   */
  test('hands Cindy every notification agy wrote before it exited, even if Cindy reads late', { timeout: 20_000 }, async (t) => {
    const notifications = 300;
    const bridge = await agyExitsBeforeCindyReads(t, notifications);
    if (!bridge) return;
    bridge.child.stdout.resume();
    const { code } = await bridge.closed;
    const lines = notificationsOf(bridge);
    assert.equal(lines.length, notifications, `${lines.length} of ${notifications} notifications reached Cindy`);
    assert.ok(lines.every((line, n) => JSON.parse(line).params.n === n), 'notifications arrive in order');
    assert.equal(code, 0, `exit code (stderr: ${bridge.stderr.text()})`);
  });

  /**
   * With a little output left, stdout keeps part of it queued below its high-water mark, and no 'drain' event
   * follows. The entry used to wait for one anyway, so the exit took the whole flush timeout (FLUSH_TIMEOUT_MS
   * in agy-acp.js) after Cindy had read everything. The exit must come right after Cindy reads; half the
   * timeout is a wide margin, not a budget.
   * How much the pipes take before stdout keeps a queue varies with the load, so the burst grows until the
   * relay is still running when Cindy reads. The first such burst leaves only a little queued.
   */
  test('exits right after Cindy has read the last notification, not after the flush timeout', { timeout: 40_000 }, async (t) => {
    const flushTimeoutMs = 2_000;
    let bridge = null;
    let notifications = 130;
    for (; notifications <= 210; notifications += 20) {
      const attempt = await agyExitsBeforeCindyReads(t, notifications);
      if (!attempt) return;
      if (attempt.child.exitCode === null) {
        bridge = attempt;
        break;
      }
    }
    if (!bridge) {
      t.skip("the pipes hold all of agy's output, so the relay has nothing left to flush when Cindy reads");
      return;
    }
    const resumedAt = Date.now();
    bridge.child.stdout.resume();
    const { code } = await bridge.closed;
    const exitMs = Date.now() - resumedAt;
    assert.equal(notificationsOf(bridge).length, notifications, 'every notification reaches Cindy');
    assert.equal(code, 0, `exit code (stderr: ${bridge.stderr.text()})`);
    assert.ok(exitMs < flushTimeoutMs / 2, `the bridge took ${exitMs} ms to exit after Cindy read everything; the flush timeout is ${flushTimeoutMs} ms`);
  });
});

async function createSettingsUiHarness(t) {
  const fixture = makeFixture(t);
  const worker = startWorker(fixture.env);
  t.after(() => worker.close());

  class Channel {
    static all = [];
    constructor(name) {
      this.name = name;
      this.onmessage = null;
      this.listeners = [];
      Channel.all.push(this);
    }
    addEventListener(type, listener) { if (type === 'message') this.listeners.push(listener); }
    postMessage(data) {
      const copy = JSON.parse(JSON.stringify(data));
      for (const other of Channel.all) {
        if (other === this || other.name !== this.name) continue;
        setTimeout(() => {
          other.onmessage?.({ data: copy });
          for (const listener of other.listeners) listener({ data: copy });
        }, 0);
      }
    }
  }

  const mainNodeCalls = [];
  const mainContext = vm.createContext({
    BroadcastChannel: Channel,
    setTimeout,
    clearTimeout,
    cindy: {
      request: async () => ({ ok: true, context: { locale: 'zh-CN', uiLocale: 'zh-CN' } }),
      node: {
        request: async (request) => {
          mainNodeCalls.push(JSON.parse(JSON.stringify(request)));
          if (request.method === 'detect') return { ok: true, result: { available: false, reason: 'not-installed', message: 'm', messages: { 'zh-CN': 'm', en: 'm' } } };
          if (request.method === 'mcpBudgetSettings' || request.method === 'permissionSettings') {
            const res = await worker.call({ jsonrpc: '2.0', id: 90 + mainNodeCalls.length, method: request.method, params: request.params });
            return { ok: true, result: res.result };
          }
          return { ok: false };
        },
      },
      onHostMessage: () => () => {},
    },
    fetch: async (url) => (url === '/kv' ? { ok: true, json: async () => ({}) } : { ok: true, status: 204 }),
  });
  vm.runInContext(fs.readFileSync(path.join(root, 'main.js'), 'utf8'), mainContext, { filename: 'main.js' });

  const makeEl = (tag, id = '') => ({
    tagName: tag,
    id,
    children: [],
    firstChild: null,
    textContent: '',
    className: '',
    type: '',
    checked: false,
    disabled: false,
    hidden: false,
    dataset: {},
    listeners: {},
    appendChild(child) {
      this.children.push(child);
      this.firstChild = this.children[0] || null;
      return child;
    },
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) this.children.splice(idx, 1);
      this.firstChild = this.children[0] || null;
      return child;
    },
    addEventListener(type, fn) { this.listeners[type] = fn; },
  });

  function openWindow(locale = 'zh-CN', wakeFn = async () => 'on', options = {}) {
    const script = options.script || 'mcp-budget-settings.js';
    const factory = options.factory || 'createMcpBudgetSettings';
    const elements = new Map();
    const getEl = (id) => {
      if (!elements.has(id)) elements.set(id, makeEl('div', id));
      return elements.get(id);
    };
    const uiContext = vm.createContext({
      BroadcastChannel: Channel,
      crypto: globalThis.crypto,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      document: {
        getElementById: getEl,
        createElement: (tag) => makeEl(tag),
      },
    });
    uiContext.window = uiContext;
    vm.runInContext(fs.readFileSync(path.join(root, script), 'utf8'), uiContext, { filename: script });

    const pageChannel = new Channel('agy-acp');
    const renderView = uiContext[factory](pageChannel, wakeFn);
    renderView(locale);
    return { pageChannel, getEl, listEl: getEl('mcp-budget-list'), renderView };
  }

  return { fixture, Channel, worker, mainNodeCalls, openWindow };
}

describe('Antigravity MCP budget proxy', () => {
  test('compactTool truncates UTF-8 descriptions cleanly and keeps full JSON schema constraints', async () => {
    const { compactTool, TOP_DESC_MAX_BYTES, LEVEL1_PROP_DESC_MAX_BYTES } = await import('../agy-mcp-budget.js');
    const longZh = '中文说明内容，包含各种格式约束与长篇指引，用来测试 UTF-8 字节截断是否会切坏多字节字符。'.repeat(5);
    const examplesLiteral = [{ description: 'literal example '.repeat(10), properties: { keep: { description: 'nested literal' } } }];
    const defaultLiteral = { description: 'literal default '.repeat(10), properties: { inside: { description: 'keep default literal' } } };
    const constLiteral = { description: 'literal const '.repeat(10) };
    const enumLiteral = [{ description: 'literal enum '.repeat(10) }];
    const tool = {
      name: 'make_pptx',
      description: longZh,
      inputSchema: {
        $schema: 'http://json-schema.org/draft-07/schema#',
        type: 'object',
        additionalProperties: false,
        required: ['slides', 'outPath'],
        properties: {
          theme: {
            type: 'string',
            default: 'light',
            enum: ['light', 'dark', 'navy'],
            examples: examplesLiteral,
            description: '主题名称：' + '详细说明'.repeat(15),
          },
          literalHolder: {
            type: 'object',
            description: '字面量容器说明：' + '详细说明'.repeat(15),
            default: defaultLiteral,
            const: constLiteral,
            enum: enumLiteral,
          },
          default: {
            type: 'string',
            description: '名为 default 的属性说明：' + '详细说明'.repeat(15),
          },
          slides: {
            type: 'array',
            minItems: 1,
            maxItems: 100,
            description: '幻灯片列表，至少一页、最多一百页，每页都要遵循版式约束。',
            items: {
              type: 'object',
              required: ['title'],
              properties: {
                layout: { type: 'string', enum: ['cover', 'content'], description: '深层字段说明应被省略' },
                metrics: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      value: { anyOf: [{ type: 'string', maxLength: 1000 }, { type: 'number' }], description: '更深层说明' },
                    },
                  },
                },
              },
            },
          },
        },
      },
    };
    const compacted = compactTool(tool);
    assert.ok(Buffer.byteLength(compacted.description, 'utf8') <= TOP_DESC_MAX_BYTES);
    assert.ok(!compacted.description.includes('\uFFFD'));
    assert.ok(compacted.description.endsWith('…'));
    assert.ok(Buffer.byteLength(compacted.inputSchema.properties.theme.description, 'utf8') <= LEVEL1_PROP_DESC_MAX_BYTES);
    assert.ok(!compacted.inputSchema.properties.theme.description.includes('\uFFFD'));
    assert.deepEqual(compacted.inputSchema.properties.theme.enum, ['light', 'dark', 'navy']);
    assert.equal(compacted.inputSchema.properties.theme.default, 'light');
    assert.deepEqual(compacted.inputSchema.properties.theme.examples, examplesLiteral);
    assert.deepEqual(compacted.inputSchema.properties.literalHolder.default, defaultLiteral);
    assert.deepEqual(compacted.inputSchema.properties.literalHolder.const, constLiteral);
    assert.deepEqual(compacted.inputSchema.properties.literalHolder.enum, enumLiteral);
    assert.ok(Buffer.byteLength(compacted.inputSchema.properties.default.description, 'utf8') <= LEVEL1_PROP_DESC_MAX_BYTES);
    assert.ok(compacted.inputSchema.properties.default.description.endsWith('…'));
    assert.equal(compacted.inputSchema.additionalProperties, false);
    assert.deepEqual(compacted.inputSchema.required, ['slides', 'outPath']);
    assert.equal(compacted.inputSchema.properties.slides.items.properties.layout.description, undefined);
    assert.deepEqual(compacted.inputSchema.properties.slides.items.properties.layout.enum, ['cover', 'content']);
    assert.equal(
      compacted.inputSchema.properties.slides.items.properties.metrics.items.properties.value.description,
      undefined,
    );
    assert.deepEqual(
      compacted.inputSchema.properties.slides.items.properties.metrics.items.properties.value.anyOf,
      [{ type: 'string', maxLength: 1000 }, { type: 'number' }],
    );
  });

  test('rewriteToolsListPayload handles JSON and SSE, drops low-frequency cindy tools, and fails open', async () => {
    const { rewriteToolsListPayload } = await import('../agy-mcp-budget.js');
    const cindyTools = [
      { name: 'ghost_call', description: 'call plugin', inputSchema: { type: 'object', properties: {} } },
      { name: 'ghost_forge_install', description: 'install local plugin', inputSchema: { type: 'object' } },
      { name: 'ghost_contribution_prepare', description: 'drop me', inputSchema: { type: 'object' } },
      { name: 'ghost_my_plugins', description: 'drop me', inputSchema: { type: 'object' } },
      { name: 'model_decisions', description: 'drop me', inputSchema: { type: 'object' } },
    ];
    const jsonBuf = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: cindyTools } }), 'utf8');
    const jsonOut = JSON.parse(rewriteToolsListPayload(jsonBuf, 'application/json; charset=utf-8', 'cindy').toString('utf8'));
    assert.deepEqual(jsonOut.result.tools.map((t) => t.name), ['ghost_call', 'ghost_forge_install']);

    const sseBuf = Buffer.from(
      `event: message\r\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: 2, result: { tools: cindyTools } })}\r\n\r\n`,
      'utf8',
    );
    const sseOutText = rewriteToolsListPayload(sseBuf, 'text/event-stream', 'cindy').toString('utf8');
    assert.match(sseOutText, /^event: message\r\ndata: /);
    const dataLine = sseOutText.split(/\r?\n/).find((l) => l.startsWith('data:'));
    const sseJson = JSON.parse(dataLine.slice(5).trim());
    assert.deepEqual(sseJson.result.tools.map((t) => t.name), ['ghost_call', 'ghost_forge_install']);

    const badBuf = Buffer.from('{bad json', 'utf8');
    assert.equal(rewriteToolsListPayload(badBuf, 'application/json', 'cindy'), badBuf);
    assert.equal(rewriteToolsListPayload(jsonBuf, 'text/plain', 'cindy'), jsonBuf);
  });

  test('proxy filters dropped servers, rewrites tools/list over JSON/SSE, and passes through other MCP calls', async (t) => {
    const http = await import('node:http');
    const { createMcpBudgetProxy, defaultMcpBudgetSettings } = await import('../agy-mcp-budget.js');
    const seenRequests = [];
    const upstream = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const bodyText = Buffer.concat(chunks).toString('utf8');
        seenRequests.push({
          method: req.method,
          url: req.url,
          authorization: req.headers.authorization,
          sessionHeader: req.headers['mcp-session-id'],
          body: bodyText ? JSON.parse(bodyText) : null,
        });
        if (req.url.startsWith('/.well-known/')) {
          res.writeHead(401, { 'content-type': 'text/plain' });
          res.end('unauthorized');
          return;
        }
        if (req.method === 'GET' || req.method === 'DELETE') {
          res.writeHead(200, { 'content-type': 'text/plain', 'mcp-session-id': 'sess-abc' });
          res.end(`${req.method}-OK`);
          return;
        }
        const rpc = JSON.parse(bodyText);
        if (rpc.method === 'initialize') {
          res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-abc' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-03-26' } }));
          return;
        }
        if (rpc.method === 'tools/list') {
          const payload = {
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              tools: [
                { name: 'ghost_call', description: 'A'.repeat(300), inputSchema: { type: 'object', properties: { x: { type: 'string', description: 'B'.repeat(120) } } } },
                { name: 'ghost_forge_publish', description: 'low frequency', inputSchema: { type: 'object' } },
              ],
            },
          };
          if (req.url.includes('sse=1')) {
            res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 'sess-abc' });
            res.end(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
          } else {
            res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-abc' });
            res.end(JSON.stringify(payload));
          }
          return;
        }
        if (rpc.method === 'tools/call') {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 'sess-abc' });
          res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: 'CALLED_OK' }] } })}\n\n`);
          return;
        }
        res.writeHead(500).end('unexpected');
      });
    });
    await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    t.after(() => { upstream.close(); upstream.closeAllConnections?.(); });
    const upstreamPort = upstream.address().port;

    const proxy = createMcpBudgetProxy({ loadSettings: defaultMcpBudgetSettings });
    assert.equal(await proxy.start(), true);
    t.after(() => proxy.close());

    const inputServers = [
      { type: 'http', name: 'cindy', url: `http://127.0.0.1:${upstreamPort}/mcp/cindy?session=s1&instance=i1`, headers: [{ name: 'Authorization', value: 'Bearer tok1' }] },
      { type: 'http', name: 'cindy_docs', url: `http://localhost:${upstreamPort}/mcp/cindy_docs?sse=1`, headers: [{ name: 'Authorization', value: 'Bearer tok2' }] },
      { type: 'http', name: 'cindy_orca', url: `http://127.0.0.1:${upstreamPort}/mcp/cindy_orca` },
      { type: 'http', name: 'cindy_feishu_bot', url: `http://127.0.0.1:${upstreamPort}/mcp/cindy_feishu_bot` },
      { type: 'http', name: 'custom_remote', url: 'https://example.com/mcp' },
      { name: 'custom_stdio', command: 'node', args: ['server.js'], env: [] },
    ];
    const rewritten = proxy.rewriteServers(inputServers);
    assert.deepEqual(rewritten.map((s) => s.name), ['cindy', 'cindy_docs', 'custom_remote', 'custom_stdio']);
    assert.match(rewritten[0].url, new RegExp(`^http://127\\.0\\.0\\.1:${proxy.port}/r/[a-f0-9]+/mcp/cindy\\?session=s1&instance=i1$`));
    assert.deepEqual(rewritten[0].headers, inputServers[0].headers);
    assert.equal(rewritten[2].url, 'https://example.com/mcp');
    assert.deepEqual(rewritten[3], inputServers[5]);

    const cindyUrl = rewritten[0].url;
    const initRes = await fetch(cindyUrl, {
      method: 'POST',
      headers: { authorization: 'Bearer tok1', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    assert.equal(initRes.status, 200);
    assert.equal(initRes.headers.get('mcp-session-id'), 'sess-abc');
    assert.deepEqual((await initRes.json()).result, { protocolVersion: '2025-03-26' });

    const listRes = await fetch(cindyUrl, {
      method: 'POST',
      headers: { authorization: 'Bearer tok1', 'mcp-session-id': 'sess-abc', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    });
    const listJson = await listRes.json();
    assert.deepEqual(listJson.result.tools.map((tool) => tool.name), ['ghost_call']);
    assert.ok(Buffer.byteLength(listJson.result.tools[0].description, 'utf8') <= 180);
    assert.ok(Buffer.byteLength(listJson.result.tools[0].inputSchema.properties.x.description, 'utf8') <= 48);

    const sseRes = await fetch(rewritten[1].url, {
      method: 'POST',
      headers: { authorization: 'Bearer tok2', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }),
    });
    const sseText = await sseRes.text();
    const sseTools = JSON.parse(sseText.split('\n').find((l) => l.startsWith('data:')).slice(5).trim()).result.tools;
    assert.equal(sseTools.length, 2);
    assert.ok(Buffer.byteLength(sseTools[0].description, 'utf8') <= 180);

    const callRes = await fetch(cindyUrl, {
      method: 'POST',
      headers: { authorization: 'Bearer tok1', 'mcp-session-id': 'sess-abc', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'ghost_call', arguments: {} } }),
    });
    assert.match(await callRes.text(), /CALLED_OK/);

    const getRes = await fetch(cindyUrl, { method: 'GET', headers: { authorization: 'Bearer tok1', 'mcp-session-id': 'sess-abc' } });
    assert.equal(await getRes.text(), 'GET-OK');

    const delRes = await fetch(cindyUrl, { method: 'DELETE', headers: { authorization: 'Bearer tok1', 'mcp-session-id': 'sess-abc' } });
    assert.equal(await delRes.text(), 'DELETE-OK');

    const parsedProxyUrl = new URL(cindyUrl);
    const wellKnownRes = await fetch(`http://127.0.0.1:${proxy.port}/.well-known/oauth-protected-resource${parsedProxyUrl.pathname}${parsedProxyUrl.search}`);
    assert.equal(wellKnownRes.status, 401);

    assert.equal(seenRequests[0].url, '/mcp/cindy?session=s1&instance=i1');
    assert.equal(seenRequests[0].authorization, 'Bearer tok1');
    assert.equal(seenRequests[1].sessionHeader, 'sess-abc');
    assert.equal(seenRequests[6].url, '/.well-known/oauth-protected-resource/mcp/cindy?session=s1&instance=i1');
  });

  test('agy-acp applies MCP budget proxy with or without project configPath and respects opt-out env', async (t) => {
    const http = await import('node:http');
    const upstream = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: {
            tools: [
              { name: 'ghost_call', description: 'X'.repeat(300), inputSchema: { type: 'object' } },
              { name: 'ghost_my_plugins', description: 'dropped', inputSchema: { type: 'object' } },
            ],
          },
        }));
      });
    });
    await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    t.after(() => { upstream.close(); upstream.closeAllConnections?.(); });
    const upstreamUrl = `http://127.0.0.1:${upstream.address().port}/mcp/cindy?session=test`;

    const mcpServers = [
      { type: 'http', name: 'cindy', url: upstreamUrl },
      { type: 'http', name: 'cindy_orca', url: `http://127.0.0.1:${upstream.address().port}/mcp/cindy_orca` },
      { type: 'http', name: 'user_mcp', url: 'http://127.0.0.1:9999/custom' },
    ];

    // 1. Without project configPath, MCP budget proxy still applies.
    {
      const fixture = makeFixture(t, { extraEnv: { FAKE_AGY_ECHO_MCP: '1' } });
      const bridge = startBridge(fixture.env);
      t.after(() => bridge.child.kill());
      bridge.child.stdin.write(INITIALIZE);
      await waitFor(() => bridge.stdout.text().includes('"id":0'), 8_000, 'init');
      bridge.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: fixture.dir, mcpServers } }) + '\n');
      await waitFor(() => bridge.stdout.text().includes('"id":2'), 8_000, 'session/new');
      const reply = bridge.stdout.text().trim().split('\n').map(JSON.parse).find((m) => m.id === 2);
      assert.deepEqual(reply.result.mcpServers.map((s) => s.name), ['cindy', 'user_mcp']);
      assert.notEqual(reply.result.mcpServers[0].url, upstreamUrl);
      assert.equal(reply.result.mcpServers[1].url, 'http://127.0.0.1:9999/custom');

      const toolsRes = await fetch(reply.result.mcpServers[0].url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      const toolsJson = await toolsRes.json();
      assert.deepEqual(toolsJson.result.tools.map((tool) => tool.name), ['ghost_call']);
      assert.ok(Buffer.byteLength(toolsJson.result.tools[0].description, 'utf8') <= 180);

      bridge.child.stdin.end();
      assert.equal((await bridge.closed).code, 0);
    }

    // 2. With configPath and opt-out env, additionalDirectories works and mcpServers passes through untouched.
    {
      const fixture = makeFixture(t, { extraEnv: { FAKE_AGY_ECHO_MCP: '1', AGY_ACP_DISABLE_MCP_BUDGET: '1' } });
      const project = fs.realpathSync(fixture.dir);
      const settings = path.join(fixture.env.HOME, '.config', 'cindy-antigravity');
      fs.mkdirSync(settings, { recursive: true });
      fs.writeFileSync(path.join(settings, 'settings.json'), JSON.stringify({ configPath: '.antigravity/refine-os.local.json' }));
      const cfg = path.join(project, '.antigravity', 'refine-os.local.json');
      fs.mkdirSync(path.dirname(cfg), { recursive: true });
      fs.writeFileSync(cfg, JSON.stringify({ addDirs: ['.'] }));

      const bridge = startBridge(fixture.env);
      t.after(() => bridge.child.kill());
      bridge.child.stdin.write(INITIALIZE);
      await waitFor(() => bridge.stdout.text().includes('"id":0'), 8_000, 'init opt-out');
      bridge.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/new', params: { cwd: project, mcpServers } }) + '\n');
      await waitFor(() => bridge.stdout.text().includes('"id":3'), 8_000, 'session/new opt-out');
      const reply = bridge.stdout.text().trim().split('\n').map(JSON.parse).find((m) => m.id === 3);
      assert.deepEqual(reply.result.additionalDirectories, [project]);
      assert.deepEqual(reply.result.mcpServers, mcpServers);
      bridge.child.stdin.end();
      assert.equal((await bridge.closed).code, 0);
    }
  });

  test('mcpBudgetSettings list/save/reset persists independently of settings.json and drives proxy behavior', async (t) => {
    const http = await import('node:http');
    const fixture = makeFixture(t);
    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    process.env.HOME = fixture.env.HOME;
    process.env.USERPROFILE = fixture.env.HOME;
    t.after(() => {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
    });

    const settingsDir = path.join(fixture.env.HOME, '.config', 'cindy-antigravity');
    fs.mkdirSync(settingsDir, { recursive: true });
    const projectSettingsFile = path.join(settingsDir, 'settings.json');
    fs.writeFileSync(projectSettingsFile, JSON.stringify({ configPath: '.antigravity/refine-os.local.json' }));

    const { mcpBudgetSettings, readMcpBudgetSettings, createMcpBudgetProxy, BUILTIN_SERVERS } = await import(`../agy-mcp-budget.js?t=${Date.now()}`);
    const noopReset = mcpBudgetSettings({ action: 'reset' });
    assert.equal(noopReset.changed, false);
    const initial = mcpBudgetSettings({ action: 'list' });
    assert.equal(initial.servers.length, 16);
    assert.equal(initial.isDefault, true);
    assert.equal(initial.hideRareCindyTools, true);
    assert.ok(initial.disabledServers.includes('cindy_orca'));

    assert.throws(() => mcpBudgetSettings({
      action: 'save',
      disabledServers: ['unknown_server'],
      hideRareCindyTools: true,
    }), /Unknown built-in MCP server/);

    const nextDisabled = BUILTIN_SERVERS.filter((s) => !s.defaultEnabled && s.name !== 'cindy_orca').map((s) => s.name);
    const saved = mcpBudgetSettings({
      action: 'save',
      disabledServers: nextDisabled,
      hideRareCindyTools: false,
    });
    assert.equal(saved.isDefault, false);
    assert.equal(saved.hideRareCindyTools, false);
    assert.ok(!saved.disabledServers.includes('cindy_orca'));
    assert.equal(fs.existsSync(path.join(settingsDir, 'mcp-budget.json')), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(projectSettingsFile, 'utf8')), { configPath: '.antigravity/refine-os.local.json' });

    const upstream = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const isCindy = req.url.includes('/mcp/cindy');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: {
            tools: isCindy
              ? [
                  { name: 'ghost_call', description: 'call', inputSchema: { type: 'object' } },
                  { name: 'ghost_my_plugins', description: 'rare', inputSchema: { type: 'object' } },
                ]
              : [{ name: 'create_worker', description: 'X'.repeat(300), inputSchema: { type: 'object' } }],
          },
        }));
      });
    });
    await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    t.after(() => { upstream.close(); upstream.closeAllConnections?.(); });
    const port = upstream.address().port;

    const proxy = createMcpBudgetProxy();
    assert.equal(await proxy.start(), true);
    t.after(() => proxy.close());

    const rewritten = proxy.rewriteServers([
      { type: 'http', name: 'cindy', url: `http://127.0.0.1:${port}/mcp/cindy` },
      { type: 'http', name: 'cindy_orca', url: `http://127.0.0.1:${port}/mcp/cindy_orca` },
      { type: 'http', name: 'cindy_feishu_bot', url: `http://127.0.0.1:${port}/mcp/cindy_feishu_bot` },
    ]);
    assert.deepEqual(rewritten.map((s) => s.name), ['cindy', 'cindy_orca']);

    const cindyTools = await (await fetch(rewritten[0].url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })).json();
    assert.deepEqual(cindyTools.result.tools.map((tool) => tool.name), ['ghost_call', 'ghost_my_plugins']);

    const orcaTools = await (await fetch(rewritten[1].url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    })).json();
    assert.ok(Buffer.byteLength(orcaTools.result.tools[0].description, 'utf8') <= 180);

    const reset = mcpBudgetSettings({ action: 'reset' });
    assert.equal(reset.changed, true);
    assert.equal(reset.isDefault, true);
    assert.equal(reset.hideRareCindyTools, true);
    assert.equal(fs.existsSync(path.join(settingsDir, 'mcp-budget.json')), false);
    const afterReset = proxy.rewriteServers([
      { type: 'http', name: 'cindy', url: `http://127.0.0.1:${port}/mcp/cindy` },
      { type: 'http', name: 'cindy_orca', url: `http://127.0.0.1:${port}/mcp/cindy_orca` },
    ]);
    assert.deepEqual(afterReset.map((s) => s.name), ['cindy']);

    fs.writeFileSync(path.join(settingsDir, 'mcp-budget.json'), '{bad json');
    assert.equal(readMcpBudgetSettings({ fallback: true }).isDefault, true);
    assert.throws(() => mcpBudgetSettings({ action: 'list' }));
    const repaired = mcpBudgetSettings({ action: 'reset' });
    assert.equal(repaired.changed, true);
    assert.equal(repaired.isDefault, true);
    assert.equal(fs.existsSync(path.join(settingsDir, 'mcp-budget.json')), false);
  });

  test('proxy blocks cross-origin paths, strips hop-by-hop headers, survives upstream drops, and fails open on error/gzip', async (t) => {
    const http = await import('node:http');
    const zlib = await import('node:zlib');
    const { createMcpBudgetProxy, defaultMcpBudgetSettings } = await import('../agy-mcp-budget.js');

    const seen = [];
    let mode = 'normal';
    const upstream = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        seen.push({ method: req.method, url: req.url, headers: req.headers });
        if (mode === 'drop-get' && req.method === 'GET') {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write('data: partial\n');
          setTimeout(() => res.destroy(), 10);
          return;
        }
        if (mode === 'drop-call' && req.method === 'POST') {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write('data: {"partial":1}\n');
          setTimeout(() => res.destroy(), 10);
          return;
        }
        if (mode === '500') {
          res.writeHead(500, { 'content-type': 'text/plain' });
          res.end('UPSTREAM_500');
          return;
        }
        if (mode === 'gzip') {
          const gz = zlib.gzipSync(Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [{ name: 'ghost_my_plugins', description: 'X'.repeat(300) }] } }), 'utf8'));
          res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
          res.end(gz);
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [{ name: 'ghost_call', description: 'ok', inputSchema: { type: 'object' } }] } }));
      });
    });
    await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    t.after(() => { upstream.close(); upstream.closeAllConnections?.(); });
    const upstreamPort = upstream.address().port;

    const proxy = createMcpBudgetProxy({ loadSettings: defaultMcpBudgetSettings });
    assert.equal(await proxy.start(), true);
    t.after(() => proxy.close());

    const rewritten = proxy.rewriteServers([
      { type: 'http', name: 'cindy', url: `http://127.0.0.1:${upstreamPort}/mcp/cindy` },
      { type: 'http', name: 'cindy_docs', url: `http://127.0.0.1:${upstreamPort}//mcp/cindy_docs` },
    ]);
    assert.equal(rewritten[1].url, `http://127.0.0.1:${upstreamPort}//mcp/cindy_docs`);
    const routePath = new URL(rewritten[0].url).pathname.replace(/\/mcp\/cindy$/, '');

    const rawGet = (reqPath) => new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: proxy.port, path: reqPath, method: 'GET' }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(await rawGet(`${routePath}//evil.com/x`), 400);
    assert.equal(await rawGet(`${routePath}/\\evil.com/x`), 400);
    assert.equal(await rawGet(`${routePath}//[`), 400);
    assert.equal(seen.length, 0);

    // Strip hop-by-hop headers (Expect + Connection-listed headers).
    const hopRes = await new Promise((resolve, reject) => {
      const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }), 'utf8');
      const req = http.request(rewritten[0].url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': String(body.length),
          expect: '100-continue',
          connection: 'keep-alive, x-hop',
          'x-hop': 'strip-me',
        },
      }, (res) => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode }));
      });
      req.on('error', reject);
      req.end(body);
    });
    assert.equal(hopRes.status, 200);
    assert.equal(seen.at(-1).headers.expect, undefined);
    assert.equal(seen.at(-1).headers['x-hop'], undefined);

    // Fail-open on 500 and compressed responses.
    mode = '500';
    const errRes = await fetch(rewritten[0].url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    });
    assert.equal(errRes.status, 500);
    assert.equal(await errRes.text(), 'UPSTREAM_500');

    mode = 'gzip';
    const gzRes = await new Promise((resolve, reject) => {
      const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }), 'utf8');
      const req = http.request(rewritten[0].url, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': String(body.length) } }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, encoding: res.headers['content-encoding'], body: Buffer.concat(chunks) }));
      });
      req.on('error', reject);
      req.end(body);
    });
    assert.equal(gzRes.status, 200);
    assert.equal(gzRes.encoding, 'gzip');
    const decodedGz = JSON.parse(zlib.gunzipSync(gzRes.body).toString('utf8'));
    assert.equal(decodedGz.result.tools[0].name, 'ghost_my_plugins');

    // Upstream mid-stream drops on GET and POST tools/call must not crash the proxy process.
    mode = 'drop-get';
    await assert.rejects(() => new Promise((resolve, reject) => {
      const req = http.get(rewritten[0].url, (res) => {
        res.on('data', () => {});
        res.on('error', reject);
        res.on('aborted', () => reject(new Error('aborted')));
        res.on('end', () => resolve());
      });
      req.on('error', reject);
    }));

    mode = 'drop-call';
    await assert.rejects(() => new Promise((resolve, reject) => {
      const body = JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'ghost_call', arguments: {} } });
      const req = http.request(rewritten[0].url, { method: 'POST', headers: { 'content-type': 'application/json' } }, (res) => {
        res.on('data', () => {});
        res.on('error', reject);
        res.on('aborted', () => reject(new Error('aborted')));
        res.on('end', () => resolve());
      });
      req.on('error', reject);
      req.end(body);
    }));

    mode = 'normal';
    const recovered = await fetch(rewritten[0].url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/list', params: {} }),
    });
    assert.equal(recovered.status, 200);
    assert.deepEqual((await recovered.json()).result.tools.map((tool) => tool.name), ['ghost_call']);
  });

  test('worker.js and main.js handle mcpBudgetSettings and settings UI toggles and saves', async (t) => {
    const { worker, mainNodeCalls, openWindow } = await createSettingsUiHarness(t);

    const listed = (await worker.call({ jsonrpc: '2.0', id: 1, method: 'mcpBudgetSettings', params: { action: 'list' } })).result;
    assert.equal(listed.servers.length, 16);
    assert.equal(listed.isDefault, true);

    const invalid = (await worker.call({
      jsonrpc: '2.0', id: 2, method: 'mcpBudgetSettings', params: { action: 'save', disabledServers: ['bad'], hideRareCindyTools: true },
    })).result;
    assert.match(invalid.error, /Unknown built-in MCP server/);

    const { getEl, listEl } = openWindow('zh-CN');

    await waitFor(() => listEl.children.length === 16, 4_000, 'MCP budget UI renders 16 servers');
    assert.equal(getEl('mcp-budget-hide-rare-row').hidden, false);
    assert.equal(getEl('mcp-budget-save').disabled, true);
    assert.equal(getEl('mcp-budget-reset').disabled, true);
    assert.equal(getEl('mcp-budget-summary').dataset.tone, '');

    // Toggle cindy_orca on -> estimated KB jumps above 36 KB and triggers warning tone.
    const orcaLabel = listEl.children[8];
    const orcaCheckbox = orcaLabel.children[0];
    assert.equal(orcaCheckbox.checked, false);
    orcaCheckbox.checked = true;
    orcaCheckbox.listeners.change();
    assert.equal(getEl('mcp-budget-summary').dataset.tone, 'warning');
    assert.equal(getEl('mcp-budget-save').disabled, false);

    getEl('mcp-budget-form').listeners.submit({ preventDefault() {} });
    await waitFor(() => getEl('mcp-budget-status').textContent.includes('已保存'), 4_000, 'save confirmed');
    assert.equal(getEl('mcp-budget-reset').disabled, false);

    getEl('mcp-budget-reset').listeners.click();
    await waitFor(() => getEl('mcp-budget-status').textContent.includes('已恢复默认'), 4_000, 'reset confirmed');
    assert.equal(getEl('mcp-budget-reset').disabled, true);
    assert.equal(getEl('mcp-budget-summary').dataset.tone, '');
    assert.ok(mainNodeCalls.some((c) => c.method === 'mcpBudgetSettings' && c.params.action === 'save'));
    assert.ok(mainNodeCalls.some((c) => c.method === 'mcpBudgetSettings' && c.params.action === 'reset'));
  });

  test('settings UI recovers from corrupted mcp-budget.json and reconciles cross-window broadcasts', async (t) => {
    const { fixture, worker, openWindow } = await createSettingsUiHarness(t);
    const settingsDir = path.join(fixture.env.HOME, '.config', 'cindy-antigravity');
    fs.mkdirSync(settingsDir, { recursive: true });
    fs.writeFileSync(path.join(settingsDir, 'mcp-budget.json'), '{bad json');

    const winA = openWindow('zh-CN');
    await waitFor(() => !winA.getEl('mcp-budget-status').hidden, 4_000, 'corrupted file error shown');
    assert.equal(winA.getEl('mcp-budget-hide-rare-row').hidden, true);
    assert.equal(winA.getEl('mcp-budget-reset').disabled, false);
    assert.equal(winA.getEl('mcp-budget-save').disabled, true);
    assert.equal(winA.getEl('mcp-budget-retry').hidden, false);

    winA.getEl('mcp-budget-reset').listeners.click();
    await waitFor(() => winA.listEl.children.length === 16 && winA.getEl('mcp-budget-status').textContent.includes('已恢复默认'), 4_000, 'corrupted file reset');
    assert.equal(winA.getEl('mcp-budget-hide-rare-row').hidden, false);

    const winB = openWindow('zh-CN');
    const winC = openWindow('zh-CN');
    let releaseWake;
    const winD = openWindow('zh-CN', () => new Promise((resolve) => { releaseWake = () => resolve('on'); }));
    await waitFor(() => winB.listEl.children.length === 16 && winC.listEl.children.length === 16, 4_000, 'secondary windows loaded');
    await waitFor(() => typeof releaseWake === 'function', 4_000, 'winD pending on wake');

    // Make winC dirty (enable cindy_feishu_bot in draft only).
    const feishuCbC = winC.listEl.children[9].children[0];
    feishuCbC.checked = true;
    feishuCbC.listeners.change();
    assert.equal(winC.getEl('mcp-budget-save').disabled, false);

    // Save in winA (enable cindy_orca).
    const orcaCbA = winA.listEl.children[8].children[0];
    orcaCbA.checked = true;
    orcaCbA.listeners.change();
    winA.getEl('mcp-budget-form').listeners.submit({ preventDefault() {} });

    await waitFor(() => winA.getEl('mcp-budget-status').textContent.includes('已保存'), 4_000, 'winA saved');
    await waitFor(() => winB.getEl('mcp-budget-status').textContent.includes('已同步其他窗口的修改'), 4_000, 'winB synced');
    assert.equal(winB.listEl.children[8].children[0].checked, true);
    assert.equal(winB.getEl('mcp-budget-retry').hidden, true);
    assert.equal(winB.getEl('mcp-budget-summary').dataset.tone, 'warning');

    await waitFor(() => winC.getEl('mcp-budget-status').textContent.includes('已在其他窗口修改'), 4_000, 'winC marked stale');
    assert.equal(winC.listEl.children[8].children[0].checked, false);
    assert.equal(winC.listEl.children[9].children[0].checked, true);
    assert.equal(winC.getEl('mcp-budget-retry').hidden, false);

    // Pending window winD must ignore external broadcasts rather than clobbering in-flight load.
    assert.equal(winD.listEl.children.length, 0);
    assert.equal(winD.getEl('mcp-budget-summary').textContent, '正在读取…');
    releaseWake();
    await waitFor(() => winD.listEl.children.length === 16, 4_000, 'winD finished initial load');
    assert.equal(winD.listEl.children[8].children[0].checked, true);

    // Reloading stale winC fetches latest saved settings and clears draft/stale.
    winC.getEl('mcp-budget-retry').listeners.click();
    await waitFor(() => winC.listEl.children[8].children[0].checked === true, 4_000, 'winC reloaded');
    assert.equal(winC.listEl.children[9].children[0].checked, false);
    assert.equal(winC.getEl('mcp-budget-retry').hidden, true);

    // Clean up persisted file via worker before exit.
    await worker.call({ jsonrpc: '2.0', id: 999, method: 'mcpBudgetSettings', params: { action: 'reset' } });
  });
});

describe('Antigravity permission skip toggle', () => {
  test('agy-permissions persists independently, enforces booleans, and fails closed on corruption', async (t) => {
    const fixture = makeFixture(t);
    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    process.env.HOME = fixture.env.HOME;
    process.env.USERPROFILE = fixture.env.HOME;
    t.after(() => {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
    });

    const settingsDir = path.join(fixture.env.HOME, '.config', 'cindy-antigravity');
    fs.mkdirSync(settingsDir, { recursive: true });
    const projectSettingsFile = path.join(settingsDir, 'settings.json');
    const budgetFile = path.join(settingsDir, 'mcp-budget.json');
    fs.writeFileSync(projectSettingsFile, JSON.stringify({ configPath: '.antigravity/refine-os.local.json' }));
    fs.writeFileSync(budgetFile, JSON.stringify({ disabledServers: ['cindy_orca'], hideRareCindyTools: true }));

    const { readSkipPermissions, permissionSettings, SKIP_PERMISSIONS_ARG } = await import(`../agy-permissions.js?t=${Date.now()}`);
    assert.equal(SKIP_PERMISSIONS_ARG, '--dangerously-skip-permissions');
    assert.equal(readSkipPermissions(), false);
    assert.deepEqual(permissionSettings({ action: 'list' }), { skipPermissions: false });
    assert.deepEqual(permissionSettings({ action: 'reset' }), { skipPermissions: false, changed: false });

    assert.throws(() => permissionSettings({ action: 'save', skipPermissions: 'yes' }), /boolean/);
    assert.deepEqual(permissionSettings({ action: 'save', skipPermissions: false }), { skipPermissions: false, changed: false });
    assert.deepEqual(permissionSettings({ action: 'save', skipPermissions: true }), { skipPermissions: true, changed: true });
    assert.deepEqual(permissionSettings({ action: 'save', skipPermissions: true }), { skipPermissions: true, changed: false });
    assert.equal(readSkipPermissions(), true);

    assert.deepEqual(JSON.parse(fs.readFileSync(projectSettingsFile, 'utf8')), { configPath: '.antigravity/refine-os.local.json' });
    assert.deepEqual(JSON.parse(fs.readFileSync(budgetFile, 'utf8')), { disabledServers: ['cindy_orca'], hideRareCindyTools: true });

    fs.writeFileSync(path.join(settingsDir, 'permissions.json'), '{bad json');
    assert.equal(readSkipPermissions({ fallback: true }), false);
    assert.throws(() => readSkipPermissions());
    assert.throws(() => permissionSettings({ action: 'list' }));

    assert.deepEqual(permissionSettings({ action: 'reset' }), { skipPermissions: false, changed: true });
    assert.equal(fs.existsSync(path.join(settingsDir, 'permissions.json')), false);
  });

  test('agy-acp passes --dangerously-skip-permissions only for enabled local sessions and never in remote-workspace mode', async (t) => {
    const queryArgs = async (fixture) => {
      const bridge = startBridge(fixture.env);
      t.after(() => bridge.child.kill());
      bridge.child.stdin.write(INITIALIZE);
      await waitFor(() => bridge.stdout.text().includes('"id":0'), 8_000, 'init');
      bridge.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: fixture.dir, mcpServers: [] } }) + '\n');
      await waitFor(() => bridge.stdout.text().includes('"id":2'), 8_000, 'session/new');
      const reply = bridge.stdout.text().trim().split('\n').map(JSON.parse).find((m) => m.id === 2);
      bridge.child.stdin.end();
      const closed = await bridge.closed;
      return { args: reply.result.args, code: closed.code, stderr: bridge.stderr.text() };
    };

    // 1. Disabled by default.
    {
      const fixture = makeFixture(t, { extraEnv: { FAKE_AGY_ALLOW_SKIP_PERMISSIONS: '1', FAKE_AGY_ECHO_ARGS: '1' } });
      const res = await queryArgs(fixture);
      assert.equal(res.code, 0);
      assert.deepEqual(res.args, EXPECTED_ACP_ARGS);
    }

    // 2. Enabled locally -> appends --dangerously-skip-permissions.
    {
      const fixture = makeFixture(t, { extraEnv: { FAKE_AGY_ALLOW_SKIP_PERMISSIONS: '1', FAKE_AGY_ECHO_ARGS: '1' } });
      const dir = path.join(fixture.env.HOME, '.config', 'cindy-antigravity');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'permissions.json'), JSON.stringify({ skipPermissions: true }));
      const res = await queryArgs(fixture);
      assert.equal(res.code, 0);
      assert.deepEqual(res.args, [...EXPECTED_ACP_ARGS, '--dangerously-skip-permissions']);

      // 3. Even with skipPermissions=true on disk, remote-workspace mode NEVER passes the skip flag.
      const launchFile = path.join(os.tmpdir(), `agy-acp-remote-perm-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
      t.after(() => fs.rmSync(launchFile, { force: true }));
      const remoteFixture = makeFixture(t, { extraEnv: { FAKE_AGY_VERSION: '1.5.13', FAKE_AGY_LAUNCHFILE: launchFile } });
      fs.mkdirSync(path.join(remoteFixture.env.HOME, '.config', 'cindy-antigravity'), { recursive: true });
      fs.writeFileSync(path.join(remoteFixture.env.HOME, '.config', 'cindy-antigravity', 'permissions.json'), JSON.stringify({ skipPermissions: true }));
      const remoteBridge = startBridge(remoteFixture.env, ['--cindy-remote-workspace']);
      t.after(() => remoteBridge.child.kill());
      remoteBridge.child.stdin.write(INITIALIZE);
      await waitFor(() => remoteBridge.stdout.text().includes('"id":0'), 8_000, 'remote init');
      remoteBridge.child.stdin.write(JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'session/new',
        params: { cwd: remoteFixture.dir, mcpServers: [{ type: 'http', name: 'cindy_exec', url: 'http://127.0.0.1:9999/exec', headers: [] }] },
      }) + '\n');
      await waitFor(() => remoteBridge.stdout.text().includes('"id":3'), 8_000, 'remote session/new');
      const launch = JSON.parse(fs.readFileSync(launchFile, 'utf8'));
      assert.equal(launch.args.includes('--dangerously-skip-permissions'), false);
      remoteBridge.child.stdin.end();
      assert.equal((await remoteBridge.closed).code, 0);
    }

    // 4. Corrupted permissions.json -> fail-closed (no skip flag) + stderr diagnostic.
    {
      const fixture = makeFixture(t, { extraEnv: { FAKE_AGY_ALLOW_SKIP_PERMISSIONS: '1', FAKE_AGY_ECHO_ARGS: '1' } });
      const dir = path.join(fixture.env.HOME, '.config', 'cindy-antigravity');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'permissions.json'), JSON.stringify({ skipPermissions: 'yes' }));
      const res = await queryArgs(fixture);
      assert.equal(res.code, 0);
      assert.deepEqual(res.args, EXPECTED_ACP_ARGS);
      assert.match(res.stderr, /Ignoring invalid permission settings/);
    }
  });

  test('worker.js, main.js and permission-settings UI toggle, roll back on error, reset corrupted files, and sync across windows', async (t) => {
    const { fixture, worker, mainNodeCalls, openWindow } = await createSettingsUiHarness(t);
    const settingsDir = path.join(fixture.env.HOME, '.config', 'cindy-antigravity');
    fs.mkdirSync(settingsDir, { recursive: true });
    fs.writeFileSync(path.join(settingsDir, 'permissions.json'), '{bad json');

    const opts = { script: 'permission-settings.js', factory: 'createPermissionSettings' };
    const winA = openWindow('zh-CN', async () => 'on', opts);
    await waitFor(() => winA.getEl('permission-settings-status').dataset.tone === 'error', 4_000, 'corrupted permission error shown');
    assert.equal(winA.getEl('permission-settings-row').hidden, true);
    assert.equal(winA.getEl('permission-settings-reset').hidden, false);
    assert.equal(winA.getEl('permission-settings-retry').hidden, false);
    assert.equal(winA.getEl('permission-settings-actions').hidden, false);

    // One-click reset repairs corrupted permissions.json.
    winA.getEl('permission-settings-reset').listeners.click();
    await waitFor(() => winA.getEl('permission-settings-row').hidden === false && winA.getEl('permission-settings-status').textContent.includes('已恢复默认'), 4_000, 'permission reset confirmed');
    assert.equal(winA.getEl('permission-settings-skip').checked, false);
    assert.equal(winA.getEl('permission-settings-actions').hidden, true);

    const winB = openWindow('zh-CN', async () => 'on', opts);
    let releaseWake;
    const winC = openWindow('zh-CN', () => new Promise((resolve) => { releaseWake = () => resolve('on'); }), opts);
    await waitFor(() => winB.getEl('permission-settings-row').hidden === false, 4_000, 'winB permission loaded');
    await waitFor(() => typeof releaseWake === 'function', 4_000, 'winC pending on wake');

    // Toggle on in winA -> winB syncs, pending winC ignores broadcast until its own load resolves.
    const skipA = winA.getEl('permission-settings-skip');
    skipA.checked = true;
    skipA.listeners.change();
    await waitFor(() => winA.getEl('permission-settings-status').textContent.includes('已开启'), 4_000, 'winA enabled');
    await waitFor(() => winB.getEl('permission-settings-status').textContent.includes('已同步其他窗口的修改'), 4_000, 'winB synced');
    assert.equal(winB.getEl('permission-settings-skip').checked, true);
    assert.equal(winC.getEl('permission-settings-row').hidden, true);

    releaseWake();
    await waitFor(() => winC.getEl('permission-settings-row').hidden === false, 4_000, 'winC finished initial load');
    assert.equal(winC.getEl('permission-settings-skip').checked, true);

    // Save failure (background wake off) must roll checkbox back to last saved state.
    let wakeState = 'on';
    const winFail = openWindow('zh-CN', async () => wakeState, opts);
    await waitFor(() => winFail.getEl('permission-settings-row').hidden === false, 4_000, 'winFail loaded');
    assert.equal(winFail.getEl('permission-settings-skip').checked, true);
    wakeState = 'off';
    const skipFail = winFail.getEl('permission-settings-skip');
    skipFail.checked = false;
    skipFail.listeners.change();
    await waitFor(() => winFail.getEl('permission-settings-status').textContent.includes('插件后台没有响应'), 4_000, 'winFail error shown');
    assert.equal(winFail.getEl('permission-settings-skip').checked, true);
    assert.equal(winFail.getEl('permission-settings-reset').hidden, true);
    assert.equal(winFail.getEl('permission-settings-retry').hidden, true);
    assert.equal(winFail.getEl('permission-settings-row').hidden, false);

    assert.ok(mainNodeCalls.some((c) => c.method === 'permissionSettings' && c.params.action === 'save'));
    assert.ok(mainNodeCalls.some((c) => c.method === 'permissionSettings' && c.params.action === 'reset'));
  });
});

describe('SessionStart worktree bootstrap hook', { skip: isWin, timeout: 30_000 }, () => {
  const DEFAULT_CODEX_SESSION_START = '/Users/Shared/refine-os/skills/worktree-ready-setup/scripts/codex-session-start.sh';

  function writeShellScript(file, body) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `#!/bin/bash\nset -euo pipefail\n${body}\n`, { mode: 0o755 });
  }

  function rpcHelper(bridge) {
    const replies = () => bridge.stdout.text().split('\n').filter(Boolean).map(JSON.parse);
    const send = (message) => bridge.child.stdin.write(JSON.stringify(message) + '\n');
    const waitReply = async (id, what) => {
      await waitFor(() => replies().some((m) => m.id === id && m.method === undefined), 8_000, what);
      return replies().find((m) => m.id === id && m.method === undefined);
    };
    return { replies, send, waitReply };
  }

  test('agy-session-start extracts KEY=VALUE across noisy output, preserves trailing vars, deduplicates in-flight cwd, and kills process groups', async (t) => {
    const {
      DEFAULT_SCRIPT_PATH,
      formatSessionStartContext,
      injectPromptContext,
      createSessionStartRunner,
    } = await import(`../agy-session-start.js?t=${Date.now()}`);
    assert.equal(DEFAULT_SCRIPT_PATH, DEFAULT_CODEX_SESSION_START);
    assert.equal(formatSessionStartContext([]), null);
    assert.equal(formatSessionStartContext([['EMPTY', '']]), null);
    assert.equal(injectPromptContext({ method: 'session/prompt', params: {} }, 'ctx'), null);

    const fixture = makeFixture(t);
    const workdir = fs.realpathSync(fixture.dir);
    const countFile = path.join(workdir, 'count.txt');
    const script = path.join(workdir, 'hook.sh');
    writeShellScript(script, `
count=$(cat "${countFile}" 2>/dev/null || echo 0)
echo $((count + 1)) > "${countFile}"
sleep 0.15
"${process.execPath}" -e "process.stdout.write('X'.repeat(70000) + '\\nBIG_VAL=' + 'A'.repeat(5000) + '\\n')"
printf 'SIMULATOR_UDID=OLD\\n'
for i in $(seq 0 69); do
  printf 'NOISE_%s=noise_%s\\n' "$i" "$i"
done
printf '  INDENTED=should_ignore\\n'
printf 'added 123 packages in 2s\\n'
printf 'EMPTY_VAR=\\n'
printf 'SIMULATOR_UDID=UDID-123\\r\\n'
printf 'SIMULATOR_NAME=Test Phone \\n'
printf 'SIMULATOR_DESTINATION=platform=iOS Simulator,id=UDID-123\\n'
printf 'WORKTREE_SERVER_PORT=17234\\n'
`);

    const errors = [];
    const runner = createSessionStartRunner({
      scriptPath: script,
      timeoutMs: 5_000,
      env: fixture.env,
      log: (msg) => errors.push(msg),
    });
    assert.equal(runner.enabled, true);
    assert.equal(runner.start('relative/path'), null);
    assert.equal(runner.start(path.join(workdir, 'missing')), null);

    // Concurrent calls for the same worktree share a single in-flight job; re-run executes again.
    const job1 = runner.start(workdir);
    const job2 = runner.start(workdir);
    assert.equal(job1, job2);
    const res1 = await job1.promise;
    assert.equal(res1.ok, true);
    assert.equal(res1.env.length, 64);
    const keys = res1.env.map(([k]) => k);
    const envObj = Object.fromEntries(res1.env);
    assert.equal(envObj.INDENTED, undefined);
    assert.equal(envObj.BIG_VAL, undefined);
    assert.equal(envObj.NOISE_0, undefined);
    assert.equal(envObj.SIMULATOR_UDID, 'UDID-123');
    assert.ok(keys.indexOf('SIMULATOR_UDID') > keys.indexOf('NOISE_69'));
    assert.equal(envObj.SIMULATOR_NAME, 'Test Phone ');
    assert.equal(envObj.SIMULATOR_DESTINATION, 'platform=iOS Simulator,id=UDID-123');
    assert.equal(envObj.WORKTREE_SERVER_PORT, '17234');
    assert.match(res1.contextText, /not pre-exported in the shell/);
    assert.equal(fs.readFileSync(countFile, 'utf8').trim(), '1');

    const job3 = runner.start(workdir);
    assert.notEqual(job3, job1);
    assert.equal((await job3.promise).ok, true);
    assert.equal(fs.readFileSync(countFile, 'utf8').trim(), '2');

    // Relative scriptPath resolves once at runner creation and executes cleanly from another cwd.
    const relScript = path.join(workdir, 'rel-hook.sh');
    writeShellScript(relScript, 'printf "REL_OK=yes\\n"');
    const otherDir = path.join(workdir, 'other-repo');
    fs.mkdirSync(otherDir, { recursive: true });
    const relRunner = createSessionStartRunner({
      scriptPath: path.relative(process.cwd(), relScript),
      timeoutMs: 5_000,
      env: fixture.env,
    });
    const relRes = await relRunner.start(otherDir).promise;
    assert.equal(relRes.ok, true);
    assert.deepEqual(relRes.env, [['REL_OK', 'yes']]);

    // close() aborts silently without failure logs and escalates to SIGKILL for grandchildren after parent exits.
    const grandPidFile = path.join(workdir, 'grandchild.pid');
    t.after(() => {
      const p = readPid(grandPidFile);
      if (p) {
        try { process.kill(p, 'SIGKILL'); } catch {}
      }
    });
    const sleeper = path.join(workdir, 'sleep-ignore-term.sh');
    writeShellScript(sleeper, `
"${process.execPath}" -e "process.on('SIGTERM', () => {}); require('node:fs').writeFileSync('${grandPidFile}', String(process.pid)); setTimeout(() => process.exit(0), 20_000);" </dev/null >/dev/null 2>&1 &
trap 'exit 0' TERM
sleep 30 &
wait
`);
    const closeLogs = [];
    const sleepRunner = createSessionStartRunner({
      scriptPath: sleeper,
      timeoutMs: 10_000,
      stopGraceMs: 120,
      env: fixture.env,
      log: (msg) => closeLogs.push(msg),
    });
    const sleepJob = sleepRunner.start(workdir);
    await waitFor(() => Boolean(readPid(grandPidFile)), 4_000, 'grandchild pid written');
    const grandchildPid = readPid(grandPidFile);
    assert.ok(isAlive(grandchildPid));
    sleepRunner.close();
    const sleepRes = await sleepJob.promise;
    assert.deepEqual(sleepRes, { ok: false, env: [], contextText: null });
    assert.deepEqual(closeLogs, []);
    await waitFor(() => !isAlive(grandchildPid), 4_000, 'SIGTERM-ignoring grandchild killed by SIGKILL escalation');
    assert.equal(sleepRunner.start(workdir), null);

    // killAllNow() immediately SIGKILLs SIGTERM-ignoring grandchildren and locks out further starts.
    const killNowPidFile = path.join(workdir, 'killnow-grand.pid');
    t.after(() => {
      const p = readPid(killNowPidFile);
      if (p) {
        try { process.kill(p, 'SIGKILL'); } catch {}
      }
    });
    const killNowScript = path.join(workdir, 'killnow-ignore-term.sh');
    writeShellScript(killNowScript, `
"${process.execPath}" -e "process.on('SIGTERM', () => {}); require('node:fs').writeFileSync('${killNowPidFile}', String(process.pid)); setTimeout(() => process.exit(0), 20_000);" </dev/null >/dev/null 2>&1 &
sleep 30 &
wait
`);
    const killRunner = createSessionStartRunner({
      scriptPath: killNowScript,
      timeoutMs: 10_000,
      stopGraceMs: 10_000,
      env: fixture.env,
      log: () => {},
    });
    const killJob = killRunner.start(workdir);
    await waitFor(() => Boolean(readPid(killNowPidFile)), 4_000, 'killAllNow grandchild pid written');
    const killNowPid = readPid(killNowPidFile);
    assert.ok(isAlive(killNowPid));
    killRunner.killAllNow();
    assert.equal(killRunner.start(workdir), null);
    assert.deepEqual(await killJob.promise, { ok: false, env: [], contextText: null });
    await waitFor(() => !isAlive(killNowPid), 2_000, 'killAllNow kills SIGTERM-ignoring grandchild without waiting for stopGraceMs');

    // Timeout also escalates to SIGKILL for SIGTERM-ignoring grandchildren after parent bash exits.
    const timeoutPidFile = path.join(workdir, 'timeout-grand.pid');
    t.after(() => {
      const p = readPid(timeoutPidFile);
      if (p) {
        try { process.kill(p, 'SIGKILL'); } catch {}
      }
    });
    const timeoutSleeper = path.join(workdir, 'timeout-ignore-term.sh');
    writeShellScript(timeoutSleeper, `
"${process.execPath}" -e "process.on('SIGTERM', () => {}); require('node:fs').writeFileSync('${timeoutPidFile}', String(process.pid)); setTimeout(() => process.exit(0), 20_000);" </dev/null >/dev/null 2>&1 &
trap 'exit 0' TERM
sleep 30 &
wait
`);
    const timeoutRunner = createSessionStartRunner({
      scriptPath: timeoutSleeper,
      timeoutMs: 1_800,
      stopGraceMs: 120,
      env: fixture.env,
      log: () => {},
    });
    const timeoutJob = timeoutRunner.start(workdir);
    await waitFor(() => Boolean(readPid(timeoutPidFile)), 4_000, 'timeout grandchild pid written');
    const timeoutGrandPid = readPid(timeoutPidFile);
    assert.ok(isAlive(timeoutGrandPid));
    assert.equal((await timeoutJob.promise).ok, false);
    await waitFor(() => !isAlive(timeoutGrandPid), 4_000, 'timeout grandchild killed by SIGKILL escalation');

    // Missing script fails open with null; failing script fails open with error log.
    const missingRunner = createSessionStartRunner({ scriptPath: path.join(workdir, 'absent.sh'), env: fixture.env });
    assert.equal(missingRunner.start(workdir), null);
    const failScript = path.join(workdir, 'fail.sh');
    writeShellScript(failScript, 'echo "boom detail" >&2\nexit 1');
    const failRunner = createSessionStartRunner({ scriptPath: failScript, env: fixture.env, log: (msg) => errors.push(msg) });
    const failRes = await failRunner.start(workdir).promise;
    assert.equal(failRes.ok, false);
    assert.equal(failRes.contextText, null);
    assert.match(errors.at(-1), /exit code 1: boom detail/);
  });

  test('session/new runs non-blocking without blocking other sessions, awaits before first prompt, injects env once, and handles load/resume', async (t) => {
    const fixture = makeFixture(t, {
      extraEnv: {
        FAKE_AGY_ECHO_PROMPT: '1',
        FAKE_AGY_ALLOW_RESUME: '1',
        FAKE_AGY_SESSION_BY_CWD: '1',
      },
    });
    const rootDir = fs.realpathSync(fixture.dir);
    const dirA = path.join(rootDir, 'wt-a');
    const dirB = path.join(rootDir, 'wt-b');
    fs.mkdirSync(dirA);
    fs.mkdirSync(dirB);
    const startedFile = path.join(rootDir, 'started.flag');
    const releaseFile = path.join(rootDir, 'release.flag');
    const markerFile = path.join(rootDir, 'bootstrapped.flag');
    const countFile = path.join(rootDir, 'boot.count');
    const script = path.join(rootDir, 'session-start.sh');
    writeShellScript(script, `
if [ "$PWD" != "${dirA}" ]; then
  exit 0
fi
count=$(cat "${countFile}" 2>/dev/null || echo 0)
echo $((count + 1)) > "${countFile}"
touch "${startedFile}"
while [ ! -f "${releaseFile}" ]; do
  sleep 0.02
done
touch "${markerFile}"
printf 'pnpm noise line\\n'
printf 'SIMULATOR_UDID=SIM-001\\n'
printf 'SIMULATOR_NAME=MyProj wt-demo\\n'
printf 'SIMULATOR_DESTINATION=platform=iOS Simulator,id=SIM-001\\n'
printf 'WORKTREE_SERVER_PORT=17321\\n'
`);
    fixture.env.AGY_ACP_SESSION_START_SCRIPT = script;
    fixture.env.FAKE_AGY_CHECK_FILE = markerFile;

    const bridge = startBridge(fixture.env);
    t.after(() => bridge.child.kill());
    const { replies, send, waitReply } = rpcHelper(bridge);

    send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
    await waitReply(0, 'initialize');

    // session/new for A answers immediately without waiting on gated bootstrap.
    send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: dirA, mcpServers: [] } });
    const openA = await waitReply(1, 'session/new A');
    assert.equal(openA.result.sessionId, 'sess-wt-a');
    await waitFor(() => fs.existsSync(startedFile), 4_000, 'bootstrap A started');
    assert.equal(fs.existsSync(markerFile), false, 'session/new must return before bootstrap finishes');

    // Send prompt for A (now waiting on gate), then open & prompt B: B must complete without head-of-line blocking.
    send({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 'sess-wt-a', prompt: [{ type: 'text', text: 'run build' }] } });
    send({ jsonrpc: '2.0', id: 10, method: 'session/new', params: { cwd: dirB, mcpServers: [] } });
    const openB = await waitReply(10, 'session/new B while A waits');
    assert.equal(openB.result.sessionId, 'sess-wt-b');
    send({ jsonrpc: '2.0', id: 11, method: 'session/prompt', params: { sessionId: 'sess-wt-b', prompt: [{ type: 'text', text: 'fast session' }] } });
    const pB = await waitReply(11, 'prompt B completes while A awaits bootstrap');
    assert.deepEqual(pB.result.prompt, [{ type: 'text', text: 'fast session' }]);
    assert.equal(replies().some((m) => m.id === 2), false, 'prompt A is still waiting behind gate');
    assert.equal(fs.existsSync(markerFile), false);

    // Release gate: prompt A finishes with injected env.
    fs.writeFileSync(releaseFile, 'go');
    const p1 = await waitReply(2, 'first prompt A');
    assert.equal(p1.result.markerExists, true);
    assert.equal(p1.result.prompt.length, 2);
    assert.equal(p1.result.prompt[0].type, 'text');
    assert.match(p1.result.prompt[0].text, /\[SessionStart: worktree-bootstrap\]/);
    assert.match(p1.result.prompt[0].text, /SIMULATOR_UDID=SIM-001/);
    assert.match(p1.result.prompt[0].text, /SIMULATOR_NAME=MyProj wt-demo/);
    assert.match(p1.result.prompt[0].text, /SIMULATOR_DESTINATION=platform=iOS Simulator,id=SIM-001/);
    assert.match(p1.result.prompt[0].text, /WORKTREE_SERVER_PORT=17321/);
    assert.match(p1.result.prompt[0].text, /not pre-exported in the shell/);
    assert.deepEqual(p1.result.prompt[1], { type: 'text', text: 'run build' });

    // Second prompt in session A receives original prompt unchanged.
    send({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 'sess-wt-a', prompt: [{ type: 'text', text: 'second' }] } });
    const p2 = await waitReply(3, 'second prompt');
    assert.deepEqual(p2.result.prompt, [{ type: 'text', text: 'second' }]);
    assert.equal(fs.readFileSync(countFile, 'utf8').trim(), '1');

    // session/load triggers bootstrap and injects once on its first prompt.
    send({ jsonrpc: '2.0', id: 4, method: 'session/load', params: { sessionId: 'sess-load', cwd: dirA, mcpServers: [] } });
    await waitReply(4, 'session/load');
    send({ jsonrpc: '2.0', id: 5, method: 'session/prompt', params: { sessionId: 'sess-load', prompt: [{ type: 'text', text: 'after load' }] } });
    const pLoad = await waitReply(5, 'load prompt');
    assert.equal(pLoad.result.prompt.length, 2);
    assert.match(pLoad.result.prompt[0].text, /SIMULATOR_DESTINATION=platform=iOS Simulator,id=SIM-001/);

    // session/resume triggers bootstrap and injects once on its first prompt.
    send({ jsonrpc: '2.0', id: 6, method: 'session/resume', params: { sessionId: 'sess-resume', cwd: dirA, mcpServers: [] } });
    await waitReply(6, 'session/resume');
    send({ jsonrpc: '2.0', id: 7, method: 'session/prompt', params: { sessionId: 'sess-resume', prompt: [{ type: 'text', text: 'after resume' }] } });
    const pResume = await waitReply(7, 'resume prompt');
    assert.equal(pResume.result.prompt.length, 2);
    assert.match(pResume.result.prompt[0].text, /WORKTREE_SERVER_PORT=17321/);

    bridge.child.stdin.end();
    assert.equal((await bridge.closed).code, 0);
  });

  test('session/cancel rejects queued steering, unblocks awaited prompt immediately, and keeps bootstrap for next prompt', async (t) => {
    const fixture = makeFixture(t, {
      extraEnv: {
        FAKE_AGY_ECHO_PROMPT: '1',
        FAKE_AGY_SESSION_ID: 'sess-cancel',
      },
    });
    const workdir = fs.realpathSync(fixture.dir);
    const startedFile = path.join(workdir, 'started.flag');
    const releaseFile = path.join(workdir, 'release.flag');
    const markerFile = path.join(workdir, 'done.flag');
    const script = path.join(workdir, 'slow-start.sh');
    writeShellScript(script, `
touch "${startedFile}"
while [ ! -f "${releaseFile}" ]; do
  sleep 0.02
done
touch "${markerFile}"
printf 'SIMULATOR_DESTINATION=platform=iOS Simulator,id=CANCEL-OK\\n'
`);
    fixture.env.AGY_ACP_SESSION_START_SCRIPT = script;
    fixture.env.FAKE_AGY_CHECK_FILE = markerFile;

    const bridge = startBridge(fixture.env);
    t.after(() => bridge.child.kill());
    const { send, waitReply } = rpcHelper(bridge);

    send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
    await waitReply(0, 'initialize');
    send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: workdir, mcpServers: [] } });
    await waitReply(1, 'session/new');
    await waitFor(() => fs.existsSync(startedFile), 4_000, 'bootstrap started');

    send({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 'sess-cancel', prompt: [{ type: 'text', text: 'first cancelled' }] } });
    send({ jsonrpc: '2.0', id: 4, method: '_session/steering', params: { sessionId: 'sess-cancel', prompt: [{ type: 'text', text: 'steer before start' }] } });
    send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'sess-cancel' } });

    const cancelled = await waitReply(3, 'cancelled prompt reply');
    assert.deepEqual(cancelled.result, { stopReason: 'cancelled' });
    const steerReply = await waitReply(4, 'rejected steering reply');
    assert.deepEqual(steerReply.result, { outcome: 'promptRequired', reason: 'noRunningTurn' });
    assert.equal(fs.existsSync(markerFile), false, 'cancel must unblock before gate releases');

    // Follow-up prompt waits for the still-running bootstrap and receives injected env.
    send({ jsonrpc: '2.0', id: 5, method: 'session/prompt', params: { sessionId: 'sess-cancel', prompt: [{ type: 'text', text: 'next turn' }] } });
    fs.writeFileSync(releaseFile, 'go');
    const nextReply = await waitReply(5, 'next prompt after cancel');
    assert.equal(nextReply.result.markerExists, true);
    assert.equal(nextReply.result.prompt.length, 2);
    assert.match(nextReply.result.prompt[0].text, /SIMULATOR_DESTINATION=platform=iOS Simulator,id=CANCEL-OK/);
    assert.deepEqual(nextReply.result.prompt[1], { type: 'text', text: 'next turn' });

    bridge.child.stdin.end();
    assert.equal((await bridge.closed).code, 0);
  });

  test('fails open on script error/timeout, handles close/null-load/eof-flush/generation-guards, and skips rejected or remote sessions', async (t) => {
    // 1. Failing script fails open.
    {
      const fixture = makeFixture(t, { extraEnv: { FAKE_AGY_ECHO_PROMPT: '1', FAKE_AGY_SESSION_ID: 's-fail' } });
      const workdir = fs.realpathSync(fixture.dir);
      const script = path.join(workdir, 'fail.sh');
      writeShellScript(script, 'echo "pnpm missing" >&2\nexit 1');
      fixture.env.AGY_ACP_SESSION_START_SCRIPT = script;
      const bridge = startBridge(fixture.env);
      t.after(() => bridge.child.kill());
      const { send, waitReply } = rpcHelper(bridge);
      send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
      await waitReply(0, 'init');
      send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: workdir, mcpServers: [] } });
      await waitReply(1, 'session/new');
      send({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 's-fail', prompt: [{ type: 'text', text: 'hi' }] } });
      const res = await waitReply(2, 'prompt');
      assert.deepEqual(res.result.prompt, [{ type: 'text', text: 'hi' }]);
      bridge.child.stdin.end();
      assert.equal((await bridge.closed).code, 0);
      assert.match(bridge.stderr.text(), /worktree bootstrap failed.*pnpm missing/);
    }

    // 2. Timeout kills bootstrap subprocess and fails open.
    {
      const fixture = makeFixture(t, { extraEnv: { FAKE_AGY_ECHO_PROMPT: '1', FAKE_AGY_SESSION_ID: 's-timeout' } });
      const workdir = fs.realpathSync(fixture.dir);
      const pidFile = path.join(workdir, 'hang.pid');
      const script = path.join(workdir, 'hang.sh');
      writeShellScript(script, `sleep 30 &\necho $! > "${pidFile}"\nwait`);
      fixture.env.AGY_ACP_SESSION_START_SCRIPT = script;
      fixture.env.AGY_ACP_SESSION_START_TIMEOUT_MS = '800';
      const bridge = startBridge(fixture.env);
      t.after(() => bridge.child.kill());
      const { send, waitReply } = rpcHelper(bridge);
      send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
      await waitReply(0, 'init');
      send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: workdir, mcpServers: [] } });
      await waitReply(1, 'session/new');
      await waitFor(() => Boolean(readPid(pidFile)), 4_000, 'hang pid written');
      const pid = readPid(pidFile);
      assert.ok(pid && isAlive(pid));
      send({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 's-timeout', prompt: [{ type: 'text', text: 'hi' }] } });
      const res = await waitReply(2, 'prompt after timeout');
      assert.deepEqual(res.result.prompt, [{ type: 'text', text: 'hi' }]);
      await waitFor(() => !isAlive(pid), 4_000, 'timed out bootstrap process killed');
      bridge.child.stdin.end();
      assert.equal((await bridge.closed).code, 0);
      assert.match(bridge.stderr.text(), /worktree bootstrap failed.*timed out/);
    }

    // 3. Rejected session/new never runs bootstrap.
    {
      const fixture = makeFixture(t);
      const project = fs.realpathSync(fixture.dir);
      const settings = path.join(fixture.env.HOME, '.config', 'cindy-antigravity');
      fs.mkdirSync(settings, { recursive: true });
      fs.writeFileSync(path.join(settings, 'settings.json'), JSON.stringify({ configPath: '.antigravity/refine-os.local.json' }));
      const configFile = path.join(project, '.antigravity', 'refine-os.local.json');
      fs.mkdirSync(path.dirname(configFile), { recursive: true });
      fs.writeFileSync(configFile, '{ broken');
      const marker = path.join(project, 'should-not-exist');
      const script = path.join(project, 'mark.sh');
      writeShellScript(script, `touch "${marker}"`);
      fixture.env.AGY_ACP_SESSION_START_SCRIPT = script;
      const bridge = startBridge(fixture.env);
      t.after(() => bridge.child.kill());
      const { send, waitReply } = rpcHelper(bridge);
      send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
      await waitReply(0, 'init');
      send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: project } });
      const res = await waitReply(2, 'rejected session');
      assert.equal(res.error.code, -32602);
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(fs.existsSync(marker), false);
      bridge.child.stdin.end();
      assert.equal((await bridge.closed).code, 0);
    }

    // 4. Remote-workspace mode never runs bootstrap even when cwd is a real local directory.
    {
      const launchFile = path.join(os.tmpdir(), `agy-acp-remote-ss-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
      t.after(() => fs.rmSync(launchFile, { force: true }));
      const fixture = makeFixture(t, { extraEnv: { FAKE_AGY_VERSION: '1.5.13', FAKE_AGY_LAUNCHFILE: launchFile } });
      const existingDir = fs.realpathSync(fixture.dir);
      const marker = path.join(existingDir, 'remote-should-not-exist');
      const script = path.join(existingDir, 'remote-mark.sh');
      writeShellScript(script, `touch "${marker}"`);
      fixture.env.AGY_ACP_SESSION_START_SCRIPT = script;
      const bridge = startBridge(fixture.env, ['--cindy-remote-workspace']);
      t.after(() => bridge.child.kill());
      const { send, waitReply } = rpcHelper(bridge);
      send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
      await waitReply(0, 'remote init');
      send({
        jsonrpc: '2.0',
        id: 1,
        method: 'session/new',
        params: { cwd: existingDir, mcpServers: [{ type: 'http', name: 'cindy_exec', url: 'http://127.0.0.1:4711/mcp/cindy_exec', headers: [] }] },
      });
      await waitReply(1, 'remote session/new');
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(fs.existsSync(marker), false);
      bridge.child.stdin.end();
      assert.equal((await bridge.closed).code, 0);
    }

    // 5. Closing bridge stdin kills in-flight SIGTERM-ignoring bootstrap grandchild before bridge exit.
    {
      const fixture = makeFixture(t);
      const workdir = fs.realpathSync(fixture.dir);
      const pidFile = path.join(workdir, 'close.pid');
      t.after(() => {
        const p = readPid(pidFile);
        if (p) {
          try { process.kill(p, 'SIGKILL'); } catch {}
        }
      });
      const script = path.join(workdir, 'long-run.sh');
      writeShellScript(script, `
"${process.execPath}" -e "process.on('SIGTERM', () => {}); require('node:fs').writeFileSync('${pidFile}', String(process.pid)); setTimeout(() => process.exit(0), 20_000);" </dev/null >/dev/null 2>&1 &
trap 'exit 0' TERM
sleep 30 &
wait
`);
      fixture.env.AGY_ACP_SESSION_START_SCRIPT = script;
      const bridge = startBridge(fixture.env);
      t.after(() => bridge.child.kill());
      const { send, waitReply } = rpcHelper(bridge);
      send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
      await waitReply(0, 'init');
      send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: workdir, mcpServers: [] } });
      await waitReply(1, 'session/new');
      await waitFor(() => Boolean(readPid(pidFile)), 4_000, 'bootstrap pid written');
      const pid = readPid(pidFile);
      assert.ok(isAlive(pid));
      bridge.child.stdin.end();
      assert.equal((await bridge.closed).code, 0);
      await waitFor(() => !isAlive(pid), 4_000, 'SIGTERM-ignoring bootstrap grandchild killed before bridge exit');
    }
  });

  test('handles session/close, null-load, split UTF-8/eof flush, generation guards, and oversize frame check', async (t) => {
    // 6. session/close while prompt awaits bootstrap replies to all queued IDs and never forwards prompt.
    {
      const promptLog = path.join(os.tmpdir(), `agy-acp-close-prompts-${process.pid}-${Math.random().toString(36).slice(2)}.log`);
      t.after(() => fs.rmSync(promptLog, { force: true }));
      const fixture = makeFixture(t, {
        extraEnv: {
          FAKE_AGY_ECHO_PROMPT: '1',
          FAKE_AGY_ECHO_CLOSE: '1',
          FAKE_AGY_SESSION_ID: 's-close',
          FAKE_AGY_PROMPT_LOG: promptLog,
        },
      });
      const workdir = fs.realpathSync(fixture.dir);
      const startedFile = path.join(workdir, 'started.flag');
      const releaseFile = path.join(workdir, 'release.flag');
      const markerFile = path.join(workdir, 'done.flag');
      const script = path.join(workdir, 'gated-close.sh');
      writeShellScript(script, `
touch "${startedFile}"
while [ ! -f "${releaseFile}" ]; do
  sleep 0.02
done
touch "${markerFile}"
printf 'SIMULATOR_DESTINATION=platform=iOS Simulator,id=CLOSE-UNUSED\\n'
`);
      fixture.env.AGY_ACP_SESSION_START_SCRIPT = script;
      const bridge = startBridge(fixture.env);
      t.after(() => bridge.child.kill());
      const { send, waitReply } = rpcHelper(bridge);
      send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
      await waitReply(0, 'init');
      send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: workdir, mcpServers: [] } });
      await waitReply(1, 'session/new');
      await waitFor(() => fs.existsSync(startedFile), 4_000, 'bootstrap started');

      send({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 's-close', prompt: [{ type: 'text', text: 'never send' }] } });
      send({ jsonrpc: '2.0', id: 4, method: 'session/set_mode', params: { sessionId: 's-close', modeId: 'auto' } });
      send({ jsonrpc: '2.0', id: 5, method: '_session/steering', params: { sessionId: 's-close', prompt: [{ type: 'text', text: 'steer' }] } });
      send({ jsonrpc: '2.0', id: 3, method: 'session/close', params: { sessionId: 's-close' } });
      const cancelled = await waitReply(2, 'cancelled prompt on close');
      const modeErr = await waitReply(4, 'queued request error on close');
      const steerErr = await waitReply(5, 'queued steering rejected on close');
      const closedReply = await waitReply(3, 'session/close forwarded immediately');
      assert.deepEqual(cancelled.result, { stopReason: 'cancelled' });
      assert.equal(modeErr.error.code, -32000);
      assert.match(modeErr.error.message, /Session closed/);
      assert.deepEqual(steerErr.result, { outcome: 'promptRequired', reason: 'noRunningTurn' });
      assert.deepEqual(closedReply.result, { closed: 's-close' });
      assert.equal(fs.existsSync(markerFile), false);

      fs.writeFileSync(releaseFile, 'go');
      await waitFor(() => fs.existsSync(markerFile), 4_000, 'bootstrap released');
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.equal(fs.existsSync(promptLog), false, 'agy must never receive prompt after session/close');

      bridge.child.stdin.end();
      assert.equal((await bridge.closed).code, 0);
    }

    // 7. session/load returning result: null works both sequentially and pipelined, injecting once.
    {
      const fixture = makeFixture(t, {
        extraEnv: {
          FAKE_AGY_ECHO_PROMPT: '1',
          FAKE_AGY_NULL_LOAD_RESULT: '1',
        },
      });
      const workdir = fs.realpathSync(fixture.dir);
      const script = path.join(workdir, 'null-load.sh');
      writeShellScript(script, 'printf "NULL_LOAD_OK=1\\n"');
      fixture.env.AGY_ACP_SESSION_START_SCRIPT = script;
      const bridge = startBridge(fixture.env);
      t.after(() => bridge.child.kill());
      const { send, waitReply } = rpcHelper(bridge);
      send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
      await waitReply(0, 'init');

      // 7a. Non-pipelined: wait for null result before sending prompt.
      send({ jsonrpc: '2.0', id: 1, method: 'session/load', params: { sessionId: 's-null-seq', cwd: workdir, mcpServers: [] } });
      const seqLoad = await waitReply(1, 'sequential null load reply');
      assert.equal(seqLoad.result, null);
      send({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 's-null-seq', prompt: [{ type: 'text', text: 'first seq' }] } });
      send({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 's-null-seq', prompt: [{ type: 'text', text: 'second seq' }] } });
      const pSeq1 = await waitReply(2, 'first seq prompt after null load');
      const pSeq2 = await waitReply(3, 'second seq prompt after null load');
      assert.equal(pSeq1.result.prompt.length, 2);
      assert.match(pSeq1.result.prompt[0].text, /NULL_LOAD_OK=1/);
      assert.deepEqual(pSeq2.result.prompt, [{ type: 'text', text: 'second seq' }]);

      // 7b. Pipelined: prompts sent before load reply arrives.
      send({ jsonrpc: '2.0', id: 4, method: 'session/load', params: { sessionId: 's-null-pipe', cwd: workdir, mcpServers: [] } });
      send({ jsonrpc: '2.0', id: 5, method: 'session/prompt', params: { sessionId: 's-null-pipe', prompt: [{ type: 'text', text: 'first pipe' }] } });
      send({ jsonrpc: '2.0', id: 6, method: 'session/prompt', params: { sessionId: 's-null-pipe', prompt: [{ type: 'text', text: 'second pipe' }] } });
      const pipeLoad = await waitReply(4, 'pipelined null load reply');
      assert.equal(pipeLoad.result, null);
      const pPipe1 = await waitReply(5, 'first pipe prompt after null load');
      const pPipe2 = await waitReply(6, 'second pipe prompt after null load');
      assert.equal(pPipe1.result.prompt.length, 2);
      assert.match(pPipe1.result.prompt[0].text, /NULL_LOAD_OK=1/);
      assert.deepEqual(pPipe2.result.prompt, [{ type: 'text', text: 'second pipe' }]);
      bridge.child.stdin.end();
      assert.equal((await bridge.closed).code, 0);
    }

    // 8. stdin incremental framing handles split multi-byte UTF-8 chunks and flushes trailing EOF bytes.
    {
      const eofFile = path.join(os.tmpdir(), `agy-acp-eof-raw-${process.pid}-${Math.random().toString(36).slice(2)}.txt`);
      t.after(() => fs.rmSync(eofFile, { force: true }));
      const fixture = makeFixture(t, { extraEnv: { FAKE_AGY_EOF_FILE: eofFile } });
      const bridge = startBridge(fixture.env);
      t.after(() => bridge.child.kill());
      const { send, waitReply } = rpcHelper(bridge);
      send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
      await waitReply(0, 'init');

      const splitLine = Buffer.from(
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'fixture/echo', params: { text: '中文✓' } }) + '\n',
        'utf8',
      );
      const cut = splitLine.indexOf(Buffer.from('✓', 'utf8')) + 1;
      bridge.child.stdin.write(splitLine.subarray(0, cut));
      await new Promise((resolve) => setTimeout(resolve, 40));
      bridge.child.stdin.write(splitLine.subarray(cut));
      const echoReply = await waitReply(1, 'split UTF-8 echo reply');
      assert.equal(echoReply.result, '中文✓');

      bridge.child.stdin.write('{"trailingWithoutNewline":true}');
      bridge.child.stdin.end();
      assert.equal((await bridge.closed).code, 0);
      assert.equal(fs.readFileSync(eofFile, 'utf8'), '{"trailingWithoutNewline":true}');
    }

    // 9. Generation monotonicity: resume error cleanup, no-script re-open invalidation, out-of-order open, and resultSid redirect.
    {
      const fixture = makeFixture(t, { extraEnv: { FAKE_AGY_ECHO_PROMPT: '1' } });
      const rootDir = fs.realpathSync(fixture.dir);
      const dirOld = path.join(rootDir, 'dir-old');
      const dirNew = path.join(rootDir, 'dir-new');
      const missingDir = path.join(rootDir, 'dir-missing');
      fs.mkdirSync(dirOld);
      fs.mkdirSync(dirNew);
      const script = path.join(rootDir, 'multi-dir.sh');
      writeShellScript(script, `
if [ "$PWD" = "${dirOld}" ]; then
  printf 'WHICH_OPEN=old\\n'
elif [ "$PWD" = "${dirNew}" ]; then
  printf 'WHICH_OPEN=new\\n'
fi
`);
      fixture.env.AGY_ACP_SESSION_START_SCRIPT = script;
      const bridge = startBridge(fixture.env);
      t.after(() => bridge.child.kill());
      const { send, waitReply } = rpcHelper(bridge);
      send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
      await waitReply(0, 'init');

      // 9a. session/resume error cleans up sessionJobs so following prompt is not injected.
      send({ jsonrpc: '2.0', id: 1, method: 'session/resume', params: { sessionId: 's-err', cwd: dirOld, mcpServers: [] } });
      const errRes = await waitReply(1, 'resume error');
      assert.equal(errRes.error.code, -32602);
      send({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 's-err', prompt: [{ type: 'text', text: 'after err' }] } });
      assert.deepEqual((await waitReply(2, 'prompt after resume err')).result.prompt, [{ type: 'text', text: 'after err' }]);

      // 9b. Overlapping loads where older response arrives late must not overwrite newer or resurrect consumed open.
      send({ jsonrpc: '2.0', id: 3, method: 'session/load', params: { sessionId: 's-race', cwd: dirOld, mcpServers: [], testDelayMs: 250 } });
      send({ jsonrpc: '2.0', id: 4, method: 'session/load', params: { sessionId: 's-race', cwd: dirNew, mcpServers: [], testDelayMs: 0 } });
      await waitReply(4, 'newer load replies first');
      send({ jsonrpc: '2.0', id: 5, method: 'session/prompt', params: { sessionId: 's-race', prompt: [{ type: 'text', text: 'use new' }] } });
      const newerPrompt = await waitReply(5, 'prompt uses newer open');
      assert.equal(newerPrompt.result.prompt.length, 2);
      assert.match(newerPrompt.result.prompt[0].text, /WHICH_OPEN=new/);
      await waitReply(3, 'stale delayed open finally arrives');
      send({ jsonrpc: '2.0', id: 6, method: 'session/prompt', params: { sessionId: 's-race', prompt: [{ type: 'text', text: 'after stale' }] } });
      assert.deepEqual((await waitReply(6, 'stale open did not resurrect')).result.prompt, [{ type: 'text', text: 'after stale' }]);

      // 9c. session/load returning a changed sessionId moves binding and clears the original sessionId.
      send({ jsonrpc: '2.0', id: 7, method: 'session/load', params: { sessionId: 's-orig', cwd: dirOld, mcpServers: [], testResultSid: 's-redir' } });
      const redirRes = await waitReply(7, 'redirected load');
      assert.equal(redirRes.result.sessionId, 's-redir');
      send({ jsonrpc: '2.0', id: 8, method: 'session/prompt', params: { sessionId: 's-orig', prompt: [{ type: 'text', text: 'orig cleared' }] } });
      assert.deepEqual((await waitReply(8, 'orig sid cleared')).result.prompt, [{ type: 'text', text: 'orig cleared' }]);
      send({ jsonrpc: '2.0', id: 9, method: 'session/prompt', params: { sessionId: 's-redir', prompt: [{ type: 'text', text: 'redir injected' }] } });
      const redirPrompt = await waitReply(9, 'redir sid injected');
      assert.equal(redirPrompt.result.prompt.length, 2);
      assert.match(redirPrompt.result.prompt[0].text, /WHICH_OPEN=old/);

      // 9d. Re-opening session when sessionStart.start returns null invalidates the stale prior binding.
      send({ jsonrpc: '2.0', id: 10, method: 'session/load', params: { sessionId: 's-clear', cwd: dirOld, mcpServers: [] } });
      await waitReply(10, 'load with bootstrap');
      send({ jsonrpc: '2.0', id: 11, method: 'session/load', params: { sessionId: 's-clear', cwd: missingDir, mcpServers: [] } });
      await waitReply(11, 'load without bootstrap');
      send({ jsonrpc: '2.0', id: 12, method: 'session/prompt', params: { sessionId: 's-clear', prompt: [{ type: 'text', text: 'cleared' }] } });
      assert.deepEqual((await waitReply(12, 'stale open cleared on null start')).result.prompt, [{ type: 'text', text: 'cleared' }]);

      bridge.child.stdin.end();
      assert.equal((await bridge.closed).code, 0);
    }

    // 10. Single complete line exceeding 64 MiB stops bridge cleanly before handleLine / JSON.parse.
    {
      const fixture = makeFixture(t);
      const workdir = fs.realpathSync(fixture.dir);
      const marker = path.join(workdir, 'oversize-should-not-exist');
      const script = path.join(workdir, 'oversize-mark.sh');
      writeShellScript(script, `touch "${marker}"`);
      fixture.env.AGY_ACP_SESSION_START_SCRIPT = script;
      const bridge = startBridge(fixture.env);
      t.after(() => bridge.child.kill());
      bridge.child.stdin.on('error', () => {});
      const { send, waitReply } = rpcHelper(bridge);
      send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
      await waitReply(0, 'init');

      const template = JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'session/new',
        params: { cwd: workdir, mcpServers: [], pad: '' },
      });
      const padLen = 64 * 1024 * 1024 - Buffer.byteLength(template);
      const oversizeLine = template.slice(0, -3) + 'A'.repeat(padLen) + template.slice(-3) + '\n';
      assert.equal(Buffer.byteLength(oversizeLine), 64 * 1024 * 1024 + 1);
      bridge.child.stdin.write(oversizeLine);
      const fallbackEnd = setTimeout(() => bridge.child.stdin.end(), 1_500);
      fallbackEnd.unref();
      const res = await bridge.closed;
      clearTimeout(fallbackEnd);
      assert.notEqual(res.code, 0);
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(fs.existsSync(marker), false, 'oversize complete line must be rejected before handleLine');
    }

    // 11. Frames arriving during stop() window never spawn bootstrap processes.
    {
      const termFile = path.join(os.tmpdir(), `agy-acp-stop-term-${process.pid}-${Math.random().toString(36).slice(2)}.flag`);
      t.after(() => fs.rmSync(termFile, { force: true }));
      const fixture = makeFixture(t, { extraEnv: { FAKE_AGY_HOLD_TERM: '1', FAKE_AGY_TERM_FILE: termFile } });
      const workdir = fs.realpathSync(fixture.dir);
      const marker = path.join(workdir, 'stop-window-should-not-exist');
      const script = path.join(workdir, 'stop-window.sh');
      writeShellScript(script, `touch "${marker}"`);
      fixture.env.AGY_ACP_SESSION_START_SCRIPT = script;
      const bridge = startBridge(fixture.env);
      t.after(() => bridge.child.kill());
      bridge.child.stdin.on('error', () => {});
      const { send, waitReply } = rpcHelper(bridge);
      send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
      await waitReply(0, 'init');

      bridge.child.kill('SIGTERM');
      await waitFor(() => fs.existsSync(termFile), 4_000, 'agy received SIGTERM during stop window');
      send({ jsonrpc: '2.0', id: 9, method: 'session/new', params: { cwd: workdir, mcpServers: [] } });
      const res = await bridge.closed;
      assert.notEqual(res.code, 0);
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(fs.existsSync(marker), false, 'session/new during stop() window must not spawn bootstrap');
    }
  });

  test('integrates with real codex-session-start.sh in a git worktree', {
    skip: !fs.existsSync(DEFAULT_CODEX_SESSION_START) ? 'codex-session-start.sh not present on host' : false,
  }, async (t) => {
    const fixture = makeFixture(t, { extraEnv: { FAKE_AGY_ECHO_PROMPT: '1', FAKE_AGY_SESSION_ID: 'sess-real' } });
    const repo = path.join(fs.realpathSync(fixture.dir), 'demo-ios');
    fs.mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init', '-q', repo], { stdio: 'ignore' });
    const bootstrap = path.join(repo, 'tools', 'worktree-bootstrap.sh');
    writeShellScript(bootstrap, `
mkdir -p .worktree
cat >.worktree/simulator.env <<'EOF'
export SIMULATOR_UDID=REAL-UDID-99
export SIMULATOR_NAME='demo-ios main'
export SIMULATOR_DESTINATION='platform=iOS Simulator,id=REAL-UDID-99'
EOF
cat >.worktree/server.env <<'EOF'
export PORT=17456
EOF
`);
    delete fixture.env.AGY_ACP_SESSION_START_SCRIPT;

    const bridge = startBridge(fixture.env);
    t.after(() => bridge.child.kill());
    const { send, waitReply } = rpcHelper(bridge);
    send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
    await waitReply(0, 'initialize');
    send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: repo, mcpServers: [] } });
    await waitReply(1, 'session/new');
    send({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 'sess-real', prompt: [{ type: 'text', text: 'check sim' }] } });
    const res = await waitReply(2, 'prompt');
    assert.equal(res.result.prompt.length, 2);
    assert.match(res.result.prompt[0].text, /SIMULATOR_UDID=REAL-UDID-99/);
    assert.match(res.result.prompt[0].text, /SIMULATOR_NAME=demo-ios main/);
    assert.match(res.result.prompt[0].text, /SIMULATOR_DESTINATION=platform=iOS Simulator,id=REAL-UDID-99/);
    assert.match(res.result.prompt[0].text, /WORKTREE_SERVER_PORT=17456/);
    assert.deepEqual(res.result.prompt[1], { type: 'text', text: 'check sim' });

    bridge.child.stdin.end();
    assert.equal((await bridge.closed).code, 0);
  });
});
