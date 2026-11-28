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
  DEFAULT_TIMEOUT_SECONDS,
  createStreamIdleWatchdog,
  idleWatchdogSettings,
  idleWatchdogSettingsPath,
  isDaemonToolPayload,
  readIdleWatchdogTimeoutSeconds,
  resolveIdleTimeoutMs,
} = require(path.join(root, 'agy-idle-watchdog.js'));

function createFakeClock(start = 1_000_000) {
  let nowMs = start;
  let nextId = 1;
  const timers = new Map();

  const setTimer = (fn, delay) => {
    const id = nextId++;
    const entry = { id, fn, due: nowMs + delay, unref() { return this; } };
    timers.set(id, entry);
    return entry;
  };
  const clearTimer = (handle) => {
    if (handle && timers.has(handle.id)) timers.delete(handle.id);
  };
  const advance = (ms) => {
    const target = nowMs + ms;
    while (true) {
      let earliest = null;
      for (const entry of timers.values()) {
        if (entry.due <= target && (!earliest || entry.due < earliest.due)) earliest = entry;
      }
      if (!earliest) break;
      timers.delete(earliest.id);
      nowMs = earliest.due;
      earliest.fn();
    }
    nowMs = target;
  };
  // Simulates OS sleep: jumps wall clock forward before firing overdue timers.
  const sleep = (ms) => {
    nowMs += ms;
    const ready = [...timers.values()].filter((e) => e.due <= nowMs).sort((a, b) => a.due - b.due);
    for (const entry of ready) {
      if (!timers.has(entry.id)) continue;
      timers.delete(entry.id);
      entry.fn();
    }
  };
  return { now: () => nowMs, setTimer, clearTimer, advance, sleep, activeCount: () => timers.size };
}

function sendAgent(watchdog, msg) {
  const raw = JSON.stringify(msg) + '\n';
  return watchdog.transformAgentMessage(msg, raw);
}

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

describe('idle watchdog settings & resolution', () => {
  test('defaults to 180s, saves/resets atomically, rejects invalid values, and honors env overrides', (t) => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-idle-cfg-'));
    const origHome = process.env.HOME;
    const origUserProfile = process.env.USERPROFILE;
    process.env.HOME = tmpHome;
    process.env.USERPROFILE = tmpHome;
    t.after(() => {
      if (origHome === undefined) delete process.env.HOME;
      else process.env.HOME = origHome;
      if (origUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = origUserProfile;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    });

    assert.equal(readIdleWatchdogTimeoutSeconds(), DEFAULT_TIMEOUT_SECONDS);
    assert.deepEqual(idleWatchdogSettings({ action: 'list' }), {
      timeoutSeconds: 180,
      defaultTimeoutSeconds: 180,
    });

    assert.deepEqual(idleWatchdogSettings({ action: 'save', timeoutSeconds: 240 }), {
      timeoutSeconds: 240,
      defaultTimeoutSeconds: 180,
      changed: true,
    });
    assert.equal(readIdleWatchdogTimeoutSeconds(), 240);
    assert.equal(resolveIdleTimeoutMs({ env: {} }), 240_000);

    // Turning off with 0
    assert.deepEqual(idleWatchdogSettings({ action: 'save', timeoutSeconds: 0 }), {
      timeoutSeconds: 0,
      defaultTimeoutSeconds: 180,
      changed: true,
    });
    assert.equal(resolveIdleTimeoutMs({ env: {} }), 0);

    // Validation errors
    assert.throws(() => idleWatchdogSettings({ action: 'save', timeoutSeconds: 10 }));
    assert.throws(() => idleWatchdogSettings({ action: 'save', timeoutSeconds: 9999 }));
    assert.throws(() => idleWatchdogSettings({ action: 'save', timeoutSeconds: '180' }));
    assert.throws(() => idleWatchdogSettings({ action: 'save', timeoutSeconds: 180.5 }));

    // Env overrides
    assert.equal(resolveIdleTimeoutMs({ env: { AGY_ACP_DISABLE_IDLE_WATCHDOG: '1', AGY_ACP_IDLE_TIMEOUT_MS: '5000' } }), 0);
    assert.equal(resolveIdleTimeoutMs({ env: { AGY_ACP_IDLE_TIMEOUT_MS: '1234' } }), 1234);

    // Corrupted file throws on strict list, falls back to 180s in resolveIdleTimeoutMs, and recovers on reset
    fs.writeFileSync(idleWatchdogSettingsPath(), '{bad json');
    assert.throws(() => idleWatchdogSettings({ action: 'list' }));
    let sawErr = false;
    assert.equal(resolveIdleTimeoutMs({ env: {}, onError: () => { sawErr = true; } }), 180_000);
    assert.equal(sawErr, true);
    assert.deepEqual(idleWatchdogSettings({ action: 'reset' }), {
      timeoutSeconds: 180,
      defaultTimeoutSeconds: 180,
      changed: true,
    });
    assert.equal(readIdleWatchdogTimeoutSeconds(), 180);
  });
});

