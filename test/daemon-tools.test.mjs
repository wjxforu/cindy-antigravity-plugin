import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const {
  createDaemonToolSettler,
  isDaemonToolPayload,
} = require(path.join(root, 'agy-daemon-tools.js'));

describe('daemon tool identification', () => {
  test('only recognizes explicit IsDaemon === true payloads', () => {
    assert.equal(isDaemonToolPayload({ rawInput: { CommandLine: 'pnpm dev', IsDaemon: true } }), true);
    assert.equal(isDaemonToolPayload({ args: { CronExpression: '*/5 * * * *', IsDaemon: true } }), true);

    assert.equal(isDaemonToolPayload({ rawInput: { CommandLine: 'pnpm dev', IsDaemon: false } }), false);
    assert.equal(isDaemonToolPayload({ rawInput: { CommandLine: 'pnpm dev' } }), false);
    assert.equal(isDaemonToolPayload({ rawInput: { CommandLine: 'nginx -t' } }), false);
    assert.equal(isDaemonToolPayload({ rawInput: { CommandLine: 'command -v vite && vite build' } }), false);
    assert.equal(isDaemonToolPayload({ rawInput: { Prompt: 'review code', Role: 'Reviewer' } }), false);
    assert.equal(isDaemonToolPayload({ rawInput: { IsDaemon: 'true' } }), false);
    assert.equal(isDaemonToolPayload(null), false);
  });
});

