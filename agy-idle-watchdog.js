'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { isObject, isSessionOpen } = require('./agy-mcp.js');

/**
 * Antigravity explicitly marks background support processes and standing crons with `IsDaemon: true`.
 * Relying strictly on this explicit signal avoids misclassifying finite shell commands as daemons.
 */
function isDaemonToolPayload(payload) {
  if (!isObject(payload)) return false;
  const input = isObject(payload.rawInput) ? payload.rawInput : isObject(payload.args) ? payload.args : null;
  return isObject(input) && input.IsDaemon === true;
}

const DEFAULT_TIMEOUT_SECONDS = 180;
const MIN_TIMEOUT_SECONDS = 30;
const MAX_TIMEOUT_SECONDS = 3600;
const DEFAULT_SLICE_MS = 15_000;
const DEFAULT_SUSPEND_GAP_MS = 15_000;

const MAX_TRACKED_SESSIONS = 64;
const MAX_PENDING_PROMPTS = 64;
const MAX_PENDING_PERMISSIONS = 256;
const MAX_DAEMON_IDS = 512;
const MAX_TIMED_OUT_PROMPTS = 256;

const TERMINAL_TOOL_STATUSES = new Set(['completed', 'failed', 'cancelled', 'rejected']);
const ACTIVE_STREAM_UPDATES = new Set(['agent_message_chunk', 'agent_thought_chunk', 'plan']);
// Tools that return immediately while background subagents/workflows/timers keep the turn alive without ACP events.
const ASYNC_DELEGATION_TOOLS = new Set(['invoke_subagent', 'send_message', 'run_workflow', 'schedule']);
const SUBAGENT_TOOL_CALL_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:/i;

function isAsyncDelegationToolPayload(payload) {
  if (!isObject(payload) || isDaemonToolPayload(payload)) return false;
  if (typeof payload.name === 'string' && payload.name.trim()) {
    return ASYNC_DELEGATION_TOOLS.has(payload.name.trim().toLowerCase());
  }
  if (typeof payload.title !== 'string') return false;
  const normalized = payload.title.trim().replace(/^run\s+/i, '').toLowerCase();
  return ASYNC_DELEGATION_TOOLS.has(normalized);
}

function isSubagentToolCallId(toolCallId) {
  return typeof toolCallId === 'string' && SUBAGENT_TOOL_CALL_ID_RE.test(toolCallId);
}

function boundedSet(map, key, value, max) {
  if (map.has(key)) map.delete(key);
  else if (map.size >= max) map.delete(map.keys().next().value);
  map.set(key, value);
}

function boundedAdd(set, value, max) {
  if (set.has(value)) set.delete(value);
  else if (set.size >= max) set.delete(set.values().next().value);
  set.add(value);
}

function collectAllowOptionIds(options) {
  const allowIds = new Set();
  if (!Array.isArray(options)) return allowIds;
  for (const option of options) {
    if (!isObject(option) || typeof option.optionId !== 'string' || !option.optionId) continue;
    if (option.kind === 'allow_once' || option.kind === 'allow_always') {
      allowIds.add(option.optionId);
    }
  }
  return allowIds;
}

function idleWatchdogSettingsPath() {
  return path.join(os.homedir(), '.config', 'cindy-antigravity', 'idle-watchdog.json');
}

function normalizeTimeoutSeconds(value) {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new Error('Expected timeoutSeconds to be an integer.');
  }
  if (value !== 0 && (value < MIN_TIMEOUT_SECONDS || value > MAX_TIMEOUT_SECONDS)) {
    throw new Error(`Expected timeoutSeconds to be 0 or between ${MIN_TIMEOUT_SECONDS} and ${MAX_TIMEOUT_SECONDS}.`);
  }
  return value;
}

function normalizeIdleWatchdogSettings(raw) {
  if (!isObject(raw)) throw new Error('Expected an idle watchdog settings object.');
  return normalizeTimeoutSeconds(raw.timeoutSeconds);
}

function readIdleWatchdogTimeoutSeconds({ fallback = false } = {}) {
  try {
    const parsed = JSON.parse(fs.readFileSync(idleWatchdogSettingsPath(), 'utf8'));
    return normalizeIdleWatchdogSettings(parsed);
  } catch (error) {
    if (error.code === 'ENOENT' || fallback) return DEFAULT_TIMEOUT_SECONDS;
    throw error;
  }
}

