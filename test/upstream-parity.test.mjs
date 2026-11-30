'use strict';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PassThrough } from 'node:stream';
import { describe, test } from 'node:test';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const { attachSteering } = require(path.join(root, 'agy-steering.js'));
const { accountErrorRelay } = require(path.join(root, 'agy-account-errors.js'));
const { createVerification, validationUrl } = require(path.join(root, 'agy-verification.js'));
const { createStreamIdleWatchdog, isAsyncDelegationToolPayload } = require(path.join(root, 'agy-idle-watchdog.js'));
const { mcpToolPrefixes, normalizeMcpToolCall } = require(path.join(root, 'agy-mcp.js'));
const { hookMatcher, inspectToolCall } = require(path.join(root, 'remote-workspace.js'));

function createFakeRelay({ verification, pauseClientOut = false, clientOutHighWaterMark, onStop } = {}) {
  const clientIn = new PassThrough();
  const clientOut = new PassThrough(clientOutHighWaterMark ? { highWaterMark: clientOutHighWaterMark } : undefined);
  const agentIn = new PassThrough();
  const agentOut = new PassThrough();
  const receivedByClient = [];
  if (!pauseClientOut) {
    let buf = '';
    clientOut.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) receivedByClient.push(JSON.parse(line));
      }
    });
  }
  const handle = attachSteering(
    clientIn,
    clientOut,
    { stdin: agentIn, stdout: agentOut },
    onStop || (() => {}),
    accountErrorRelay(),
    verification,
  );
  const sendClient = (msg) => clientIn.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  const sendAgent = (msg) => agentOut.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  const flush = () => new Promise((r) => setImmediate(() => setImmediate(r)));
  return { handle, clientOut, agentOut, receivedByClient, sendClient, sendAgent, flush };
}