describe('createDaemonToolSettler', () => {
  const sendLine = (settler, msg) => {
    const raw = JSON.stringify(msg) + '\n';
    const out = settler.transformAgentMessage(msg, raw);
    if (out === null) return [];
    return out.trim().split('\n').map((line) => JSON.parse(line));
  };

  test('settles in_progress daemon tool right before end_turn and drops late updates', () => {
    const settler = createDaemonToolSettler();
    settler.trackClientMessage({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 's1' } });

    const callMsg = {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 's1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-daemon',
          status: 'in_progress',
          rawInput: { CommandLine: 'cd server && pnpm dev', IsDaemon: true },
        },
      },
    };
    assert.deepEqual(sendLine(settler, callMsg), [callMsg]);

    const endMsg = { jsonrpc: '2.0', id: 2, result: { stopReason: 'end_turn' } };
    const out = sendLine(settler, endMsg);
    assert.equal(out.length, 2);
    assert.equal(out[0].method, 'session/update');
    assert.equal(out[0].params.sessionId, 's1');
    assert.equal(out[0].params.update.sessionUpdate, 'tool_call_update');
    assert.equal(out[0].params.update.toolCallId, 'call-daemon');
    assert.equal(out[0].params.update.status, 'completed');
    assert.equal(out[0].params.update.content[0].content.text, 'Running in background (daemon).');
    assert.deepEqual(out[1], endMsg);

    const lateUpdate = {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 's1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-daemon',
          status: 'failed',
          rawOutput: 'SIGTERM',
        },
      },
    };
    assert.deepEqual(sendLine(settler, lateUpdate), []);
  });

  test('does not promote omitted or pending status into open', () => {
    const settler = createDaemonToolSettler();
    settler.trackClientMessage({ jsonrpc: '2.0', id: 9, method: 'session/prompt', params: { sessionId: 's1' } });

    sendLine(settler, {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 's1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-no-status',
          rawInput: { CommandLine: 'pnpm dev', IsDaemon: true },
        },
      },
    });
    sendLine(settler, {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 's1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-no-status',
          title: 'updated title only',
        },
      },
    });

    const endMsg = { jsonrpc: '2.0', id: 9, result: { stopReason: 'end_turn' } };
    assert.deepEqual(sendLine(settler, endMsg), [endMsg]);
  });

  test('clears daemon tracking on permission rejection/cancellation even when permission omits rawInput', () => {
    const settler = createDaemonToolSettler();
    settler.trackClientMessage({ jsonrpc: '2.0', id: 10, method: 'session/prompt', params: { sessionId: 's1' } });

    // Case 1: prior tool_call carried rawInput, permission omitted rawInput, then rejected;
    // subsequent status-only in_progress update must NOT promote because handlePermissionReply cleared the hint.
    sendLine(settler, {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 's1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-rejected',
          status: 'pending',
          rawInput: { CommandLine: 'pnpm dev', IsDaemon: true },
        },
      },
    });
    sendLine(settler, {
      jsonrpc: '2.0',
      id: 'perm-reject',
      method: 'session/request_permission',
      params: {
        sessionId: 's1',
        toolCall: { toolCallId: 'call-rejected' },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      },
    });
    settler.trackClientMessage({
      jsonrpc: '2.0',
      id: 'perm-reject',
      result: { outcome: { outcome: 'selected', optionId: 'deny' } },
    });
    sendLine(settler, {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 's1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-rejected',
          status: 'in_progress',
        },
      },
    });

    // Case 2: already in_progress tool whose permission is cancelled gets cleared from open.
    sendLine(settler, {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 's1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-cancelled',
          status: 'in_progress',
          rawInput: { CommandLine: 'pnpm dev', IsDaemon: true },
        },
      },
    });
    sendLine(settler, {
      jsonrpc: '2.0',
      id: 'perm-cancel',
      method: 'session/request_permission',
      params: {
        sessionId: 's1',
        toolCall: { toolCallId: 'call-cancelled' },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      },
    });
    settler.trackClientMessage({
      jsonrpc: '2.0',
      id: 'perm-cancel',
      result: { outcome: { outcome: 'cancelled' } },
    });

    const endMsg = { jsonrpc: '2.0', id: 10, result: { stopReason: 'end_turn' } };
    assert.deepEqual(sendLine(settler, endMsg), [endMsg]);
  });

  test('promotes permission-hinted daemon on in_progress, preserves earlier content, and skips failed daemons', () => {
    const settler = createDaemonToolSettler();
    settler.trackClientMessage({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 's1' } });

    sendLine(settler, {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 's1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-with-output',
          status: 'pending',
          rawInput: { CommandLine: 'pnpm dev', IsDaemon: true },
          content: [{ type: 'content', content: { type: 'text', text: 'Listening on 17186' } }],
        },
      },
    });
    sendLine(settler, {
      jsonrpc: '2.0',
      method: 'session/request_permission',
      id: 'perm-1',
      params: {
        sessionId: 's1',
        toolCall: { toolCallId: 'call-with-output' },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      },
    });
    settler.trackClientMessage({
      jsonrpc: '2.0',
      id: 'perm-1',
      result: { outcome: { outcome: 'selected', optionId: 'allow' } },
    });
    sendLine(settler, {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 's1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-with-output',
          status: 'in_progress',
        },
      },
    });
    sendLine(settler, {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 's1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-crashed',
          status: 'in_progress',
          rawInput: { CommandLine: 'pnpm dev', IsDaemon: true },
        },
      },
    });
    sendLine(settler, {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 's1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-crashed',
          status: 'failed',
          rawOutput: 'EADDRINUSE',
        },
      },
    });

    const endMsg = { jsonrpc: '2.0', id: 3, result: { stopReason: 'end_turn' } };
    const out = sendLine(settler, endMsg);
    assert.equal(out.length, 2);
    assert.equal(out[0].params.update.toolCallId, 'call-with-output');
    assert.equal('content' in out[0].params.update, false);
    assert.deepEqual(out[1], endMsg);
  });

  test('waits until all overlapping prompts for the same session finish before settling', () => {
    const settler = createDaemonToolSettler();
    settler.trackClientMessage({ jsonrpc: '2.0', id: 30, method: 'session/prompt', params: { sessionId: 's1' } });
    settler.trackClientMessage({ jsonrpc: '2.0', id: 31, method: 'session/prompt', params: { sessionId: 's1' } });
    sendLine(settler, {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 's1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-overlap',
          status: 'in_progress',
          rawInput: { CommandLine: 'pnpm dev', IsDaemon: true },
        },
      },
    });

    const end30 = { jsonrpc: '2.0', id: 30, result: { stopReason: 'end_turn' } };
    assert.deepEqual(sendLine(settler, end30), [end30]);

    const end31 = { jsonrpc: '2.0', id: 31, result: { stopReason: 'end_turn' } };
    const out31 = sendLine(settler, end31);
    assert.equal(out31.length, 2);
    assert.equal(out31[0].params.update.toolCallId, 'call-overlap');
    assert.deepEqual(out31[1], end31);
  });

  test('ignores historical session/load replay, resets on reopen/close, and isolates sessions', () => {
    const settler = createDaemonToolSettler();

    settler.trackClientMessage({ jsonrpc: '2.0', id: 21, method: 'session/prompt', params: { sessionId: 's1' } });
    settler.trackClientMessage({ jsonrpc: '2.0', id: 22, method: 'session/prompt', params: { sessionId: 's2' } });
    sendLine(settler, {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 's2',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-s2',
          status: 'in_progress',
          rawInput: { CommandLine: 'pnpm dev', IsDaemon: true },
        },
      },
    });
    const endS1 = { jsonrpc: '2.0', id: 21, result: { stopReason: 'end_turn' } };
    assert.deepEqual(sendLine(settler, endS1), [endS1]);
    const endS2 = { jsonrpc: '2.0', id: 22, result: { stopReason: 'end_turn' } };
    const outS2 = sendLine(settler, endS2);
    assert.equal(outS2.length, 2);
    assert.equal(outS2[0].params.update.toolCallId, 'call-s2');

    settler.trackClientMessage({ jsonrpc: '2.0', id: 23, method: 'session/load', params: { sessionId: 's2' } });
    const replayedOld = {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 's2',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-s2',
          status: 'in_progress',
          rawInput: { CommandLine: 'pnpm dev', IsDaemon: true },
        },
      },
    };
    assert.deepEqual(sendLine(settler, replayedOld), [replayedOld]);
    sendLine(settler, { jsonrpc: '2.0', id: 23, result: { sessionId: 's2' } });

    settler.trackClientMessage({ jsonrpc: '2.0', id: 24, method: 'session/prompt', params: { sessionId: 's2' } });
    const endAfterLoad = { jsonrpc: '2.0', id: 24, result: { stopReason: 'end_turn' } };
    assert.deepEqual(sendLine(settler, endAfterLoad), [endAfterLoad]);

    settler.trackClientMessage({ jsonrpc: '2.0', id: 25, method: 'session/prompt', params: { sessionId: 's2' } });
    sendLine(settler, {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 's2',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-before-close',
          status: 'in_progress',
          rawInput: { CommandLine: 'pnpm dev', IsDaemon: true },
        },
      },
    });
    settler.trackClientMessage({ jsonrpc: '2.0', id: 26, method: 'session/close', params: { sessionId: 's2' } });
    const endAfterClose = { jsonrpc: '2.0', id: 25, result: { stopReason: 'end_turn' } };
    assert.deepEqual(sendLine(settler, endAfterClose), [endAfterClose]);
  });

  test('leaves non-daemon background work open and skips synthetic completion on cancelled turns', () => {
    const settler = createDaemonToolSettler();
    settler.trackClientMessage({ jsonrpc: '2.0', id: 4, method: 'session/prompt', params: { sessionId: 's1' } });
    sendLine(settler, {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 's1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-subagent',
          status: 'in_progress',
          rawInput: { Prompt: 'audit code', Role: 'Auditor' },
        },
      },
    });
    const endMsg = { jsonrpc: '2.0', id: 4, result: { stopReason: 'end_turn' } };
    assert.deepEqual(sendLine(settler, endMsg), [endMsg]);

    settler.trackClientMessage({ jsonrpc: '2.0', id: 5, method: 'session/prompt', params: { sessionId: 's1' } });
    sendLine(settler, {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 's1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-daemon-cancel',
          status: 'in_progress',
          rawInput: { CommandLine: 'pnpm dev', IsDaemon: true },
        },
      },
    });
    const cancelMsg = { jsonrpc: '2.0', id: 5, result: { stopReason: 'cancelled' } };
    assert.deepEqual(sendLine(settler, cancelMsg), [cancelMsg]);
  });
});

