'use strict';

window.createPermissionSettings = function (channel, wake) {
  var strings = {
    en: {
      title: 'Skip tool approvals (subagent timeout workaround)',
      help: 'Workaround for agy acp timing out after 60s when forwarding subagent tool approvals (antigravity-cli#1658). Applies to local sessions only; remote workspace mode is unaffected.',
      'skip-label': 'Auto-approve all tool calls when starting Antigravity (--dangerously-skip-permissions)',
      warning: 'Note: when enabled, Cindy’s “Ask each time / Plan” tool approvals in local sessions are also bypassed. Enable only for trusted tasks.',
      loading: 'Loading…',
      enabled: 'Enabled. New local Antigravity sessions will skip tool approvals.',
      disabled: 'Disabled. New local Antigravity sessions will follow Cindy’s permission mode.',
      reset: 'Restore default (Off)',
      resetDone: 'Restored default (Off). New Antigravity sessions will use standard permissions.',
      retry: 'Try again',
      failed: 'The plugin did not respond.',
      synced: 'Synced changes from another window.',
    },
    'zh-CN': {
      title: '跳过工具审批（规避子代理超时）',
      help: '临时规避 agy acp 不转发子代理审批导致 60 秒超时的问题（antigravity-cli#1658）。仅对本机会话生效，远程工作区模式不受影响。',
      'skip-label': '启动 Antigravity 时自动放行全部工具权限（--dangerously-skip-permissions）',
      warning: '注意：开启后本机会话里 Cindy 的「逐项确认 / Plan」权限拦截会一并失效，仅建议在信任任务中开启。',
      loading: '正在读取…',
      enabled: '已开启，新开 Antigravity 会话生效。',
      disabled: '已关闭，新开 Antigravity 会话生效。',
      reset: '恢复默认（关闭）',
      resetDone: '已恢复默认（关闭），新开 Antigravity 会话生效。',
      retry: '重试',
      failed: '插件后台没有响应。',
      synced: '已同步其他窗口的修改。',
    },
  };

  var field = function (name) { return document.getElementById('permission-settings-' + name); };
  var rowEl = field('row');
  var skipEl = field('skip');
  var actionsEl = field('actions');
  var resetEl = field('reset');
  var retryEl = field('retry');
  var statusEl = field('status');
  var labels = strings.en;

  var saved = false;
  var desired = false;
  var loaded = false;
  var pending;
  var message;

  function render() {
    var canResetError = !loaded && !!(message && message.error && !message.key);
    rowEl.hidden = !loaded;
    skipEl.checked = loaded ? desired : false;
    skipEl.disabled = !loaded || !!pending;

    resetEl.hidden = !!pending || !canResetError;
    resetEl.disabled = !!pending;
    retryEl.hidden = !!pending || loaded || !message;
    actionsEl.hidden = resetEl.hidden && retryEl.hidden;

    var showLoading = !loaded && !!pending && !message;
    statusEl.hidden = !message && !showLoading;
    statusEl.dataset.tone = message && message.error ? 'error' : '';
    statusEl.textContent = message
      ? (labels[message.key] || message.error)
      : (showLoading ? labels.loading : '');
  }

  function applyResult(result, action) {
    saved = !!result.skipPermissions;
    desired = saved;
    loaded = true;
    if (action === 'save') message = { key: saved ? 'enabled' : 'disabled' };
    else if (action === 'reset') message = { key: 'resetDone' };
    else if (action === 'external') message = { key: 'synced' };
    else message = undefined;
  }

  function settle(result) {
    var action = pending.action;
    clearInterval(pending.resend);
    clearTimeout(pending.deadline);
    pending = undefined;
    if (result && typeof result.skipPermissions === 'boolean') {
      applyResult(result, action);
    } else {
      desired = loaded ? saved : false;
      message = result && result.error ? { error: result.error } : { key: 'failed', error: true };
    }
    render();
  }

  function request(action, params) {
    if (pending) return;
    var state = { action: action, reqId: 'k' + crypto.randomUUID() };
    pending = state;
    message = undefined;
    render();
    if (!channel) return settle(null);
    state.deadline = setTimeout(function () { settle(null); }, 20000);
    var send = function () {
      channel.postMessage({
        type: 'permission-settings-request',
        reqId: state.reqId,
        params: Object.assign({}, params, { action: action }),
      });
    };
    wake().then(function (wakeState) {
      if (pending !== state) return;
      if (wakeState === 'off' || wakeState === 'fused') return settle(null);
      send();
      state.resend = setInterval(send, 500);
    });
  }

  if (channel) {
    channel.addEventListener('message', function (event) {
      var data = event && event.data;
      if (!pending || !data || data.reqId !== pending.reqId) {
        if (
          !pending
          && data
          && data.type === 'permission-settings-result'
          && data.result
          && data.result.changed
          && typeof data.result.skipPermissions === 'boolean'
        ) {
          applyResult(data.result, 'external');
          render();
        }
        return;
      }
      if (data.type === 'permission-settings-ack') clearInterval(pending.resend);
      if (data.type === 'permission-settings-result') settle(data.result);
    });
  }

  skipEl.addEventListener('change', function () {
    if (!loaded || pending) {
      render();
      return;
    }
    desired = !!skipEl.checked;
    request('save', { skipPermissions: desired });
  });

  resetEl.addEventListener('click', function () {
    if (resetEl.disabled) return;
    request('reset', {});
  });

  retryEl.addEventListener('click', function () {
    request('list', {});
  });

  request('list', {});

  return function (nextLocale) {
    labels = strings[nextLocale === 'zh-CN' ? 'zh-CN' : 'en'];
    var ids = ['title', 'help', 'skip-label', 'warning', 'reset', 'retry'];
    for (var i = 0; i < ids.length; i += 1) {
      field(ids[i]).textContent = labels[ids[i]];
    }
    render();
  };
};
