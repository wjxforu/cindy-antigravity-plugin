'use strict';

const { isObject, isSessionOpen } = require('./agy-mcp.js');

const MAX_TRACKED_SESSIONS = 64;
const MAX_PENDING_PROMPTS = 64;
const MAX_SETTLED_IDS = 512;
const MAX_PENDING_PERMISSIONS = 256;

const TERMINAL_TOOL_STATUSES = new Set(['completed', 'failed', 'cancelled', 'rejected']);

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

/**
 * Antigravity explicitly marks background support processes and standing crons with `IsDaemon: true`.
 * Relying strictly on this explicit signal avoids misclassifying finite shell commands as daemons.
 */
function isDaemonToolPayload(payload) {
  if (!isObject(payload)) return false;
  const input = isObject(payload.rawInput) ? payload.rawInput : isObject(payload.args) ? payload.args : null;
  return isObject(input) && input.IsDaemon === true;
}

function payloadHasContent(payload) {
  if (!isObject(payload)) return false;
  if (Array.isArray(payload.content) && payload.content.length > 0) return true;
  if (payload.rawOutput !== undefined && payload.rawOutput !== null && payload.rawOutput !== '') return true;
  return false;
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

function createDaemonToolSettler({ disabled = false } = {}) {
  const pendingPrompts = new Map();
  const pendingOpens = new Map();
  const pendingPermissions = new Map();
  const sessions = new Map();

  const getSession = (sessionId, create = false) => {
    let state = sessions.get(sessionId);
    if (!state && create) {
      state = { activePromptIds: new Set(), daemonHints: new Map(), open: new Map(), settled: new Set() };
      boundedSet(sessions, sessionId, state, MAX_TRACKED_SESSIONS);
    }
    return state;
  };

  const resetSession = (sessionId) => {
    sessions.delete(sessionId);
    for (const [reqId, sid] of pendingPrompts) {
      if (sid === sessionId) pendingPrompts.delete(reqId);
    }
    for (const [permId, perm] of pendingPermissions) {
      if (perm.sessionId === sessionId) pendingPermissions.delete(permId);
    }
  };

  const trackPrompt = (requestId, sessionId) => {
    if (pendingPrompts.has(requestId)) {
      const prevSid = pendingPrompts.get(requestId);
      sessions.get(prevSid)?.activePromptIds.delete(requestId);
      pendingPrompts.delete(requestId);
    } else if (pendingPrompts.size >= MAX_PENDING_PROMPTS) {
      const [oldestId, oldestSid] = pendingPrompts.entries().next().value;
      pendingPrompts.delete(oldestId);
      sessions.get(oldestSid)?.activePromptIds.delete(oldestId);
    }
    const state = getSession(sessionId, true);
    pendingPrompts.set(requestId, sessionId);
    state.activePromptIds.add(requestId);
  };

  const handlePermissionReply = (message) => {
    const perm = pendingPermissions.get(message.id);
    if (!perm) return;
    pendingPermissions.delete(message.id);
    const outcome = isObject(message.result?.outcome) ? message.result.outcome : null;
    const approved = message.error === undefined
      && outcome?.outcome === 'selected'
      && typeof outcome.optionId === 'string'
      && perm.allowOptionIds.has(outcome.optionId);
    if (!approved) {
      const state = sessions.get(perm.sessionId);
      state?.daemonHints.delete(perm.toolCallId);
      state?.open.delete(perm.toolCallId);
    }
  };

  /** Called only when a client message is committed to agy (after local validation / queueing). */
  const trackClientMessage = (request) => {
    if (disabled || !isObject(request)) return;
    if (request.method === undefined) {
      if (request.id !== undefined && pendingPermissions.has(request.id)) {
        handlePermissionReply(request);
      }
      return;
    }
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
    } else if (request.method === 'session/close') {
      resetSession(sid);
    }
  };

  const notePermissionRequest = (message) => {
    const sessionId = message.params.sessionId;
    const payload = message.params.toolCall;
    const toolCallId = typeof payload?.toolCallId === 'string' && payload.toolCallId ? payload.toolCallId : null;
    if (!toolCallId) return;
    const state = getSession(sessionId, false);
    if (!state || state.activePromptIds.size === 0) return;

    const existingHint = state.daemonHints.get(toolCallId);
    const existingOpen = state.open.get(toolCallId);
    if (!existingHint && !existingOpen && !isDaemonToolPayload(payload)) return;

    const hasContent = payloadHasContent(payload) || existingHint?.hasContent === true || existingOpen?.hasContent === true;
    if (existingOpen) existingOpen.hasContent = hasContent;
    else state.daemonHints.set(toolCallId, { hasContent });

    if (message.id !== undefined) {
      boundedSet(
        pendingPermissions,
        message.id,
        { sessionId, toolCallId, allowOptionIds: collectAllowOptionIds(message.params.options) },
        MAX_PENDING_PERMISSIONS,
      );
    }
  };

  const noteToolUpdate = (sessionId, payload) => {
    const toolCallId = typeof payload?.toolCallId === 'string' && payload.toolCallId ? payload.toolCallId : null;
    if (!toolCallId) return null;
    const state = getSession(sessionId, false);
    if (state?.settled.has(toolCallId)) {
      return { drop: true };
    }
    const status = payload.status;
    if (typeof status === 'string' && TERMINAL_TOOL_STATUSES.has(status)) {
      state?.open.delete(toolCallId);
      state?.daemonHints.delete(toolCallId);
      return null;
    }
    if (!state || state.activePromptIds.size === 0) {
      return null;
    }
    const hasContent = payloadHasContent(payload);
    const existingOpen = state.open.get(toolCallId);
    if (existingOpen) {
      if (hasContent) existingOpen.hasContent = true;
      return null;
    }
    if (status === 'in_progress') {
      const hint = state.daemonHints.get(toolCallId);
      if (hint || isDaemonToolPayload(payload)) {
        state.daemonHints.delete(toolCallId);
        state.open.set(toolCallId, { hasContent: hasContent || hint?.hasContent === true });
      }
      return null;
    }
    if (status === undefined || status === 'pending') {
      const existingHint = state.daemonHints.get(toolCallId);
      if (existingHint) {
        if (hasContent) existingHint.hasContent = true;
      } else if (isDaemonToolPayload(payload)) {
        state.daemonHints.set(toolCallId, { hasContent });
      }
    }
    return null;
  };

  const transformAgentMessage = (message, rawLine) => {
    if (disabled || !isObject(message)) return rawLine;

    if (message.method === 'session/request_permission' && typeof message.params?.sessionId === 'string') {
      notePermissionRequest(message);
      return rawLine;
    }

    if (message.method === 'session/update' && typeof message.params?.sessionId === 'string') {
      const update = message.params.update;
      if (update?.sessionUpdate === 'tool_call' || update?.sessionUpdate === 'tool_call_update') {
        const res = noteToolUpdate(message.params.sessionId, update);
        if (res?.drop) return null;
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
        if (state.activePromptIds.size > 0) return rawLine;

        state.daemonHints.clear();
        if (state.open.size === 0) return rawLine;

        if (message.error !== undefined || message.result?.stopReason !== 'end_turn') {
          state.open.clear();
          return rawLine;
        }

        const prefixLines = [];
        for (const [toolCallId, info] of state.open) {
          boundedAdd(state.settled, toolCallId, MAX_SETTLED_IDS);
          const update = {
            sessionUpdate: 'tool_call_update',
            toolCallId,
            status: 'completed',
          };
          if (!info.hasContent) {
            update.content = [{
              type: 'content',
              content: { type: 'text', text: 'Running in background (daemon).' },
            }];
          }
          prefixLines.push(JSON.stringify({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId, update },
          }) + '\n');
        }
        state.open.clear();
        return prefixLines.join('') + rawLine;
      }
    }

    return rawLine;
  };

  const abandonPrompts = (sessionId, promptIds = []) => {
    if (disabled || typeof sessionId !== 'string' || !sessionId) return;
    const state = sessions.get(sessionId);
    if (!state) return;
    for (const reqId of promptIds) {
      pendingPrompts.delete(reqId);
      state.activePromptIds.delete(reqId);
    }
    if (state.activePromptIds.size === 0) {
      state.daemonHints.clear();
      state.open.clear();
    }
  };

  return {
    enabled: !disabled,
    trackClientMessage,
    transformAgentMessage,
    abandonPrompts,
  };
}

module.exports = {
  createDaemonToolSettler,
  isDaemonToolPayload,
};