describe('agy-acp.js daemon settlement integration', () => {
  function runBridgeScenario(t, extraEnv = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-daemon-test-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const binDir = path.join(dir, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const fakeScript = path.join(binDir, 'fake-agy.js');
    fs.writeFileSync(fakeScript, `'use strict';
const send = (msg) => process.stdout.write(JSON.stringify(Object.assign({ jsonrpc: '2.0' }, msg)) + '\\n');
let buf = '';
let heldPromptId = null;
process.stdin.on('data', (chunk) => {
  buf += chunk.toString('utf8');
  let i;
  while ((i = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const req = JSON.parse(line);
    if (req.method === 'initialize') {
      send({ id: req.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.16' }, authMethods: [] } });
    } else if (req.method === 'session/new') {
      send({ id: req.id, result: { sessionId: 'sess-daemon', configOptions: [] } });
    } else if (req.method === 'session/prompt' && req.id === 2) {
      send({ method: 'session/update', params: { sessionId: 'sess-daemon', update: {
        sessionUpdate: 'tool_call', toolCallId: 'call-srv', status: 'in_progress',
        rawInput: { CommandLine: 'cd server && unset HTTPS_PROXY && pnpm dev', IsDaemon: true },
      } } });
      send({ id: req.id, result: { stopReason: 'end_turn' } });
    } else if (req.method === 'session/prompt' && req.id === 3) {
      send({ method: 'session/update', params: { sessionId: 'sess-daemon', update: {
        sessionUpdate: 'tool_call_update', toolCallId: 'call-srv', status: 'completed', rawOutput: 'stopped',
      } } });
      send({ id: req.id, result: { stopReason: 'end_turn' } });
    } else if (req.method === 'session/prompt' && req.id === 4) {
      heldPromptId = req.id;
      send({ method: 'session/update', params: { sessionId: 'sess-daemon', update: {
        sessionUpdate: 'tool_call', toolCallId: 'call-steer-srv', status: 'in_progress',
        rawInput: { CommandLine: 'pnpm dev', IsDaemon: true },
      } } });
    } else if (req.method === 'session/prompt' && typeof req.id === 'string' && req.id.startsWith('cindy-steer-')) {
      send({ id: heldPromptId, result: { stopReason: 'end_turn' } });
      send({ id: req.id, result: { stopReason: 'end_turn' } });
    } else if (req.method === 'session/prompt' && req.id === 5) {
      send({ method: 'session/update', params: { sessionId: 'sess-daemon', update: {
        sessionUpdate: 'tool_call', toolCallId: 'call-denied', status: 'pending',
        rawInput: { CommandLine: 'pnpm dev', IsDaemon: true },
      } } });
      send({ id: 'perm-deny', method: 'session/request_permission', params: {
        sessionId: 'sess-daemon',
        toolCall: { toolCallId: 'call-denied' },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
      } });
      heldPromptId = req.id;
    } else if (req.id === 'perm-deny') {
      // Emit a status-only in_progress update after denial to verify the bridge cleared the hint on denial.
      send({ method: 'session/update', params: { sessionId: 'sess-daemon', update: {
        sessionUpdate: 'tool_call_update', toolCallId: 'call-denied', status: 'in_progress',
      } } });
      send({ id: heldPromptId, result: { stopReason: 'end_turn' } });
    }
  }
});
process.stdin.on('end', () => process.exit(0));
`);
    const agyBin = path.join(binDir, 'agy');
    fs.writeFileSync(agyBin, `#!/bin/sh\nexec "${process.execPath}" "${fakeScript}" "$@"\n`, { mode: 0o755 });

    const child = spawn(process.execPath, [path.join(root, 'agy-acp.js')], {
      env: {
        ...process.env,
        HOME: dir,
        PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
        AGY_ACP_DISABLE_MCP_BUDGET: '1',
        AGY_ACP_SESSION_START_SCRIPT: path.join(dir, 'nonexistent-bootstrap.sh'),
        ...extraEnv,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    t.after(() => child.kill());

    const messages = [];
    const waiters = [];
    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      messages.push(msg);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        if (waiters[i].pred(msg)) {
          const [w] = waiters.splice(i, 1);
          w.resolve(msg);
        }
      }
    });
    const waitForMsg = (pred) => {
      const existing = messages.find(pred);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timeout waiting for ACP message')), 5_000);
        waiters.push({
          pred,
          resolve: (m) => {
            clearTimeout(timer);
            resolve(m);
          },
        });
      });
    };
    const send = (msg) => child.stdin.write(JSON.stringify(msg) + '\n');
    const closed = new Promise((resolve) => child.once('close', (code) => resolve(code)));
    return { child, messages, send, waitForMsg, closed };
  }

  test('synthesizes completed update before end_turn, handles steering and permission rejection, and suppresses late updates', async (t) => {
    const b = runBridgeScenario(t);
    b.send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
    await b.waitForMsg((m) => m.id === 0);
    b.send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: root, mcpServers: [] } });
    await b.waitForMsg((m) => m.id === 1);

    // 1. Normal daemon settled before end_turn; late exit update suppressed.
    b.send({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 'sess-daemon', prompt: [{ type: 'text', text: 'start server' }] } });
    await b.waitForMsg((m) => m.id === 2);

    const idxToolStart = b.messages.findIndex((m) => m.params?.update?.toolCallId === 'call-srv' && m.params?.update?.status === 'in_progress');
    const idxToolDone = b.messages.findIndex((m) => m.params?.update?.toolCallId === 'call-srv' && m.params?.update?.status === 'completed');
    const idxEndTurn = b.messages.findIndex((m) => m.id === 2);
    assert.ok(idxToolStart >= 0 && idxToolDone > idxToolStart && idxEndTurn > idxToolDone);

    b.send({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 'sess-daemon', prompt: [{ type: 'text', text: 'next turn' }] } });
    await b.waitForMsg((m) => m.id === 3);
    const completedCount = b.messages.filter((m) => m.params?.update?.toolCallId === 'call-srv' && m.params?.update?.status === 'completed').length;
    assert.equal(completedCount, 1, 'late daemon exit update should be suppressed');

    // 2. Steered merged turn settles daemon once merged turn finishes.
    b.send({ jsonrpc: '2.0', id: 4, method: 'session/prompt', params: { sessionId: 'sess-daemon', prompt: [{ type: 'text', text: 'steer base' }] } });
    await b.waitForMsg((m) => m.params?.update?.toolCallId === 'call-steer-srv');
    b.send({ jsonrpc: '2.0', id: 'steer-req', method: '_session/steering', params: { sessionId: 'sess-daemon', prompt: [{ type: 'text', text: 'followup' }] } });
    await b.waitForMsg((m) => m.id === 'steer-req');
    await b.waitForMsg((m) => m.id === 4);
    const idxSteerDone = b.messages.findIndex((m) => m.params?.update?.toolCallId === 'call-steer-srv' && m.params?.update?.status === 'completed');
    const idxSteerEnd = b.messages.findIndex((m) => m.id === 4);
    assert.ok(idxSteerDone >= 0 && idxSteerEnd > idxSteerDone);

    // 3. Rejected permission clears hint so even a status-only follow-up never settles on end_turn.
    b.send({ jsonrpc: '2.0', id: 5, method: 'session/prompt', params: { sessionId: 'sess-daemon', prompt: [{ type: 'text', text: 'ask perm' }] } });
    await b.waitForMsg((m) => m.id === 'perm-deny');
    b.send({ jsonrpc: '2.0', id: 'perm-deny', result: { outcome: { outcome: 'selected', optionId: 'deny' } } });
    await b.waitForMsg((m) => m.id === 5);
    const deniedCompleted = b.messages.filter((m) => m.params?.update?.toolCallId === 'call-denied' && m.params?.update?.status === 'completed');
    assert.equal(deniedCompleted.length, 0);

    b.child.stdin.end();
    assert.equal(await b.closed, 0);
  });

  test('can be bypassed with AGY_ACP_DISABLE_DAEMON_SETTLE=1', async (t) => {
    const b = runBridgeScenario(t, { AGY_ACP_DISABLE_DAEMON_SETTLE: '1' });
    b.send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
    await b.waitForMsg((m) => m.id === 0);
    b.send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: root, mcpServers: [] } });
    await b.waitForMsg((m) => m.id === 1);
    b.send({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 'sess-daemon', prompt: [{ type: 'text', text: 'start server' }] } });
    await b.waitForMsg((m) => m.id === 2);

    const synthetic = b.messages.filter((m) => m.params?.update?.toolCallId === 'call-srv' && m.params?.update?.status === 'completed');
    assert.equal(synthetic.length, 0);

    b.child.stdin.end();
    assert.equal(await b.closed, 0);
  });
});
