'use strict';

window.createIdleWatchdogSettings = function (channel, wake) {
  var PRESETS = [0, 120, 180, 240, 300, 600];

  var strings = {
    en: {
      title: 'Stream idle timeout (anti-hang circuit breaker)',
      help: 'Interrupts a stalled turn when Antigravity emits no text, thinking, or tool updates for the chosen duration, instead of waiting for agy’s hardcoded 10-minute idle timeout. Pauses while regular tools or approval prompts are active, steps aside for turns with background subagents/workflows, ignores background daemons (IsDaemon: true), and adjusts for system sleep.',
      'select-label': 'Interrupt stalled turn after',
      warning: 'Note: completed tool results are kept—send “continue” to resume; however, cancelling an agy turn also stops background tasks or subagents running in the same session. Applies to new local Antigravity sessions.',
      options: {
        '0': 'Off (use agy default 10 min)',
        '120': '2 minutes',
        '180': '3 minutes (Recommended)',
        '240': '4 minutes',
        '300': '5 minutes',
        '600': '10 minutes',
      },
      customOption: function (sec) { return sec + ' seconds (custom)'; },
      loading: 'Loading…',
      saved: function (sec) {
        return sec === 0
          ? 'Disabled. New local Antigravity sessions will use agy’s default 10-minute timeout.'
          : 'Saved (' + sec + 's). Applies to new local Antigravity sessions.';
      },
      reset: 'Restore default (3 min)',
      resetDone: 'Restored default (3 minutes). Applies to new local Antigravity sessions.',
      retry: 'Try again',
      failed: 'The plugin did not respond.',
      synced: 'Synced changes from another window.',
    },
    'zh-CN': {
      title: '流空闲熔断（防 10 分钟假死）',
      help: '当模型回合内连续无任何正文、思考增量或工具进展达到阈值时自动中断并报错，避免死等 agy 写死的 10 分钟空闲超时。普通工具执行、权限审批与合盖休眠期间自动停表；本回合派发子代理/异步工作流时自动让位避免误杀；常驻后台服务（如 pnpm dev）会自动略过。',
      'select-label': '连续静默超过以下时间后中断当前回合',
      warning: '注意：触发中断后保留已完成的工具结果，发「继续」即可续跑；但取消操作会一并停掉同会话正在运行的后台服务或子代理。仅对新开的本机 Antigravity 会话生效。',
      options: {
        '0': '关闭（沿用 agy 默认 10 分钟）',
        '120': '2 分钟',
        '180': '3 分钟（推荐）',
        '240': '4 分钟',
        '300': '5 分钟',
        '600': '10 分钟',
      },
      customOption: function (sec) { return sec + ' 秒（自定义）'; },
      loading: '正在读取…',
      saved: function (sec) {
        return sec === 0
          ? '已关闭，新开的本机 Antigravity 会话将沿用 agy 默认 10 分钟超时。'
          : '已保存（' + sec + ' 秒），新开的本机 Antigravity 会话生效。';
      },
      reset: '恢复默认（3 分钟）',
      resetDone: '已恢复默认（3 分钟），新开的本机 Antigravity 会话生效。',
      retry: '重试',
      failed: '插件后台没有响应。',
      synced: '已同步其他窗口的修改。',
    },
  };

  var field = function (name) { return document.getElementById('idle-watchdog-' + name); };
  var rowEl = field('row');
  var selectEl = field('select');
  var actionsEl = field('actions');
  var resetEl = field('reset');
  var retryEl = field('retry');
  var statusEl = field('status');
  var labels = strings.en;

  var saved = 180;
  var desired = 180;
  var loaded = false;
  var pending;
  var message;

  function renderOptions() {
    var values = PRESETS.slice();
    if (loaded && values.indexOf(desired) === -1) values.push(desired);
    selectEl.replaceChildren();
    for (var i = 0; i < values.length; i += 1) {
      var val = values[i];
      var opt = document.createElement('option');
      opt.value = String(val);
      opt.textContent = labels.options[String(val)] || labels.customOption(val);
      selectEl.appendChild(opt);
    }
    selectEl.value = String(loaded ? desired : saved);
  }

  function render() {
    var canResetError = !loaded && !!(message && message.error && !message.key);
    rowEl.hidden = !loaded;
    renderOptions();
    selectEl.disabled = !loaded || !!pending;

    resetEl.hidden = !!pending || !canResetError;
    resetEl.disabled = !!pending;
    retryEl.hidden = !!pending || loaded || !message;
    actionsEl.hidden = resetEl.hidden && retryEl.hidden;

    var showLoading = !loaded && !!pending && !message;
    statusEl.hidden = !message && !showLoading;
    statusEl.dataset.tone = message && message.error ? 'error' : '';
    if (message) {
      if (message.key === 'saved') statusEl.textContent = labels.saved(saved);
      else statusEl.textContent = labels[message.key] || message.error;
    } else {
      statusEl.textContent = showLoading ? labels.loading : '';
    }
  }

  function applyResult(result, action) {
    saved = result.timeoutSeconds;
    desired = saved;
    loaded = true;
    if (action === 'save') message = { key: 'saved' };
    else if (action === 'reset') message = { key: 'resetDone' };
    else if (action === 'external') message = { key: 'synced' };
    else message = undefined;
  }

  function settle(result) {
    var action = pending.action;
    clearInterval(pending.resend);
    clearTimeout(pending.deadline);
    pending = undefined;
    if (result && typeof result.timeoutSeconds === 'number') {
      applyResult(result, action);
    } else {
      desired = saved;
      message = result && result.error ? { error: result.error } : { key: 'failed', error: true };
    }
    render();
  }

  function request(action, params) {
    if (pending) return;
    var state = { action: action, reqId: 'w' + crypto.randomUUID() };
    pending = state;
    message = undefined;
    render();
    if (!channel) return settle(null);
    state.deadline = setTimeout(function () { settle(null); }, 20000);
    var send = function () {
      channel.postMessage({
        type: 'idle-watchdog-request',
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
          && data.type === 'idle-watchdog-result'
          && data.result
          && data.result.changed
          && typeof data.result.timeoutSeconds === 'number'
        ) {
          applyResult(data.result, 'external');
          render();
        }
        return;
      }
      if (data.type === 'idle-watchdog-ack') clearInterval(pending.resend);
      if (data.type === 'idle-watchdog-result') settle(data.result);
    });
  }

  selectEl.addEventListener('change', function () {
    if (!loaded || pending) {
      render();
      return;
    }
    var next = Number(selectEl.value);
    if (!Number.isInteger(next)) {
      render();
      return;
    }
    desired = next;
    request('save', { timeoutSeconds: desired });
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
    var ids = ['title', 'help', 'select-label', 'warning', 'reset', 'retry'];
    for (var i = 0; i < ids.length; i += 1) {
      field(ids[i]).textContent = labels[ids[i]];
    }
    render();
  };
};