describe('createStreamIdleWatchdog state machine', () => {
  test('trips after continuous silence, suppresses late cancelled response, and leaves non-active turns untouched', () => {
    const clock = createFakeClock();
    const trips = [];
    const wd = createStreamIdleWatchdog({
      timeoutMs: 180_000,
      sliceMs: 15_000,
      suspendGapMs: 15_000,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      onTimeout: (ev) => trips.push(ev),
    });

    wd.trackClientMessage({ jsonrpc: '2.0', id: 10, method: 'session/prompt', params: { sessionId: 's1' } });
    clock.advance(179_999);
    assert.equal(trips.length, 0);

    clock.advance(1);
    assert.equal(trips.length, 1);
    assert.equal(trips[0].sessionId, 's1');
    assert.deepEqual(trips[0].promptIds, [10]);
    assert.match(trips[0].message, /180 秒/);

    // Late cancelled response for the timed-out prompt is dropped.
    const late = sendAgent(wd, { jsonrpc: '2.0', id: 10, result: { stopReason: 'cancelled' } });
    assert.equal(late, null);
    assert.equal(clock.activeCount(), 0);
  });

  test('resets on thinking/message chunks and subagent tool updates, but ignores metadata updates', () => {
    const clock = createFakeClock();
    const trips = [];
    const wd = createStreamIdleWatchdog({
      timeoutMs: 180_000,
      sliceMs: 15_000,
      suspendGapMs: 15_000,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      onTimeout: (ev) => trips.push(ev),
    });

    wd.trackClientMessage({ jsonrpc: '2.0', id: 1, method: 'session/prompt', params: { sessionId: 's1' } });

    // Thinking chunk at 100s resets timer; total elapsed 260s without tripping.
    clock.advance(100_000);
    sendAgent(wd, {
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 's1', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'still reasoning...' } } },
    });
    clock.advance(160_000);
    assert.equal(trips.length, 0);

    // Subagent tool call starts (pauses timer) and finishes 300s later (restarts timer from 0).
    sendAgent(wd, {
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 's1', update: { sessionUpdate: 'tool_call', toolCallId: 'sub-uuid:call_1', status: 'in_progress' } },
    });
    clock.advance(300_000);
    assert.equal(trips.length, 0);

    sendAgent(wd, {
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 's1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'sub-uuid:call_1', status: 'completed' } },
    });

    // Metadata updates (usage_update / available_commands_update) must NOT reset timer.
    clock.advance(100_000);
    sendAgent(wd, {
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 's1', update: { sessionUpdate: 'usage_update', used: 100, size: 1000 } },
    });
    sendAgent(wd, {
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 's1', update: { sessionUpdate: 'available_commands_update', availableCommands: [] } },
    });
    clock.advance(80_000);
    assert.equal(trips.length, 1);
  });

  test('pauses during regular tools and approval prompts, then re-arms after completion', () => {
    const clock = createFakeClock();
    const trips = [];
    const wd = createStreamIdleWatchdog({
      timeoutMs: 180_000,
      sliceMs: 15_000,
      suspendGapMs: 15_000,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      onTimeout: (ev) => trips.push(ev),
    });

    wd.trackClientMessage({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 's1' } });
    clock.advance(90_000);

    // Permission prompt pauses timer indefinitely while waiting for user.
    sendAgent(wd, {
      jsonrpc: '2.0',
      id: 'perm-1',
      method: 'session/request_permission',
      params: {
        sessionId: 's1',
        toolCall: { toolCallId: 'call-test', rawInput: { CommandLine: 'pnpm test' } },
        options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }],
      },
    });
    clock.advance(600_000);
    assert.equal(trips.length, 0);

    // User approves -> tool starts in_progress -> still paused while tool runs.
    wd.trackClientMessage({ jsonrpc: '2.0', id: 'perm-1', result: { outcome: { outcome: 'selected', optionId: 'allow' } } });
    sendAgent(wd, {
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 's1', update: { sessionUpdate: 'tool_call', toolCallId: 'call-test', status: 'in_progress' } },
    });
    clock.advance(600_000);
    assert.equal(trips.length, 0);

    // Tool finishes -> timer re-arms from full 180s.
    sendAgent(wd, {
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 's1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'call-test', status: 'completed' } },
    });
    clock.advance(179_000);
    assert.equal(trips.length, 0);
    clock.advance(1_000);
    assert.equal(trips.length, 1);
  });

  test('ignores IsDaemon: true background services so they neither pause the timer nor refresh it on later logs', () => {
    const clock = createFakeClock();
    const trips = [];
    const wd = createStreamIdleWatchdog({
      timeoutMs: 180_000,
      sliceMs: 15_000,
      suspendGapMs: 15_000,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      onTimeout: (ev) => trips.push(ev),
    });

    // Turn 1 starts a pnpm dev daemon and ends cleanly.
    wd.trackClientMessage({ jsonrpc: '2.0', id: 1, method: 'session/prompt', params: { sessionId: 's1' } });
    sendAgent(wd, {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 's1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-dev-1',
          status: 'in_progress',
          rawInput: { CommandLine: 'pnpm dev', IsDaemon: true },
        },
      },
    });
    // Daemon does NOT pause turn 1; if turn 1 finishes normally, disarm.
    sendAgent(wd, { jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn' } });
    clock.advance(600_000);
    assert.equal(trips.length, 0);

    // Turn 2 starts and stalls, while both old daemon (call-dev-1) and a newly launched daemon (call-dev-2)
    // keep emitting log updates.
    wd.trackClientMessage({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 's1' } });
    clock.advance(50_000);
    // Initial launch of call-dev-2 proves the model emitted a call, so it resets once without pausing.
    sendAgent(wd, {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 's1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-dev-2',
          status: 'in_progress',
          rawInput: { CommandLine: 'pnpm dev:worker', IsDaemon: true },
        },
      },
    });
    // Subsequent daemon logs every 60s must NOT keep the stalled turn alive.
    for (let i = 0; i < 3; i += 1) {
      clock.advance(60_000);
      if (trips.length > 0) break;
      sendAgent(wd, {
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: 's1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'call-dev-1', rawOutput: 'GET /health 200' } },
      });
      sendAgent(wd, {
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: 's1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'call-dev-2', rawOutput: 'tick' } },
      });
    }
    assert.equal(trips.length, 1);
    assert.deepEqual(trips[0].promptIds, [2]);
  });

  test('absorbs OS sleep/suspend without false trip, then still trips after full awake silence', () => {
    const clock = createFakeClock();
    const trips = [];
    const wd = createStreamIdleWatchdog({
      timeoutMs: 60_000,
      sliceMs: 15_000,
      suspendGapMs: 15_000,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      onTimeout: (ev) => trips.push(ev),
    });

    wd.trackClientMessage({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 's1' } });
    clock.advance(30_000);
    // Lid closed for 2 hours.
    clock.sleep(2 * 60 * 60 * 1000);
    assert.equal(trips.length, 0);

    // Full awake silence after wake still trips.
    clock.advance(59_000);
    assert.equal(trips.length, 0);
    clock.advance(1_000);
    assert.equal(trips.length, 1);
  });

  test('pauses watchdog for the rest of a turn after async subagent/workflow/timer delegation, and restores on next turn', () => {
    const clock = createFakeClock();
    const trips = [];
    const wd = createStreamIdleWatchdog({
      timeoutMs: 180_000,
      sliceMs: 15_000,
      suspendGapMs: 15_000,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      onTimeout: (ev) => trips.push(ev),
    });

    // Turn 1: invoke_subagent starts and completes without repeating title on update; subagent runs silently for 10 min.
    wd.trackClientMessage({ jsonrpc: '2.0', id: 10, method: 'session/prompt', params: { sessionId: 's1' } });
    sendAgent(wd, {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 's1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-sub-1',
          title: 'Run invoke_subagent',
          status: 'in_progress',
          rawInput: { TypeName: 'research', Role: 'Reviewer', Prompt: 'Review diff' },
        },
      },
    });
    sendAgent(wd, {
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 's1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'call-sub-1', status: 'completed' } },
    });
    // Main agent emits status text then waits silently for subagent.
    sendAgent(wd, {
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Waiting for subagent...' } } },
    });
    clock.advance(600_000);
    assert.equal(trips.length, 0);
    sendAgent(wd, { jsonrpc: '2.0', id: 10, result: { stopReason: 'end_turn' } });

    // Turn 2: regular turn without delegation still trips at 180s.
    wd.trackClientMessage({ jsonrpc: '2.0', id: 11, method: 'session/prompt', params: { sessionId: 's1' } });
    clock.advance(180_000);
    assert.equal(trips.length, 1);
    assert.deepEqual(trips[0].promptIds, [11]);

    // Turn 3: send_message to existing subagent also pauses the turn.
    wd.trackClientMessage({ jsonrpc: '2.0', id: 12, method: 'session/prompt', params: { sessionId: 's1' } });
    sendAgent(wd, {
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 's1', update: { sessionUpdate: 'tool_call', toolCallId: 'call-msg-1', title: 'Run send_message', status: 'completed' } },
    });
    clock.advance(600_000);
    assert.equal(trips.length, 1);
    sendAgent(wd, { jsonrpc: '2.0', id: 12, result: { stopReason: 'end_turn' } });

    // Turn 4: rejected/failed invoke_subagent does NOT disarm watchdog.
    wd.trackClientMessage({ jsonrpc: '2.0', id: 13, method: 'session/prompt', params: { sessionId: 's1' } });
    sendAgent(wd, {
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 's1', update: { sessionUpdate: 'tool_call', toolCallId: 'call-sub-fail', title: 'Run invoke_subagent', status: 'in_progress' } },
    });
    sendAgent(wd, {
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 's1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'call-sub-fail', status: 'rejected' } },
    });
    clock.advance(180_000);
    assert.equal(trips.length, 2);
    assert.deepEqual(trips[1].promptIds, [13]);

    // Turn 5: IsDaemon: true schedule does NOT disarm watchdog; non-daemon schedule & run_workflow DO.
    wd.trackClientMessage({ jsonrpc: '2.0', id: 14, method: 'session/prompt', params: { sessionId: 's1' } });
    sendAgent(wd, {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 's1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-cron-daemon',
          title: 'Run schedule',
          status: 'completed',
          rawInput: { CronExpression: '*/5 * * * *', IsDaemon: true, Prompt: 'ping' },
        },
      },
    });
    clock.advance(180_000);
    assert.equal(trips.length, 3);
    assert.deepEqual(trips[2].promptIds, [14]);

    wd.trackClientMessage({ jsonrpc: '2.0', id: 141, method: 'session/prompt', params: { sessionId: 's1' } });
    sendAgent(wd, {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 's1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-timer-oneshot',
          title: 'Run schedule',
          status: 'completed',
          rawInput: { DurationSeconds: 300, Prompt: 'wake up' },
        },
      },
    });
    clock.advance(600_000);
    assert.equal(trips.length, 3);
    sendAgent(wd, { jsonrpc: '2.0', id: 141, result: { stopReason: 'end_turn' } });

    wd.trackClientMessage({ jsonrpc: '2.0', id: 142, method: 'session/prompt', params: { sessionId: 's1' } });
    sendAgent(wd, {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 's1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-wf-1',
          title: 'Run run_workflow',
          status: 'completed',
        },
      },
    });
    clock.advance(600_000);
    assert.equal(trips.length, 3);
    sendAgent(wd, { jsonrpc: '2.0', id: 142, result: { stopReason: 'end_turn' } });

    // Turn 6: observed UUID-prefixed subagent toolCallId disarms even without seeing invoke_subagent in this turn.
    wd.trackClientMessage({ jsonrpc: '2.0', id: 15, method: 'session/prompt', params: { sessionId: 's1' } });
    sendAgent(wd, {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 's1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'c12558d6-a269-45f7-a404-4974f0d4d004:call_1',
          status: 'in_progress',
        },
      },
    });
    sendAgent(wd, {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 's1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'c12558d6-a269-45f7-a404-4974f0d4d004:call_1',
          status: 'completed',
        },
      },
    });
    clock.advance(600_000);
    assert.equal(trips.length, 3);
  });

  test('disarms cleanly when client cancels or closes session', () => {
    const clock = createFakeClock();
    const trips = [];
    const wd = createStreamIdleWatchdog({
      timeoutMs: 60_000,
      sliceMs: 15_000,
      suspendGapMs: 15_000,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      onTimeout: (ev) => trips.push(ev),
    });

    wd.trackClientMessage({ jsonrpc: '2.0', id: 4, method: 'session/prompt', params: { sessionId: 's1' } });
    clock.advance(30_000);
    wd.trackClientMessage({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 's1' } });
    clock.advance(120_000);
    assert.equal(trips.length, 0);
  });
});

