'use strict';

window.createProjectSettings = function (channel, wake) {
  const strings = {
    en: {
      title: 'Project directories',
      help: 'Use a path such as .antigravity/refine-os.local.json. Linked worktrees read the main checkout. Save a blank field to disable.',
      'applied-label': 'Saved for new sessions', 'path-label': 'Path relative to the project',
      loading: 'Loading…', unknown: 'Could not verify', unset: 'Not configured', disabled: 'Off',
      draft: 'Unsaved change', save: 'Save', retry: 'Try again',
      failed: 'The plugin did not respond.', saved: 'Saved.',
      stale: 'Project settings changed in another window.',
      conflict: 'Project settings changed. Review the latest settings before trying again.',
      refresh: 'Reload settings',
    },
    'zh-CN': {
      title: '项目附加目录',
      help: '例如 .antigravity/refine-os.local.json。关联的 Git worktree 读取主项目的配置。留空并保存即可关闭。',
      'applied-label': '新会话使用的路径', 'path-label': '配置文件相对于项目的路径',
      loading: '正在读取…', unknown: '暂时无法确认', unset: '未配置', disabled: '已关闭',
      draft: '有未保存的修改', save: '保存', retry: '重试',
      failed: '插件后台没有响应。', saved: '已保存。',
      stale: '项目配置已在其他窗口修改。',
      conflict: '项目配置已变更，请查看最新配置后再操作。',
      refresh: '重新加载配置',
    },
  };
  const field = (name) => document.getElementById('project-settings-' + name);
  const configPath = field('path');
  const status = field('status');
  let labels = strings.en;
  let savedPath;
  let appliedPath;
  let loaded = false;
  let stale = false;
  let pending;
  let message;

  function render() {
    const dirty = loaded && configPath.value !== (savedPath ?? '');
    configPath.disabled = !loaded || !!pending;
    field('save').disabled = configPath.disabled || !dirty;
    field('draft').hidden = !dirty;
    field('applied').textContent = loaded
      ? appliedPath === null ? labels.unset : appliedPath || labels.disabled
      : pending ? labels.loading : labels.unknown;
    field('retry').hidden = !!pending || (!stale && (loaded || !message));
    field('retry').textContent = loaded ? labels.refresh : labels.retry;
    status.hidden = !message;
    status.dataset.tone = message?.error ? 'error' : '';
    status.textContent = message ? labels[message.key] || message.error : '';
  }

  function settle(result) {
    const { action, resend, deadline } = pending;
    clearInterval(resend);
    clearTimeout(deadline);
    pending = undefined;
    if (result && (result.configPath === null || typeof result.configPath === 'string')) {
      savedPath = result.configPath;
      appliedPath = savedPath;
      loaded = true;
      stale = false;
      configPath.value = savedPath ?? '';
      if (result.conflict) {
        message = { key: 'conflict', error: true };
      } else {
        message = action === 'save' ? { key: 'saved' } : undefined;
      }
    } else {
      message = result?.error ? { error: result.error } : { key: 'failed', error: true };
    }
    render();
  }

  function request(action, params) {
    if (pending) return;
    const state = { action, reqId: 'p' + crypto.randomUUID() };
    pending = state;
    message = undefined;
    render();
    if (!channel) return settle(null);
    state.deadline = setTimeout(() => settle(null), 20000);
    const send = () => channel.postMessage({
      type: 'project-settings-request', reqId: state.reqId, params: { ...params, action },
    });
    wake().then((wakeState) => {
      if (pending !== state) return;
      if (wakeState === 'off' || wakeState === 'fused') return settle(null);
      send();
      state.resend = setInterval(send, 500);
    });
  }

  channel?.addEventListener('message', ({ data }) => {
    if (!pending || data?.reqId !== pending.reqId) {
      if (data?.type === 'project-settings-result' && data.result?.changed) {
        appliedPath = data.result.configPath;
        stale = true;
        message = { key: 'stale' };
        render();
      }
      return;
    }
    if (data.type === 'project-settings-ack') clearInterval(pending.resend);
    if (data.type === 'project-settings-result') settle(data.result);
  });
  configPath.addEventListener('input', render);
  field('form').addEventListener('submit', (event) => {
    event.preventDefault();
    if (field('save').disabled) return;
    request('save', { configPath: configPath.value, expectedConfigPath: savedPath });
  });
  field('retry').addEventListener('click', () => request('list'));
  request('list');

  return (locale) => {
    labels = strings[locale];
    for (const id of ['title', 'help', 'applied-label', 'path-label', 'draft', 'save', 'retry']) {
      field(id).textContent = labels[id];
    }
    render();
  };
};
