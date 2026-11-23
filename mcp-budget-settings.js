'use strict';

window.createMcpBudgetSettings = function (channel, wake) {
  var strings = {
    en: {
      title: 'MCP tool filter',
      help: 'Temporarily trims Cindy’s built-in MCP declarations before Antigravity fixes its 20k-token budget drop (antigravity-cli#1530). Custom MCPs and Claude / Codex are untouched.',
      loading: 'Loading…',
      unknown: 'Could not verify',
      summary: function (enabled, total, kb, recommended, over) {
        var line = enabled + ' / ' + total + ' built-in servers enabled · ~' + kb + ' KB (recommended ≤ ' + recommended + ' KB)';
        return over ? line + ' — over budget; skill-heavy projects may drop large tools' : line;
      },
      'hide-rare-label': function (count, extraKb) {
        return 'Hide ' + count + ' low-frequency publish/review/routing tools in cindy (saves ~' + extraKb + ' KB; keeps daily plugin calls and local forge)';
      },
      save: 'Save',
      reset: 'Restore defaults',
      retry: 'Try again',
      refresh: 'Reload settings',
      draft: 'Unsaved changes',
      failed: 'The plugin did not respond.',
      saved: 'Saved. New Antigravity sessions will use this filter.',
      resetDone: 'Restored defaults. New Antigravity sessions will use this filter.',
      synced: 'Synced changes from another window.',
      stale: 'MCP filter settings changed in another window.',
    },
    'zh-CN': {
      title: 'MCP 工具过滤',
      help: '在 Antigravity 修复 20k token 预算静默裁剪（antigravity-cli#1530）前，对 Cindy 内置服务做按需过滤与描述精简。自定义 MCP 及 Claude / Codex 不受影响。',
      loading: '正在读取…',
      unknown: '暂时无法确认',
      summary: function (enabled, total, kb, recommended, over) {
        var line = '已启用 ' + enabled + ' / ' + total + ' 个内置服务 · 预估 ~' + kb + ' KB（建议 ≤ ' + recommended + ' KB）';
        return over ? line + ' — 超出建议预算，技能多的项目可能会裁剪大工具' : line;
      },
      'hide-rare-label': function (count, extraKb) {
        return '隐藏 cindy 中 ' + count + ' 个低频发布 / 投稿审核 / 模型辅助工具（省 ~' + extraKb + ' KB，保留日常插件调用与本地打包安装）';
      },
      save: '保存',
      reset: '恢复默认',
      retry: '重试',
      refresh: '重新加载配置',
      draft: '有未保存的修改',
      failed: '插件后台没有响应。',
      saved: '已保存，新开 Antigravity 会话生效。',
      resetDone: '已恢复默认，新开 Antigravity 会话生效。',
      synced: '已同步其他窗口的修改。',
      stale: 'MCP 过滤配置已在其他窗口修改。',
    },
  };

  var field = function (name) { return document.getElementById('mcp-budget-' + name); };
  var listEl = field('list');
  var hideRareRowEl = field('hide-rare-row');
  var hideRareEl = field('hide-rare');
  var summaryEl = field('summary');
  var statusEl = field('status');
  var locale = 'en';
  var labels = strings.en;

  var meta;
  var saved;
  var draftDisabled = new Set();
  var draftHideRare = true;
  var loaded = false;
  var stale = false;
  var pending;
  var message;
  var checkboxes = new Map();

  function sameDisabled(a, b) {
    if (a.size !== b.length) return false;
    for (var i = 0; i < b.length; i += 1) {
      if (!a.has(b[i])) return false;
    }
    return true;
  }

  function defaultDisabled() {
    var out = [];
    if (!meta) return out;
    for (var i = 0; i < meta.servers.length; i += 1) {
      if (!meta.servers[i].defaultEnabled) out.push(meta.servers[i].name);
    }
    return out;
  }

  function estimateKb() {
    if (!meta) return 0;
    var total = 0;
    for (var i = 0; i < meta.servers.length; i += 1) {
      var s = meta.servers[i];
      if (!draftDisabled.has(s.name)) total += s.compactKb;
    }
    if (!draftDisabled.has('cindy') && !draftHideRare) total += meta.rareCindyToolsExtraKb;
    return Math.round(total * 10) / 10;
  }

  function renderServerList() {
    if (!meta) return;
    while (listEl.firstChild) listEl.removeChild(listEl.firstChild);
    checkboxes.clear();
    var isZh = locale === 'zh-CN';
    for (var i = 0; i < meta.servers.length; i += 1) {
      var server = meta.servers[i];
      var item = document.createElement('label');
      item.className = 'mcp-item';

      var cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = !draftDisabled.has(server.name);
      cb.disabled = !loaded || !!pending;
      (function (name, input) {
        input.addEventListener('change', function () {
          if (input.checked) draftDisabled.delete(name);
          else draftDisabled.add(name);
          render();
        });
      })(server.name, cb);
      checkboxes.set(server.name, cb);

      var body = document.createElement('span');
      body.className = 'mcp-item-body';

      var head = document.createElement('span');
      head.className = 'mcp-item-head';
      var title = document.createElement('span');
      title.className = 'mcp-item-title';
      title.textContent = isZh ? server.labelZh : server.labelEn;
      var tag = document.createElement('span');
      tag.className = 'mono mcp-item-meta';
      tag.textContent = server.name + ' · ~' + server.compactKb + ' KB';
      head.appendChild(title);
      head.appendChild(tag);

      var hint = document.createElement('span');
      hint.className = 'mcp-item-hint';
      hint.textContent = isZh ? server.hintZh : server.hintEn;

      body.appendChild(head);
      body.appendChild(hint);
      item.appendChild(cb);
      item.appendChild(body);
      listEl.appendChild(item);
    }
  }

  function isDirty() {
    return loaded && (draftHideRare !== saved.hideRareCindyTools || !sameDisabled(draftDisabled, saved.disabledServers));
  }

  function render() {
    var dirty = isDirty();
    var draftIsDefault = loaded && draftHideRare === true && sameDisabled(draftDisabled, defaultDisabled());
    var canResetError = !loaded && !!(message && message.error && !message.key);

    hideRareRowEl.hidden = !loaded;
    hideRareEl.checked = draftHideRare;
    hideRareEl.disabled = !loaded || !!pending;
    checkboxes.forEach(function (cb, name) {
      cb.checked = !draftDisabled.has(name);
      cb.disabled = !loaded || !!pending;
    });

    field('save').disabled = !loaded || !!pending || !dirty;
    field('reset').disabled = !!pending || (loaded ? (saved && saved.isDefault && draftIsDefault) : !canResetError);
    field('draft').hidden = !dirty;

    if (loaded && meta) {
      var enabledCount = meta.servers.length - draftDisabled.size;
      var kb = estimateKb();
      var over = kb > meta.recommendedBudgetKb;
      summaryEl.textContent = labels.summary(enabledCount, meta.servers.length, kb, meta.recommendedBudgetKb, over);
      summaryEl.dataset.tone = over ? 'warning' : '';
      field('hide-rare-label').textContent = labels['hide-rare-label'](meta.rareCindyToolsCount, meta.rareCindyToolsExtraKb);
    } else {
      summaryEl.textContent = pending ? labels.loading : labels.unknown;
      summaryEl.dataset.tone = '';
    }

    field('retry').hidden = !!pending || (!stale && (loaded || !message));
    field('retry').textContent = loaded ? labels.refresh : labels.retry;
    statusEl.hidden = !message;
    statusEl.dataset.tone = message && message.error ? 'error' : '';
    statusEl.textContent = message ? labels[message.key] || message.error : '';
  }

  function applyResult(result, action) {
    meta = {
      servers: result.servers,
      rareCindyToolsCount: result.rareCindyToolsCount,
      rareCindyToolsExtraKb: result.rareCindyToolsExtraKb,
      recommendedBudgetKb: result.recommendedBudgetKb,
    };
    saved = {
      disabledServers: result.disabledServers,
      hideRareCindyTools: result.hideRareCindyTools,
      isDefault: result.isDefault,
    };
    draftDisabled = new Set(result.disabledServers);
    draftHideRare = result.hideRareCindyTools;
    loaded = true;
    stale = false;
    if (action === 'save') message = { key: 'saved' };
    else if (action === 'reset') message = { key: 'resetDone' };
    else if (action === 'external') message = { key: 'synced' };
    else message = undefined;
    renderServerList();
  }

  function settle(result) {
    var action = pending.action;
    clearInterval(pending.resend);
    clearTimeout(pending.deadline);
    pending = undefined;
    if (result && Array.isArray(result.servers) && Array.isArray(result.disabledServers)) {
      applyResult(result, action);
    } else {
      message = result && result.error ? { error: result.error } : { key: 'failed', error: true };
    }
    render();
  }

  function request(action, params) {
    if (pending) return;
    var state = { action: action, reqId: 'm' + crypto.randomUUID() };
    pending = state;
    message = undefined;
    render();
    if (!channel) return settle(null);
    state.deadline = setTimeout(function () { settle(null); }, 20000);
    var send = function () {
      channel.postMessage({
        type: 'mcp-budget-request',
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
          && data.type === 'mcp-budget-result'
          && data.result
          && data.result.changed
          && Array.isArray(data.result.servers)
          && Array.isArray(data.result.disabledServers)
        ) {
          if (isDirty()) {
            stale = true;
            message = { key: 'stale' };
          } else {
            applyResult(data.result, 'external');
          }
          render();
        }
        return;
      }
      if (data.type === 'mcp-budget-ack') clearInterval(pending.resend);
      if (data.type === 'mcp-budget-result') settle(data.result);
    });
  }

  hideRareEl.addEventListener('change', function () {
    draftHideRare = !!hideRareEl.checked;
    render();
  });

  field('form').addEventListener('submit', function (event) {
    event.preventDefault();
    if (field('save').disabled) return;
    request('save', {
      disabledServers: Array.from(draftDisabled),
      hideRareCindyTools: draftHideRare,
    });
  });

  field('reset').addEventListener('click', function () {
    if (field('reset').disabled) return;
    request('reset', {});
  });

  field('retry').addEventListener('click', function () {
    request('list', {});
  });

  request('list', {});

  return function (nextLocale) {
    locale = nextLocale === 'zh-CN' ? 'zh-CN' : 'en';
    labels = strings[locale];
    var ids = ['title', 'help', 'save', 'reset', 'draft', 'retry'];
    for (var i = 0; i < ids.length; i += 1) {
      field(ids[i]).textContent = labels[ids[i]];
    }
    renderServerList();
    render();
  };
};