describe('agy-acp.js & worker.js idle watchdog integration', () => {
  function runBridgeScenario(t, extraEnv = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-idle-bridge-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const binDir = path.join(dir, 'bin');
    fs.mkdirSync(binDir);
    const fakeScript = path.join(binDir, 'fake-agy.js');
    fs.writeFileSync(fakeScript, `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
let heldPromptId = null;
let daemonLogTimer = null;
let cancelCount = 0;

rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    send({ id: req.id, result: { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.16' }, agentCapabilities: {} } });
  } else if (req.method === 'session/new') {
    send({ id: req.id, result: { sessionId: 'sess-idle' } });
  } else if (req.method === 'session/cancel') {
    cancelCount += 1;
    if (daemonLogTimer) { clearInterval(daemonLogTimer); daemonLogTimer = null; }
    if (heldPromptId !== null) {
      const id = heldPromptId;
      heldPromptId = null;
      send({ id, result: { stopReason: 'cancelled' } });
    }
  } else if (req.method === 'session/prompt') {
    const text = req.params?.prompt?.[0]?.text || '';
    if (text === 'stall-mid-thinking') {
      heldPromptId = req.id;
      send({ method: 'session/update', params: { sessionId: 'sess-idle', update: {
        sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'first chunk then hang' },
      } } });
    } else if (text === 'stall-with-daemon-logs') {
      heldPromptId = req.id;
      send({ method: 'session/update', params: { sessionId: 'sess-idle', update: {
        sessionUpdate: 'tool_call', toolCallId: 'call-dev', status: 'in_progress',
        rawInput: { CommandLine: 'pnpm dev', IsDaemon: true },
      } } });
      daemonLogTimer = setInterval(() => {
        send({ method: 'session/update', params: { sessionId: 'sess-idle', update: {
          sessionUpdate: 'tool_call_update', toolCallId: 'call-dev', rawOutput: 'server log line',
        } } });
      }, 45);
    } else if (text === 'continue') {
      send({ method: 'session/update', params: { sessionId: 'sess-idle', update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'recovered after cancelCount=' + cancelCount },
      } } });
      send({ id: req.id, result: { stopReason: 'end_turn' } });
    } else if (text === 'stall-ignore-cancel') {
      // Simulates a truly wedged agy that ignores session/cancel and never replies to this promptId.
      send({ method: 'session/update', params: { sessionId: 'sess-idle', update: {
        sessionUpdate: 'tool_call', toolCallId: 'call-wedged-daemon', status: 'in_progress',
        rawInput: { CommandLine: 'pnpm dev', IsDaemon: true },
      } } });
    } else if (text === 'fresh-daemon-and-steer') {
      heldPromptId = req.id;
      send({ method: 'session/update', params: { sessionId: 'sess-idle', update: {
        sessionUpdate: 'tool_call', toolCallId: 'call-fresh-daemon', status: 'in_progress',
        rawInput: { CommandLine: 'pnpm dev', IsDaemon: true },
      } } });
    } else if (text === 'stall-after-steer') {
      heldPromptId = req.id;
    } else if (text === 'steer-then-hang') {
      // Simulates agy completing original prompt early when steer takes over, then hanging on steer prompt.
      if (heldPromptId !== null) {
        const orig = heldPromptId;
        heldPromptId = null;
        send({ id: orig, result: { stopReason: 'end_turn' } });
      }
      heldPromptId = req.id;
    } else if (typeof req.id === 'string' && req.id.startsWith('cindy-steer-')) {
      send({ id: heldPromptId, result: { stopReason: 'end_turn' } });
      send({ id: req.id, result: { stopReason: 'end_turn' } });
      heldPromptId = null;
    } else if (text === 'slow-exit-on-stdin-end') {
      heldPromptId = req.id;
    } else if (text === 'slow-ok') {
      setTimeout(() => {
        send({ id: req.id, result: { stopReason: 'end_turn' } });
      }, 320);
    }
  }
});
process.stdin.on('end', () => {
  if (daemonLogTimer) clearInterval(daemonLogTimer);
  if (process.env.FAKE_AGY_LINGER_ON_END_MS) {
    setTimeout(() => process.exit(0), Number(process.env.FAKE_AGY_LINGER_ON_END_MS));
    return;
  }
  process.exit(0);
});
`);
    const agyBin = path.join(binDir, 'agy');
    fs.writeFileSync(agyBin, `#!/bin/sh\nexec "${process.execPath}" "${fakeScript}" "$@"\n`, { mode: 0o755 });

    const child = spawn(process.execPath, [path.join(root, 'agy-acp.js')], {
      env: {
        ...process.env,
        HOME: dir,
        USERPROFILE: dir,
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
    const waitForMsg = (pred, timeout = 5_000) => {
      const existing = messages.find(pred);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timeout waiting for ACP message')), timeout);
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

  test('cancels stalled turn, drops late cancelled reply, ignores daemon logs, and resumes cleanly on next prompt', async (t) => {
    const b = runBridgeScenario(t, { AGY_ACP_IDLE_TIMEOUT_MS: '220' });
    b.send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
    await b.waitForMsg((m) => m.id === 0);
    b.send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: root, mcpServers: [] } });
    await b.waitForMsg((m) => m.id === 1);

    // 1. Stall mid-thinking -> trips and sends session/cancel + non-auth JSON-RPC error (-32603) to Cindy.
    b.send({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 'sess-idle', prompt: [{ type: 'text', text: 'stall-mid-thinking' }] } });
    const err1 = await b.waitForMsg((m) => m.id === 2);
    assert.ok(err1.error, 'expected JSON-RPC error on idle timeout');
    assert.equal(err1.error.code, -32603);

    // 2. Stall while daemon keeps emitting logs -> still trips.
    b.send({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 'sess-idle', prompt: [{ type: 'text', text: 'stall-with-daemon-logs' }] } });
    const err2 = await b.waitForMsg((m) => m.id === 3);
    assert.ok(err2.error, 'expected JSON-RPC error even when daemon keeps logging');

    // 3. Follow-up prompt works cleanly and sees both cancels delivered to agy; no duplicate id:2 or id:3 replies.
    b.send({ jsonrpc: '2.0', id: 4, method: 'session/prompt', params: { sessionId: 'sess-idle', prompt: [{ type: 'text', text: 'continue' }] } });
    const ok = await b.waitForMsg((m) => m.id === 4);
    assert.equal(ok.result?.stopReason, 'end_turn');
    assert.equal(b.messages.filter((m) => m.id === 2).length, 1);
    assert.equal(b.messages.filter((m) => m.id === 3).length, 1);
    const replyText = b.messages.find((m) => m.params?.update?.sessionUpdate === 'agent_message_chunk')?.params?.update?.content?.text;
    assert.equal(replyText, 'recovered after cancelCount=2');

    b.child.stdin.end();
    assert.equal(await b.closed, 0);
  });

  test('can be disabled with AGY_ACP_DISABLE_IDLE_WATCHDOG=1', async (t) => {
    const b = runBridgeScenario(t, { AGY_ACP_IDLE_TIMEOUT_MS: '100', AGY_ACP_DISABLE_IDLE_WATCHDOG: '1' });
    b.send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
    await b.waitForMsg((m) => m.id === 0);
    b.send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: root, mcpServers: [] } });
    await b.waitForMsg((m) => m.id === 1);

    b.send({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 'sess-idle', prompt: [{ type: 'text', text: 'slow-ok' }] } });
    const res = await b.waitForMsg((m) => m.id === 2);
    assert.equal(res.result?.stopReason, 'end_turn');

    b.child.stdin.end();
    assert.equal(await b.closed, 0);
  });

  test('clears steering state even when agy ignores session/cancel, leaves daemon tool open on end_turn, and disarms on stdin end', async (t) => {
    const b = runBridgeScenario(t, { AGY_ACP_IDLE_TIMEOUT_MS: '180' });
    b.send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
    await b.waitForMsg((m) => m.id === 0);
    b.send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: root, mcpServers: [] } });
    await b.waitForMsg((m) => m.id === 1);

    // 1. Prompt stalls and fake agy never answers session/cancel.
    b.send({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 'sess-idle', prompt: [{ type: 'text', text: 'stall-ignore-cancel' }] } });
    const err = await b.waitForMsg((m) => m.id === 2);
    assert.ok(err.error);

    // 2. Steering against the abandoned turn returns noRunningTurn (does not latch onto dead turn).
    b.send({ jsonrpc: '2.0', id: 'steer-dead', method: '_session/steering', params: { sessionId: 'sess-idle', prompt: [{ type: 'text', text: 'too late' }] } });
    const steerDead = await b.waitForMsg((m) => m.id === 'steer-dead');
    assert.equal(steerDead.result?.outcome, 'promptRequired');
    assert.equal(steerDead.result?.reason, 'noRunningTurn');

    // 3. Reusing the exact timed-out request id (2) works cleanly without being dropped by steering or watchdog,
    //    registers for steering, and leaves its daemon tool open past end_turn so Cindy keeps the runtime alive.
    b.send({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 'sess-idle', prompt: [{ type: 'text', text: 'fresh-daemon-and-steer' }] } });
    await b.waitForMsg((m) => m.params?.update?.toolCallId === 'call-fresh-daemon');
    b.send({ jsonrpc: '2.0', id: 'steer-live', method: '_session/steering', params: { sessionId: 'sess-idle', prompt: [{ type: 'text', text: 'finish' }] } });
    const steerLive = await b.waitForMsg((m) => m.id === 'steer-live');
    assert.equal(steerLive.result?.outcome, 'injected');
    const resReused = await b.waitForMsg((m) => m.id === 2 && m.result?.stopReason === 'end_turn');
    assert.equal(resReused.result?.stopReason, 'end_turn');
    assert.equal(b.messages.some((m) => m.params?.update?.toolCallId === 'call-fresh-daemon' && m.params?.update?.status === 'completed'), false);

    // 3b. Steered turn where agy completes original prompt early and hangs on steer prompt:
    //     abandonTurn must still forget originalId so reusing it on a local reply path works.
    b.send({ jsonrpc: '2.0', id: 4, method: 'session/prompt', params: { sessionId: 'sess-idle', prompt: [{ type: 'text', text: 'stall-after-steer' }] } });
    await new Promise((r) => setTimeout(r, 30));
    b.send({ jsonrpc: '2.0', id: 'steer-hang-req', method: '_session/steering', params: { sessionId: 'sess-idle', prompt: [{ type: 'text', text: 'steer-then-hang' }] } });
    const steerHangAck = await b.waitForMsg((m) => m.id === 'steer-hang-req');
    assert.equal(steerHangAck.result?.outcome, 'injected');
    const errSteerHang = await b.waitForMsg((m) => m.id === 4 && m.error);
    assert.equal(errSteerHang.error.code, -32603);
    // Reusing id 4 on a follow-up request recovers cleanly.
    b.send({ jsonrpc: '2.0', id: 4, method: 'session/prompt', params: { sessionId: 'sess-idle', prompt: [{ type: 'text', text: 'continue' }] } });
    const okSteerReuse = await b.waitForMsg((m) => m.id === 4 && m.result?.stopReason === 'end_turn');
    assert.equal(okSteerReuse.result?.stopReason, 'end_turn');

    b.child.stdin.end();
    assert.equal(await b.closed, 0);

    // 4. Closing stdin while a turn is active must disarm watchdog so lingering child exits 0 without write-after-end.
    const b2 = runBridgeScenario(t, { AGY_ACP_IDLE_TIMEOUT_MS: '120', FAKE_AGY_LINGER_ON_END_MS: '300' });
    b2.send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
    await b2.waitForMsg((m) => m.id === 0);
    b2.send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: root, mcpServers: [] } });
    await b2.waitForMsg((m) => m.id === 1);
    b2.send({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 'sess-idle', prompt: [{ type: 'text', text: 'slow-exit-on-stdin-end' }] } });
    await new Promise((r) => setTimeout(r, 40));
    b2.child.stdin.end();
    assert.equal(await b2.closed, 0);
    assert.equal(b2.messages.filter((m) => m.id === 2 && m.error).length, 0);
  });

  test('worker.js exposes idleWatchdogSettings RPC', async (t) => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-idle-worker-'));
    t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));
    const child = spawn(process.execPath, [path.join(root, 'worker.js')], {
      env: { ...process.env, HOME: tmpHome, USERPROFILE: tmpHome },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    t.after(() => child.kill());

    const rl = readline.createInterface({ input: child.stdout });
    const pending = new Map();
    rl.on('line', (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (pending.has(msg.id)) {
        const resolve = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    });
    const call = (id, method, params) => new Promise((resolve) => {
      pending.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

    const listRes = await call(1, 'idleWatchdogSettings', { action: 'list' });
    assert.equal(listRes.result.timeoutSeconds, 180);

    const saveRes = await call(2, 'idleWatchdogSettings', { action: 'save', timeoutSeconds: 300 });
    assert.equal(saveRes.result.timeoutSeconds, 300);
    assert.equal(saveRes.result.changed, true);

    const badRes = await call(3, 'idleWatchdogSettings', { action: 'save', timeoutSeconds: 5 });
    assert.ok(typeof badRes.result.error === 'string');

    const resetRes = await call(4, 'idleWatchdogSettings', { action: 'reset' });
    assert.equal(resetRes.result.timeoutSeconds, 180);

    child.stdin.end();
  });
});