function idleWatchdogSettings({ action, timeoutSeconds } = {}) {
  if (action === 'list') {
    return {
      timeoutSeconds: readIdleWatchdogTimeoutSeconds({ fallback: false }),
      defaultTimeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
    };
  }
  const filePath = idleWatchdogSettingsPath();
  if (action === 'reset') {
    let existed = true;
    try {
      fs.unlinkSync(filePath);
    } catch (error) {
      if (error.code === 'ENOENT') existed = false;
      else throw error;
    }
    return {
      timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
      defaultTimeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
      changed: existed,
    };
  }
  if (action !== 'save') throw new Error('Unknown idle watchdog settings action.');
  const normalized = normalizeTimeoutSeconds(timeoutSeconds);

  let prev = null;
  try {
    prev = readIdleWatchdogTimeoutSeconds({ fallback: false });
  } catch {
    prev = null;
  }

  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporary = filePath + '.' + randomUUID();
  try {
    fs.writeFileSync(temporary, JSON.stringify({ timeoutSeconds: normalized }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, filePath);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  return {
    timeoutSeconds: normalized,
    defaultTimeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
    changed: prev !== normalized,
  };
}

function resolveIdleTimeoutMs({ env = process.env, readConfig = readIdleWatchdogTimeoutSeconds, onError } = {}) {
  if (env.AGY_ACP_DISABLE_IDLE_WATCHDOG === '1') return 0;
  const override = env.AGY_ACP_IDLE_TIMEOUT_MS;
  if (typeof override === 'string' && override.trim() !== '') {
    const parsed = Number(override.trim());
    if (Number.isInteger(parsed) && parsed >= 0) return parsed;
    if (onError) onError(new Error(`Ignoring invalid AGY_ACP_IDLE_TIMEOUT_MS=${override}`));
  }
  try {
    return readConfig({ fallback: false }) * 1000;
  } catch (error) {
    if (onError) onError(error);
    return DEFAULT_TIMEOUT_SECONDS * 1000;
  }
}

function formatIdleTimeoutMessage(timeoutMs) {
  const seconds = Math.max(1, Math.round(timeoutMs / 1000));
  return `Antigravity 响应已静默超过 ${seconds} 秒，已自动中断当前回合防止卡死。已完成的工具结果均保留，直接发送「继续」即可续跑。`;
}

function createStreamIdleWatchdog({
  timeoutMs = DEFAULT_TIMEOUT_SECONDS * 1000,
  sliceMs = DEFAULT_SLICE_MS,
  suspendGapMs = DEFAULT_SUSPEND_GAP_MS,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  onTimeout,
  log,
} = {}) {
  const enabled = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0;
  const effectiveSliceMs = Math.max(10, Math.min(sliceMs, timeoutMs || sliceMs));
  const effectiveSuspendGapMs = Math.max(10, suspendGapMs);

  const pendingPrompts = new Map();
  const pendingOpens = new Map();
  const pendingPermissions = new Map();
  const timedOutPromptIds = new Set();
  const sessions = new Map();
  let closed = false;

  const disarm = (state) => {
    if (!state) return;
    if (state.timer !== null) {
      clearTimer(state.timer);
      state.timer = null;
    }
    state.remainingMs = 0;
    state.sliceStartedAt = 0;
    state.expectedSliceMs = 0;
  };

  const getSession = (sessionId, create = false) => {
    let state = sessions.get(sessionId);
    if (!state && create) {
      if (sessions.size >= MAX_TRACKED_SESSIONS) {
        const oldestKey = sessions.keys().next().value;
        resetSession(oldestKey);
      }
      state = {
        activePromptIds: new Set(),
        openTools: new Set(),
        daemonToolIds: new Set(),
        pendingAsyncDelegationToolIds: new Set(),
        hasAsyncDelegation: false,
        pendingPermissions: new Set(),
        timer: null,
        remainingMs: 0,
        sliceStartedAt: 0,
        expectedSliceMs: 0,
      };
      sessions.set(sessionId, state);
    }
    return state;
  };

  const clearTurnWork = (sessionId, state) => {
    if (!state) return;
    disarm(state);
    for (const reqId of state.activePromptIds) {
      pendingPrompts.delete(reqId);
    }
    state.activePromptIds.clear();
    state.openTools.clear();
    state.pendingAsyncDelegationToolIds.clear();
    state.hasAsyncDelegation = false;
    for (const permId of state.pendingPermissions) {
      pendingPermissions.delete(permId);
    }
    state.pendingPermissions.clear();
  };

  const resetSession = (sessionId) => {
    const state = sessions.get(sessionId);
    if (state) {
      clearTurnWork(sessionId, state);
      sessions.delete(sessionId);
    }
    for (const [reqId, sid] of pendingPrompts) {
      if (sid === sessionId) pendingPrompts.delete(reqId);
    }
    for (const [permId, perm] of pendingPermissions) {
      if (perm.sessionId === sessionId) pendingPermissions.delete(permId);
    }
  };

  const shouldRun = (state) => (
    enabled
    && !closed
    && !!state
    && state.activePromptIds.size > 0
    && !state.hasAsyncDelegation
    && state.openTools.size === 0
    && state.pendingPermissions.size === 0
  );

  const trip = (sessionId, state) => {
    if (!shouldRun(state)) return;
    const promptIds = [...state.activePromptIds];
    clearTurnWork(sessionId, state);
    for (const promptId of promptIds) {
      boundedAdd(timedOutPromptIds, promptId, MAX_TIMED_OUT_PROMPTS);
    }
    const message = formatIdleTimeoutMessage(timeoutMs);
    if (log) {
      log(`[agy-acp] Stream idle watchdog tripped for session ${sessionId} after ${timeoutMs}ms; cancelling turn.`);
    }
    if (onTimeout) {
      onTimeout({ sessionId, promptIds, timeoutMs, message });
    }
  };

  const scheduleSlice = (sessionId, state) => {
    if (!shouldRun(state)) {
      disarm(state);
      return;
    }
    const slice = Math.max(1, Math.min(state.remainingMs, effectiveSliceMs));
    state.expectedSliceMs = slice;
    state.sliceStartedAt = now();
    const timer = setTimer(() => {
      if (state.timer !== timer) return;
      state.timer = null;
      if (!shouldRun(state)) {
        disarm(state);
        return;
      }
      const elapsed = Math.max(0, now() - state.sliceStartedAt);
      if (elapsed > state.expectedSliceMs + effectiveSuspendGapMs) {
        if (log) {
          log(`[agy-acp] Stream idle watchdog skipped a suspended slice (${elapsed}ms > ${state.expectedSliceMs}ms); resetting window.`);
        }
        state.remainingMs = timeoutMs;
        scheduleSlice(sessionId, state);
        return;
      }
      state.remainingMs -= elapsed;
      if (state.remainingMs > 0) {
        scheduleSlice(sessionId, state);
        return;
      }
      trip(sessionId, state);
    }, slice);
    if (timer && typeof timer.unref === 'function') timer.unref();
    state.timer = timer;
  };

  const arm = (sessionId, state) => {
    disarm(state);
    if (!shouldRun(state)) return;
    state.remainingMs = timeoutMs;
    scheduleSlice(sessionId, state);
  };

  const trackPrompt = (requestId, sessionId) => {
    if (pendingPrompts.has(requestId)) {
      const prevSid = pendingPrompts.get(requestId);
      const prevState = sessions.get(prevSid);
      prevState?.activePromptIds.delete(requestId);
      pendingPrompts.delete(requestId);
      if (prevState && prevState.activePromptIds.size === 0) clearTurnWork(prevSid, prevState);
    } else if (pendingPrompts.size >= MAX_PENDING_PROMPTS) {
      const [oldestId, oldestSid] = pendingPrompts.entries().next().value;
      pendingPrompts.delete(oldestId);
      const oldestState = sessions.get(oldestSid);
      oldestState?.activePromptIds.delete(oldestId);
      if (oldestState && oldestState.activePromptIds.size === 0) clearTurnWork(oldestSid, oldestState);
    }
    const state = getSession(sessionId, true);
    pendingPrompts.set(requestId, sessionId);
    state.activePromptIds.add(requestId);
    arm(sessionId, state);
  };

  const handlePermissionReply = (message) => {
    const perm = pendingPermissions.get(message.id);
    if (!perm) return;
    pendingPermissions.delete(message.id);
    const state = sessions.get(perm.sessionId);
    if (!state) return;
    state.pendingPermissions.delete(message.id);

    const outcome = isObject(message.result?.outcome) ? message.result.outcome : null;
    const approved = message.error === undefined
      && outcome?.outcome === 'selected'
      && typeof outcome.optionId === 'string'
      && perm.allowOptionIds.has(outcome.optionId);
    if (!approved && perm.toolCallId) {
      state.openTools.delete(perm.toolCallId);
      state.daemonToolIds.delete(perm.toolCallId);
      state.pendingAsyncDelegationToolIds.delete(perm.toolCallId);
    }
    if (shouldRun(state)) arm(perm.sessionId, state);
  };

  const trackClientMessage = (request) => {
    if (!enabled || closed || !isObject(request)) return;
    if (request.method === undefined) {
      if (request.id !== undefined && pendingPermissions.has(request.id)) {
        handlePermissionReply(request);
      }
      return;
    }
    if (request.id !== undefined) timedOutPromptIds.delete(request.id);
    const sid = typeof request.params?.sessionId === 'string' && request.params.sessionId
      ? request.params.sessionId
      : null;
    if (isSessionOpen(request.method)) {
      if (sid) resetSession(sid);
      if (request.id !== undefined) boundedSet(pendingOpens, request.id, sid, MAX_TRACKED_SESSIONS);
      return;
    }
    if (!sid) return;
    if (request.method === 'session/prompt' && request.id !== undefined) {
      trackPrompt(request.id, sid);
    } else if (request.method === '_session/steering') {
      const state = sessions.get(sid);
      if (shouldRun(state)) arm(sid, state);
    } else if (request.method === 'session/cancel') {
      const state = sessions.get(sid);
      clearTurnWork(sid, state);
    } else if (request.method === 'session/close') {
      resetSession(sid);
    }
  };

  const notePermissionRequest = (message) => {
    const sessionId = message.params.sessionId;
    const state = getSession(sessionId, false);
    if (!state || state.activePromptIds.size === 0) return;

    const payload = message.params.toolCall;
    const toolCallId = typeof payload?.toolCallId === 'string' && payload.toolCallId ? payload.toolCallId : null;
    if (toolCallId && isDaemonToolPayload(payload)) {
      boundedAdd(state.daemonToolIds, toolCallId, MAX_DAEMON_IDS);
      state.openTools.delete(toolCallId);
      state.pendingAsyncDelegationToolIds.delete(toolCallId);
    } else if (toolCallId) {
      if (isSubagentToolCallId(toolCallId)) {
        state.hasAsyncDelegation = true;
      } else if (isAsyncDelegationToolPayload(payload)) {
        state.pendingAsyncDelegationToolIds.add(toolCallId);
      }
    }

    if (message.id !== undefined) {
      if (pendingPermissions.has(message.id)) {
        const prevPerm = pendingPermissions.get(message.id);
        sessions.get(prevPerm.sessionId)?.pendingPermissions.delete(message.id);
        pendingPermissions.delete(message.id);
      } else if (pendingPermissions.size >= MAX_PENDING_PERMISSIONS) {
        const [oldestPermId, oldestPerm] = pendingPermissions.entries().next().value;
        pendingPermissions.delete(oldestPermId);
        const oldestState = sessions.get(oldestPerm.sessionId);
        oldestState?.pendingPermissions.delete(oldestPermId);
        if (shouldRun(oldestState)) arm(oldestPerm.sessionId, oldestState);
      }
      pendingPermissions.set(
        message.id,
        { sessionId, toolCallId, allowOptionIds: collectAllowOptionIds(message.params.options) },
      );
      state.pendingPermissions.add(message.id);
    }
    disarm(state);
  };

  const noteToolUpdate = (sessionId, payload) => {
    const state = getSession(sessionId, false);
    if (!state) return;

    const toolCallId = typeof payload?.toolCallId === 'string' && payload.toolCallId ? payload.toolCallId : null;
    const status = typeof payload?.status === 'string' ? payload.status : undefined;
    const isTerminal = status !== undefined && TERMINAL_TOOL_STATUSES.has(status);

    if (!toolCallId) {
      if (shouldRun(state)) arm(sessionId, state);
      return;
    }

    const explicitDaemon = isDaemonToolPayload(payload);
    const knownDaemon = state.daemonToolIds.has(toolCallId);
    if (explicitDaemon || knownDaemon) {
      const wasOpen = state.openTools.delete(toolCallId);
      state.pendingAsyncDelegationToolIds.delete(toolCallId);
      if (isTerminal) {
        state.daemonToolIds.delete(toolCallId);
        if ((!knownDaemon || wasOpen) && shouldRun(state)) arm(sessionId, state);
      } else {
        boundedAdd(state.daemonToolIds, toolCallId, MAX_DAEMON_IDS);
        // Only the initial daemon launch (or a placeholder promoted to daemon) proves the model just emitted a tool call;
        // subsequent background log/status updates must not keep a stalled turn alive.
        if ((!knownDaemon || wasOpen) && shouldRun(state)) arm(sessionId, state);
      }
      return;
    }

    if (state.activePromptIds.size === 0) return;

    // Native update_steps is an in-memory UI checklist update whose follow-up frames may be
    // replaced with `plan` or dropped upstream; never let a placeholder frame pin openTools.
    if (typeof payload?.name === 'string' && payload.name.trim().toLowerCase() === 'update_steps') {
      state.openTools.delete(toolCallId);
      if (shouldRun(state)) arm(sessionId, state);
      return;
    }

    if (isSubagentToolCallId(toolCallId)) {
      state.hasAsyncDelegation = true;
    }

    const isAsyncDelegation = state.pendingAsyncDelegationToolIds.has(toolCallId)
      || isAsyncDelegationToolPayload(payload);

    if (isTerminal) {
      state.openTools.delete(toolCallId);
      state.pendingAsyncDelegationToolIds.delete(toolCallId);
      if (status === 'completed' && isAsyncDelegation) {
        state.hasAsyncDelegation = true;
      }
      if (shouldRun(state)) arm(sessionId, state);
      else disarm(state);
      return;
    }

    if (isAsyncDelegation) {
      state.pendingAsyncDelegationToolIds.add(toolCallId);
    }
    state.openTools.add(toolCallId);
    disarm(state);
  };

  const shouldDropTimedOutMessage = (message) => {
    if (!enabled || closed || !isObject(message)) return false;
    if (message.method === undefined && message.id !== undefined && timedOutPromptIds.has(message.id)) {
      timedOutPromptIds.delete(message.id);
      return true;
    }
    return false;
  };

  const transformAgentMessage = (message, rawLine) => {
    if (rawLine === null) return null;
    if (!enabled || closed || !isObject(message)) return rawLine;

    if (shouldDropTimedOutMessage(message)) return null;

    if (message.method === 'session/request_permission' && typeof message.params?.sessionId === 'string') {
      notePermissionRequest(message);
      return rawLine;
    }

    if (message.method === 'session/update' && typeof message.params?.sessionId === 'string') {
      const sessionId = message.params.sessionId;
      const update = message.params.update;
      const kind = update?.sessionUpdate;
      if (kind === 'tool_call' || kind === 'tool_call_update') {
        noteToolUpdate(sessionId, update);
      } else if (ACTIVE_STREAM_UPDATES.has(kind)) {
        const state = sessions.get(sessionId);
        if (shouldRun(state)) arm(sessionId, state);
      }
      return rawLine;
    }

    if (message.method === undefined && message.id !== undefined) {
      if (pendingOpens.has(message.id)) {
        const reqSid = pendingOpens.get(message.id);
        pendingOpens.delete(message.id);
        const resultSid = typeof message.result?.sessionId === 'string' && message.result.sessionId
          ? message.result.sessionId
          : null;
        if (message.error === undefined && resultSid && resultSid !== reqSid) resetSession(resultSid);
        return rawLine;
      }

      if (pendingPrompts.has(message.id)) {
        const sessionId = pendingPrompts.get(message.id);
        pendingPrompts.delete(message.id);
        const state = sessions.get(sessionId);
        if (!state) return rawLine;
        state.activePromptIds.delete(message.id);
        if (state.activePromptIds.size === 0) {
          clearTurnWork(sessionId, state);
        }
      }
    }

    return rawLine;
  };

  const forgetTimedOutIds = (ids = []) => {
    for (const id of ids) timedOutPromptIds.delete(id);
  };

  const close = () => {
    if (closed) return;
    closed = true;
    for (const state of sessions.values()) disarm(state);
    sessions.clear();
    pendingPrompts.clear();
    pendingOpens.clear();
    pendingPermissions.clear();
    timedOutPromptIds.clear();
  };

  return {
    enabled,
    timeoutMs: enabled ? timeoutMs : 0,
    trackClientMessage,
    shouldDropTimedOutMessage,
    forgetTimedOutIds,
    transformAgentMessage,
    close,
  };
}

module.exports = {
  DEFAULT_TIMEOUT_SECONDS,
  MIN_TIMEOUT_SECONDS,
  MAX_TIMEOUT_SECONDS,
  DEFAULT_SLICE_MS,
  DEFAULT_SUSPEND_GAP_MS,
  isDaemonToolPayload,
  isAsyncDelegationToolPayload,
  isSubagentToolCallId,
  idleWatchdogSettingsPath,
  readIdleWatchdogTimeoutSeconds,
  idleWatchdogSettings,
  resolveIdleTimeoutMs,
  formatIdleTimeoutMessage,
  createStreamIdleWatchdog,
};