describe('upstream 0.5.6 parity seams', () => {
  test('adapts native update_steps and ask_question when client negotiates elicitation.form', async () => {
    const { receivedByClient, sendClient, sendAgent, flush } = createFakeRelay();
    sendClient({
      id: 1,
      method: 'initialize',
      params: { protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } } },
    });
    sendAgent({
      id: 1,
      result: { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.18' } },
    });
    sendClient({ id: 2, method: 'session/new', params: { cwd: '/tmp', mcpServers: [] } });
    sendAgent({ id: 2, result: { sessionId: 's-1' } });
    sendAgent({
      method: 'session/update',
      params: {
        sessionId: 's-1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'steps-1',
          name: 'update_steps',
          status: 'in_progress',
          rawInput: { steps: [{ title: 'Step A', status: 'in_progress' }] },
        },
      },
    });
    sendAgent({
      method: 'session/update',
      params: {
        sessionId: 's-1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'steps-1',
          status: 'completed',
          rawInput: { steps: [{ title: 'Step A', status: 'in_progress' }] },
        },
      },
    });
    sendAgent({
      method: 'session/update',
      params: {
        sessionId: 's-1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'ask-1',
          name: 'ask_question',
          title: 'Run ask_question',
          status: 'in_progress',
        },
      },
    });
    await flush();

    const updates = receivedByClient
      .filter((m) => m.method === 'session/update')
      .map((m) => m.params.update);
    assert.deepEqual(updates, [
      { sessionUpdate: 'plan', entries: [{ content: 'Step A', priority: 'medium', status: 'in_progress' }] },
      { sessionUpdate: 'tool_call', toolCallId: 'ask-1', name: 'AskUserQuestion', title: 'AskUserQuestion', status: 'in_progress' },
    ]);
  });

  test('abandonTurn clears accountErrorRelay pending state even when steering is not offered', async () => {
    const { handle, receivedByClient, sendClient, sendAgent, flush } = createFakeRelay();
    sendClient({ id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
    // Version 2.0.0 does not match supportsSteering(/^1\.(\d+)\.\d+$/), so steering.offered === false.
    sendAgent({
      id: 1,
      result: { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '2.0.0' } },
    });
    sendClient({ id: 2, method: 'session/new', params: { cwd: '/tmp', mcpServers: [] } });
    sendAgent({ id: 2, result: { sessionId: 's-2' } });
    sendClient({ id: 10, method: 'session/prompt', params: { sessionId: 's-2', prompt: [{ type: 'text', text: 'first' }] } });
    await flush();

    // Pass idleWatchdog promptIds explicitly; steering has no turn, yet errorRelay must still clear id 10.
    assert.deepEqual(handle.abandonTurn('s-2', [10]), []);

    sendClient({ id: 11, method: 'session/prompt', params: { sessionId: 's-2', prompt: [{ type: 'text', text: 'second' }] } });
    await flush();
    sendAgent({
      method: 'session/update',
      params: {
        sessionId: 's-2',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '\n⚠ Individual quota reached. Resets in 1h5m.\n' },
        },
      },
    });
    sendAgent({ id: 11, result: { stopReason: 'end_turn' } });
    await flush();

    const reply11 = receivedByClient.find((m) => m.id === 11);
    assert.ok(reply11?.error, 'expected classified error response for prompt 11');
    assert.equal(reply11.error.data?._meta?.cindy?.kind, 'usage-limit');
    assert.equal(typeof reply11.error.data?._meta?.cindy?.resetsAt, 'number');
  });

  test('abandonTurn flushes any held account warning chunk to the client', async () => {
    const { handle, receivedByClient, sendClient, sendAgent, flush } = createFakeRelay();
    sendClient({ id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
    sendAgent({
      id: 1,
      result: { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.20' } },
    });
    sendClient({ id: 2, method: 'session/new', params: { cwd: '/tmp', mcpServers: [] } });
    sendAgent({ id: 2, result: { sessionId: 's-warn' } });
    sendClient({ id: 20, method: 'session/prompt', params: { sessionId: 's-warn', prompt: [{ type: 'text', text: 'go' }] } });
    await flush();

    const warningText = '\n⚠ Individual quota reached. Resets in 30m.\n';
    sendAgent({
      method: 'session/update',
      params: {
        sessionId: 's-warn',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: warningText },
        },
      },
    });
    await flush();
    assert.equal(
      receivedByClient.some((m) => m.method === 'session/update' && m.params?.update?.content?.text === warningText),
      false,
      'warning chunk should be held while prompt is still open',
    );

    assert.deepEqual(handle.abandonTurn('s-warn', [20]), [20]);
    await flush();
    assert.equal(
      receivedByClient.some((m) => m.method === 'session/update' && m.params?.update?.content?.text === warningText),
      true,
      'abandonTurn must flush held warning chunk so the user keeps quota/auth context',
    );
  });

  test('isAsyncDelegationToolPayload recognizes canonical payload.name and does not let title override a non-delegation name', () => {
    assert.equal(
      isAsyncDelegationToolPayload({ name: 'invoke_subagent', title: 'Delegating Codebase Researcher' }),
      true,
    );
    assert.equal(
      isAsyncDelegationToolPayload({ name: 'schedule', title: 'Wait 10 minutes' }),
      true,
    );
    assert.equal(
      isAsyncDelegationToolPayload({ name: 'run_command', title: 'Run schedule' }),
      false,
    );
    assert.equal(
      isAsyncDelegationToolPayload({ name: 'read_file', title: 'Read README.md' }),
      false,
    );
  });

  test('placeholder update_steps and late-promoted daemon terminal frames do not leave idle watchdog disarmed', () => {
    let nowMs = 1_000;
    const timers = new Map();
    let nextTimerId = 1;
    const timedOut = [];
    const watchdog = createStreamIdleWatchdog({
      timeoutMs: 100,
      sliceMs: 50,
      suspendGapMs: 500,
      now: () => nowMs,
      setTimer: (fn, ms) => {
        const id = nextTimerId++;
        timers.set(id, { fn, due: nowMs + ms });
        return id;
      },
      clearTimer: (id) => timers.delete(id),
      onTimeout: (ev) => timedOut.push(ev),
    });
    const advance = (ms) => {
      nowMs += ms;
      let progressed = true;
      while (progressed) {
        progressed = false;
        for (const [id, t] of [...timers.entries()]) {
          if (t.due <= nowMs) {
            timers.delete(id);
            t.fn();
            progressed = true;
          }
        }
      }
    };

    watchdog.trackClientMessage({ id: 1, method: 'session/prompt', params: { sessionId: 's-ui' } });
    // 1. Placeholder update_steps frame without rawInput.steps passes through upstream untouched.
    const stepPlaceholder = {
      method: 'session/update',
      params: {
        sessionId: 's-ui',
        update: { sessionUpdate: 'tool_call', toolCallId: 'steps-p1', name: 'update_steps', status: 'in_progress' },
      },
    };
    watchdog.transformAgentMessage(stepPlaceholder, JSON.stringify(stepPlaceholder) + '\n');
    // Subsequent steps frame is replaced with `plan` and completed frame is dropped upstream -> watchdog must still trip.
    advance(120);
    assert.equal(timedOut.length, 1);
    assert.deepEqual(timedOut[0].promptIds, [1]);

    // 2. Placeholder tool enters openTools without IsDaemon, then completes with IsDaemon: true -> must re-arm and trip.
    watchdog.trackClientMessage({ id: 2, method: 'session/prompt', params: { sessionId: 's-daemon' } });
    const openFrame = {
      method: 'session/update',
      params: {
        sessionId: 's-daemon',
        update: { sessionUpdate: 'tool_call', toolCallId: 'cmd-1', name: 'run_command', status: 'in_progress' },
      },
    };
    watchdog.transformAgentMessage(openFrame, JSON.stringify(openFrame) + '\n');
    advance(200);
    assert.equal(timedOut.length, 1, 'disarmed while non-daemon tool is open');

    const daemonDone = {
      method: 'session/update',
      params: {
        sessionId: 's-daemon',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'cmd-1',
          status: 'completed',
          rawInput: { IsDaemon: true },
        },
      },
    };
    watchdog.transformAgentMessage(daemonDone, JSON.stringify(daemonDone) + '\n');
    advance(120);
    assert.equal(timedOut.length, 2);
    assert.deepEqual(timedOut[1].promptIds, [2]);
    watchdog.close();
  });

  test('verification validationUrl, relay interception, dispose resilience, and EOF push safety', async () => {
    const validUrl = 'https://accounts.google.com/v3/signin/continue?plt=abc123&continue=https%3A%2F%2Fdevelopers.google.com%2Fgemini-code-assist%2Fauth%2Fauth_success_gemini';
    const goodLog = JSON.stringify({
      error: {
        code: 403,
        status: 'PERMISSION_DENIED',
        details: [{
          '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
          reason: 'VALIDATION_REQUIRED',
          domain: 'cloudcode-pa.googleapis.com',
          metadata: { validation_url: validUrl },
        }],
      },
    }, null, 2);
    assert.equal(validationUrl(goodLog), validUrl);
    assert.equal(validationUrl(goodLog.replace('accounts.google.com', 'evil.example.com')), null);

    // createVerification dispose is idempotent and does not throw even if temp dir is already gone.
    const v = createVerification('/nonexistent/agy');
    assert.ok(v?.taskLog);
    const dir = path.dirname(v.taskLog);
    fs.rmSync(dir, { recursive: true, force: true });
    assert.doesNotThrow(() => v.dispose());
    assert.doesNotThrow(() => v.dispose());

    // Relay intercepts _cindy/checkAccountVerification and returns probe result.
    let resolveProbe;
    const seenAccounts = [];
    const fakeVerification = {
      sessionAccount: () => 'acct-digest-1',
      check: (acct) => {
        seenAccounts.push(acct);
        return new Promise((resolve) => { resolveProbe = resolve; });
      },
    };
    const { receivedByClient, sendClient, sendAgent, flush } = createFakeRelay({ verification: fakeVerification });
    sendClient({ id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
    sendAgent({ id: 1, result: { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.18' } } });
    sendClient({ id: 2, method: 'session/new', params: { cwd: '/tmp', mcpServers: [] } });
    sendAgent({ id: 2, result: { sessionId: 's-v1' } });
    sendClient({ id: 3, method: '_cindy/checkAccountVerification', params: { sessionId: 's-v1' } });
    await flush();
    assert.deepEqual(seenAccounts, ['acct-digest-1']);
    resolveProbe({ status: 'required', url: validUrl });
    await flush();
    const reply3 = receivedByClient.find((m) => m.id === 3);
    assert.deepEqual(reply3?.result, { status: 'required', url: validUrl });

    // Late probe resolving while toClient already received EOF (writableEnded=true) under backpressure (readableEnded=false)
    // must NOT emit ERR_STREAM_PUSH_AFTER_EOF or invoke stop().
    let resolveLateProbe;
    const lateVerification = {
      sessionAccount: () => 'acct-digest-2',
      check: () => new Promise((resolve) => { resolveLateProbe = resolve; }),
    };
    const stopErrors = [];
    const late = createFakeRelay({
      verification: lateVerification,
      pauseClientOut: true,
      clientOutHighWaterMark: 16,
      onStop: (err) => stopErrors.push(err),
    });
    late.sendClient({ id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
    late.sendAgent({ id: 1, result: { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.18' } } });
    late.sendClient({ id: 2, method: 'session/new', params: { cwd: '/tmp', mcpServers: [] } });
    late.sendAgent({ id: 2, result: { sessionId: 's-v2' } });
    // Fill downstream clientOut (highWaterMark=16) without exceeding toClient's writable buffer so
    // agentOut.end() finishes toClient (writableEnded=true, EOF pushed) while readableEnded stays false.
    late.sendAgent({ method: 'session/update', params: { sessionId: 's-v2', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'x'.repeat(128) } } } });
    late.sendClient({ id: 3, method: '_cindy/checkAccountVerification', params: { sessionId: 's-v2' } });
    await late.flush();
    late.agentOut.end();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(late.handle.relay.writableEnded, true, 'precondition: toClient received upstream EOF');
    assert.equal(late.handle.relay.readableEnded, false, 'precondition: readable side still buffered under backpressure');
    assert.equal(late.handle.relay.destroyed, false, 'precondition: toClient not yet destroyed');
    resolveLateProbe({ status: 'ready' });
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(stopErrors, [], 'late verification probe must not trigger ERR_STREAM_PUSH_AFTER_EOF');
  });

  test('hookMatcher, inspectToolCall, and normalizeMcpToolCall handle hyphen/dot MCP server prefixes safely', () => {
    // Empty or non-string server names must produce no prefixes so hookMatcher cannot allow `mcp__*`.
    assert.deepEqual(mcpToolPrefixes(''), []);
    assert.deepEqual(mcpToolPrefixes(null), []);
    const emptyGuard = new RegExp(hookMatcher(['cindy_exec', '', null]).slice(4), 's');
    assert.equal(emptyGuard.test('mcp__evil_tool'), true, 'empty server name must not open mcp__*');

    // Include `api0` alongside `api-v1` so `-` appears between `0` and `_` in the negated character class (`[^0\-_]`).
    const hookServers = ['cindy_exec', 'api0', 'api-v1', 'custom_my-api.v1', 'my.server'];
    const pattern = hookMatcher(hookServers);
    assert.ok(pattern.startsWith('(?s)'));
    const denied = new RegExp(pattern.slice(4), 's');

    for (const allowedName of [
      'mcp_cindy_exec_Bash',
      'mcp_api0_ping',
      'mcp_api-v1_ping',
      'mcp_api_v1_ping',
      'mcp_custom_my-api.v1_describe_tool',
      'mcp_custom_my-api_v1_describe_tool',
      'mcp_custom_my_api_v1_describe_tool',
      'mcp_my.server_lookup',
      'mcp_my_server_lookup',
    ]) {
      assert.equal(denied.test(allowedName), false, `${allowedName} must be allowed`);
    }

    for (const blockedName of [
      'read_file',
      'run_command',
      'mcp_apiAv1_ping',
      'mcp_api9v1_ping',
      'mcp_custom_my-api.v1',
      'mcp_custom_my-other_run_tool',
      'mcp_myXserver_lookup',
      'mcp_other_server_tool',
    ]) {
      assert.equal(denied.test(blockedName), true, `${blockedName} must be denied`);
    }

    // Include a shorter prefix server ("custom") to verify longest-prefix matching for hyphen/dot names.
    const servers = ['cindy_exec', 'custom', 'custom_my-api.v1', 'my.server'];
    const seen = new Map();
    const rawHyphenCall = normalizeMcpToolCall({
      toolCallId: 'call-1',
      name: 'mcp_custom_my-api.v1_run_tool',
      title: 'mcp_custom_my-api.v1_run_tool',
      kind: 'other',
      rawInput: { name: 'check_status', arguments: {}, toolSummary: 'Check status' },
    }, seen, servers);
    assert.equal(rawHyphenCall?.name, 'mcp__custom_my-api.v1__run_tool');
    assert.equal(rawHyphenCall?.title, 'mcp__custom_my-api.v1__run_tool');
    assert.deepEqual(rawHyphenCall?.rawInput, { name: 'check_status', arguments: {} });

    const hyphenKeptCall = normalizeMcpToolCall({
      toolCallId: 'call-2',
      name: 'mcp_custom_my-api_v1_describe_tool',
      title: 'mcp_custom_my-api_v1_describe_tool',
      kind: 'other',
      rawInput: { toolSummary: 'Describe' },
    }, seen, servers);
    assert.equal(hyphenKeptCall?.name, 'mcp__custom_my-api.v1__describe_tool');
    assert.deepEqual(hyphenKeptCall?.rawInput, {});

    const normalizedCall = normalizeMcpToolCall({
      toolCallId: 'call-3',
      name: 'mcp_custom_my_api_v1_describe_tool',
      title: 'mcp_custom_my_api_v1_describe_tool',
      kind: 'other',
      rawInput: { toolSummary: 'Describe' },
    }, seen, servers);
    assert.equal(normalizedCall?.name, 'mcp__custom_my-api.v1__describe_tool');
    assert.deepEqual(normalizedCall?.rawInput, {});

    // Follow-up tool_call_update omitting `name` must keep normalized MCP identity and not fall into local-tool kill.
    const inspectSeen = new Map();
    const firstFrame = inspectToolCall({
      toolCallId: 'call-4',
      name: 'mcp_custom_my-api_v1_read_item',
      title: 'mcp_custom_my-api_v1_read_item',
      kind: 'read',
      status: 'in_progress',
      rawInput: { id: '42', toolSummary: 'Read item' },
    }, inspectSeen, servers, null, { hooks: true });
    assert.equal(firstFrame.type, 'mcp');
    assert.equal(firstFrame.toolCall.name, 'mcp__custom_my-api.v1__read_item');
    assert.deepEqual(firstFrame.toolCall.rawInput, { id: '42' });

    const followUpFrame = inspectToolCall({
      toolCallId: 'call-4',
      kind: 'read',
      status: 'completed',
    }, inspectSeen, servers, null, { hooks: true });
    assert.equal(followUpFrame.type, 'mcp');
    assert.equal(followUpFrame.toolCall.kind, 'other');

    const rawDotCall = normalizeMcpToolCall({
      toolCallId: 'call-5',
      name: 'mcp_my.server_lookup',
      title: 'mcp_my.server_lookup',
      kind: 'other',
      rawInput: { q: 'hi', toolSummary: 'Lookup' },
    }, seen, servers);
    assert.equal(rawDotCall?.name, 'mcp__my.server__lookup');
    assert.deepEqual(rawDotCall?.rawInput, { q: 'hi' });
  });
});
