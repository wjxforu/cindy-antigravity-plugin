'use strict';

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { randomBytes, randomUUID } = require('node:crypto');
const { isObject } = require('./agy-mcp.js');

const TOP_DESC_MAX_BYTES = 180;
const LEVEL1_PROP_DESC_MAX_BYTES = 48;
const MAX_POST_BODY_BYTES = 16 * 1024 * 1024;
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const SCHEMA_DEPTH_KEYS = new Set(['properties', 'items']);
const SCHEMA_LITERAL_KEYS = new Set(['default', 'const', 'enum', 'examples']);
const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

const RARE_CINDY_TOOLS_EXTRA_KB = 8;
const RECOMMENDED_BUDGET_KB = 36;

const BUILTIN_SERVERS = [
  {
    name: 'cindy',
    defaultEnabled: true,
    compactKb: 9,
    labelZh: '核心插件与媒体',
    labelEn: 'Core plugins & media',
    hintZh: '插件调用、市场搜装、生图发图、本地打包安装',
    hintEn: 'Plugin calls, marketplace, media, local forge pack/install',
  },
  {
    name: 'cindy_docs',
    defaultEnabled: true,
    compactKb: 9,
    labelZh: '文档生成',
    labelEn: 'Documents',
    hintZh: 'PPT / Word / Excel / PDF 生成与读取',
    hintEn: 'PPTX, DOCX, XLSX and PDF tools',
  },
  {
    name: 'cindy_helper',
    defaultEnabled: true,
    compactKb: 6,
    labelZh: '跨任务与控制',
    labelEn: 'Tasks & control',
    hintZh: '历史对话、工作台、机器列表、设置控制',
    hintEn: 'Session history, workbench, machines, settings',
  },
  {
    name: 'orca_worker_bridge',
    defaultEnabled: true,
    compactKb: 5,
    labelZh: '协同 Worker 回传',
    labelEn: 'Orca worker bridge',
    hintZh: '作为协同 Worker 时向 Lead 汇报（不用协同可取消）',
    hintEn: 'Reports to Lead when running as an Orca worker',
  },
  {
    name: 'cindy_computer',
    defaultEnabled: true,
    compactKb: 2,
    labelZh: '桌面操控',
    labelEn: 'Desktop control',
    hintZh: '键鼠、窗口与屏幕状态',
    hintEn: 'Keyboard, mouse and window automation',
  },
  {
    name: 'cindy_browser',
    defaultEnabled: true,
    compactKb: 1,
    labelZh: '浏览器自动化',
    labelEn: 'Browser automation',
    hintZh: '打开网页、读取与页面交互',
    hintEn: 'Browse, read and interact with web pages',
  },
  {
    name: 'cindy_scheduler',
    defaultEnabled: true,
    compactKb: 1,
    labelZh: '定时任务',
    labelEn: 'Scheduler',
    hintZh: '创建与管理定时例行任务',
    hintEn: 'Create and manage scheduled routines',
  },
  {
    name: 'cindy_ssh',
    defaultEnabled: true,
    compactKb: 1,
    labelZh: 'SSH 远程主机',
    labelEn: 'SSH hosts',
    hintZh: '连接与操作已配置的 SSH 主机',
    hintEn: 'Run commands on configured SSH hosts',
  },
  {
    name: 'cindy_orca',
    defaultEnabled: false,
    compactKb: 14,
    labelZh: '协同 Lead 编排',
    labelEn: 'Orca team lead',
    hintZh: 'Antigravity 暂不支持当 Lead（#11824），体积较大',
    hintEn: 'Antigravity cannot lead Orca teams yet (#11824); large',
  },
  {
    name: 'cindy_feishu_bot',
    defaultEnabled: false,
    compactKb: 4,
    labelZh: '飞书机器人',
    labelEn: 'Feishu bot',
    hintZh: '收发飞书消息与群操作',
    hintEn: 'Feishu bot messaging and chat actions',
  },
  {
    name: 'cindy_slack',
    defaultEnabled: false,
    compactKb: 2,
    labelZh: 'Slack 渠道',
    labelEn: 'Slack',
    hintZh: 'Slack 消息与工具',
    hintEn: 'Slack messaging and tools',
  },
  {
    name: 'cindy_discord',
    defaultEnabled: false,
    compactKb: 1,
    labelZh: 'Discord 渠道',
    labelEn: 'Discord',
    hintZh: 'Discord 消息与工具',
    hintEn: 'Discord messaging and tools',
  },
  {
    name: 'cindy_group_history',
    defaultEnabled: false,
    compactKb: 1,
    labelZh: '群聊历史',
    labelEn: 'Group history',
    hintZh: '检索 IM 群聊记录与图片',
    hintEn: 'Search group chat history and images',
  },
  {
    name: 'companion_import',
    defaultEnabled: false,
    compactKb: 1,
    labelZh: '伙伴导入',
    labelEn: 'Companion import',
    hintZh: '导入外部伙伴配置',
    hintEn: 'Import companion agent configurations',
  },
  {
    name: 'cindy_wechat',
    defaultEnabled: false,
    compactKb: 0.5,
    labelZh: '微信渠道',
    labelEn: 'WeChat',
    hintZh: '微信消息与工具',
    hintEn: 'WeChat messaging and tools',
  },
  {
    name: 'companion_connections',
    defaultEnabled: false,
    compactKb: 0,
    labelZh: '伙伴连接',
    labelEn: 'Companion connections',
    hintZh: '伙伴连接列表（当前无工具）',
    hintEn: 'Companion connections (currently 0 tools)',
  },
];

const KNOWN_SERVERS = new Set(BUILTIN_SERVERS.map((server) => server.name));
const COMPACTED_SERVERS = KNOWN_SERVERS;
const DROPPED_SERVERS = new Set(BUILTIN_SERVERS.filter((server) => !server.defaultEnabled).map((server) => server.name));

const DROPPED_TOOLS = {
  cindy: new Set([
    'ghost_contribution_prepare',
    'ghost_contribution_submit',
    'ghost_contribution_status',
    'ghost_contribution_stop',
    'ghost_cancel_plugin_review',
    'ghost_forge_publish',
    'ghost_forge_publish_status',
    'ghost_forge_scaffold',
    'ghost_my_plugins',
    'model_decisions',
    'model_rerank',
  ]),
};

function budgetSettingsPath() {
  return path.join(os.homedir(), '.config', 'cindy-antigravity', 'mcp-budget.json');
}

function defaultMcpBudgetSettings() {
  return {
    disabledServers: BUILTIN_SERVERS.filter((server) => !server.defaultEnabled).map((server) => server.name),
    hideRareCindyTools: true,
  };
}

function normalizeMcpBudgetSettings(raw) {
  if (!isObject(raw)) throw new Error('Expected an MCP budget settings object.');
  if (!Array.isArray(raw.disabledServers)) throw new Error('Expected disabledServers to be an array.');
  if (typeof raw.hideRareCindyTools !== 'boolean') throw new Error('Expected hideRareCindyTools to be a boolean.');
  const disabledSet = new Set();
  for (const name of raw.disabledServers) {
    if (typeof name !== 'string' || !KNOWN_SERVERS.has(name)) {
      throw new Error('Unknown built-in MCP server: ' + String(name));
    }
    disabledSet.add(name);
  }
  return {
    disabledServers: BUILTIN_SERVERS.filter((server) => disabledSet.has(server.name)).map((server) => server.name),
    hideRareCindyTools: raw.hideRareCindyTools,
  };
}

function isSameAsDefault(settings) {
  const defaults = defaultMcpBudgetSettings();
  return settings.hideRareCindyTools === defaults.hideRareCindyTools
    && settings.disabledServers.length === defaults.disabledServers.length
    && settings.disabledServers.every((name, index) => name === defaults.disabledServers[index]);
}

function readMcpBudgetSettings({ fallback = false } = {}) {
  try {
    const parsed = JSON.parse(fs.readFileSync(budgetSettingsPath(), 'utf8'));
    const normalized = normalizeMcpBudgetSettings(parsed);
    return { ...normalized, isDefault: isSameAsDefault(normalized) };
  } catch (error) {
    if (error.code === 'ENOENT' || fallback) {
      return { ...defaultMcpBudgetSettings(), isDefault: true };
    }
    throw error;
  }
}

function settingsPayload(state, extra = {}) {
  return {
    servers: BUILTIN_SERVERS,
    rareCindyToolsCount: DROPPED_TOOLS.cindy.size,
    rareCindyToolsExtraKb: RARE_CINDY_TOOLS_EXTRA_KB,
    recommendedBudgetKb: RECOMMENDED_BUDGET_KB,
    disabledServers: state.disabledServers,
    hideRareCindyTools: state.hideRareCindyTools,
    isDefault: state.isDefault,
    ...extra,
  };
}

function mcpBudgetSettings({ action, disabledServers, hideRareCindyTools } = {}) {
  if (action === 'list') {
    return settingsPayload(readMcpBudgetSettings({ fallback: false }));
  }
  const filePath = budgetSettingsPath();
  if (action === 'reset') {
    let existed = true;
    try {
      fs.unlinkSync(filePath);
    } catch (error) {
      if (error.code === 'ENOENT') existed = false;
      else throw error;
    }
    return settingsPayload({ ...defaultMcpBudgetSettings(), isDefault: true }, { changed: existed });
  }
  if (action !== 'save') throw new Error('Unknown MCP budget settings action.');

  const normalized = normalizeMcpBudgetSettings({ disabledServers, hideRareCindyTools });
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporary = filePath + '.' + randomUUID();
  try {
    fs.writeFileSync(temporary, JSON.stringify(normalized, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, filePath);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  return settingsPayload({ ...normalized, isDefault: isSameAsDefault(normalized) }, { changed: true });
}

function capUtf8Bytes(text, maxBytes) {
  if (typeof text !== 'string') return text;
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (Buffer.byteLength(normalized, 'utf8') <= maxBytes) return normalized;
  if (maxBytes <= 3) return '';
  let out = '';
  let used = 3; // Reserve UTF-8 bytes for trailing ellipsis.
  for (const ch of normalized) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (used + size > maxBytes) break;
    out += ch;
    used += size;
  }
  return out.trimEnd() + '…';
}

function compactSchema(node, depth = 0) {
  if (Array.isArray(node)) return node.map((item) => compactSchema(item, depth));
  if (!isObject(node)) return node;
  const out = {};
  for (const [key, value] of Object.entries(node)) {
    if (SCHEMA_LITERAL_KEYS.has(key)) {
      out[key] = value;
      continue;
    }
    if (key === 'description' && typeof value === 'string') {
      if (depth <= 1) out[key] = capUtf8Bytes(value, LEVEL1_PROP_DESC_MAX_BYTES);
      continue;
    }
    if (key === 'properties' && isObject(value)) {
      const props = {};
      for (const [propName, propSchema] of Object.entries(value)) {
        props[propName] = compactSchema(propSchema, depth + 1);
      }
      out[key] = props;
      continue;
    }
    if (SCHEMA_DEPTH_KEYS.has(key)) {
      out[key] = compactSchema(value, depth + 1);
      continue;
    }
    out[key] = compactSchema(value, depth);
  }
  return out;
}

function compactTool(tool) {
  if (!isObject(tool)) return tool;
  const out = { ...tool };
  if (typeof out.description === 'string') {
    out.description = capUtf8Bytes(out.description, TOP_DESC_MAX_BYTES);
  }
  if (isObject(out.inputSchema)) {
    out.inputSchema = compactSchema(out.inputSchema, 0);
  }
  if (isObject(out.parameters)) {
    out.parameters = compactSchema(out.parameters, 0);
  }
  return out;
}

function rewriteToolsListMessage(message, serverName, { hideRareCindyTools = true } = {}) {
  if (Array.isArray(message)) {
    let anyChanged = false;
    const mapped = message.map((item) => {
      const rewritten = rewriteToolsListMessage(item, serverName, { hideRareCindyTools });
      if (rewritten.changed) anyChanged = true;
      return rewritten.value;
    });
    return { changed: anyChanged, value: anyChanged ? mapped : message };
  }
  if (!isObject(message) || !isObject(message.result) || !Array.isArray(message.result.tools)) {
    return { changed: false, value: message };
  }
  const dropped = hideRareCindyTools ? DROPPED_TOOLS[serverName] : null;
  const tools = [];
  for (const tool of message.result.tools) {
    if (dropped && isObject(tool) && dropped.has(tool.name)) continue;
    tools.push(compactTool(tool));
  }
  return {
    changed: true,
    value: { ...message, result: { ...message.result, tools } },
  };
}

function rewriteToolsListPayload(buffer, contentType, serverName, options = {}) {
  const ct = String(contentType || '').toLowerCase();
  try {
    if (ct.includes('application/json')) {
      const parsed = JSON.parse(buffer.toString('utf8'));
      const { changed, value } = rewriteToolsListMessage(parsed, serverName, options);
      return changed ? Buffer.from(JSON.stringify(value), 'utf8') : buffer;
    }
    if (ct.includes('text/event-stream')) {
      const parts = buffer.toString('utf8').split(/(\r?\n)/);
      let anyChanged = false;
      for (let i = 0; i < parts.length; i += 2) {
        const line = parts[i];
        if (!line.startsWith('data:')) continue;
        const rawJson = line.slice(5).trim();
        if (!rawJson) continue;
        let parsed;
        try {
          parsed = JSON.parse(rawJson);
        } catch {
          continue;
        }
        const { changed, value } = rewriteToolsListMessage(parsed, serverName, options);
        if (changed) {
          parts[i] = `data: ${JSON.stringify(value)}`;
          anyChanged = true;
        }
      }
      return anyChanged ? Buffer.from(parts.join(''), 'utf8') : buffer;
    }
  } catch {
    return buffer;
  }
  return buffer;
}

function isToolsListRequest(bodyBuffer) {
  try {
    const parsed = JSON.parse(bodyBuffer.toString('utf8'));
    if (Array.isArray(parsed)) return parsed.some((item) => item?.method === 'tools/list');
    return parsed?.method === 'tools/list';
  } catch {
    return false;
  }
}

function collectStream(stream, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    stream.on('data', (chunk) => {
      total += chunk.length;
      if (maxBytes && total > maxBytes) {
        if (settled) return;
        settled = true;
        stream.pause();
        const err = new Error('Payload too large');
        err.statusCode = 413;
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    stream.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    stream.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    stream.on('close', () => {
      if (settled) return;
      settled = true;
      reject(new Error('Stream closed'));
    });
  });
}

function matchRoute(reqUrl) {
  const reqPath = reqUrl || '/';
  const direct = /^\/r\/([a-f0-9]+)((?:\/|\?).*)?$/.exec(reqPath);
  if (direct) {
    const suffix = direct[2] || '/';
    return { routeId: direct[1], upstreamPath: suffix.startsWith('?') ? '/' + suffix : suffix };
  }
  const wellKnown = /^(\/\.well-known\/[^/?]+)\/r\/([a-f0-9]+)((?:\/|\?).*)?$/.exec(reqPath);
  if (wellKnown) {
    return { routeId: wellKnown[2], upstreamPath: wellKnown[1] + (wellKnown[3] || '') };
  }
  return null;
}

function resolveUpstreamUrl(upstreamOrigin, upstreamPath) {
  if (
    typeof upstreamPath !== 'string'
    || !upstreamPath.startsWith('/')
    || upstreamPath.startsWith('//')
    || upstreamPath.startsWith('/\\')
  ) {
    return null;
  }
  try {
    const targetUrl = new URL(upstreamPath, upstreamOrigin);
    return targetUrl.origin === upstreamOrigin ? targetUrl : null;
  } catch {
    return null;
  }
}

function copyEndToEndHeaders(rawHeaders, { dropExpect = false } = {}) {
  const extraHop = new Set();
  const connHeader = rawHeaders?.connection;
  if (connHeader) {
    const values = Array.isArray(connHeader) ? connHeader : [connHeader];
    for (const item of values) {
      for (const token of String(item).split(',')) {
        const trimmed = token.trim().toLowerCase();
        if (trimmed) extraHop.add(trimmed);
      }
    }
  }
  const out = {};
  for (const [key, value] of Object.entries(rawHeaders || {})) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower) || extraHop.has(lower)) continue;
    if (dropExpect && lower === 'expect') continue;
    out[key] = value;
  }
  return out;
}

function forwardStreamingResponse(upstreamRes, res) {
  if (res.destroyed || res.writableEnded || res.closed) {
    upstreamRes.destroy();
    return;
  }
  res.writeHead(
    upstreamRes.statusCode || 502,
    upstreamRes.statusMessage,
    copyEndToEndHeaders(upstreamRes.headers),
  );
  upstreamRes.on('error', () => {
    if (!res.destroyed) res.destroy();
  });
  res.on('error', () => {
    if (!upstreamRes.destroyed) upstreamRes.destroy();
  });
  upstreamRes.pipe(res);
}

function createMcpBudgetProxy({ disabled = false, loadSettings } = {}) {
  const routes = new Map();
  const routeIdsByKey = new Map();
  let server = null;
  let port = null;

  function routeFor(serverName, parsed, hideRareCindyTools) {
    const key = `${serverName}\0${hideRareCindyTools ? '1' : '0'}\0${parsed.origin}`;
    let id = routeIdsByKey.get(key);
    if (!id) {
      id = randomBytes(8).toString('hex');
      routeIdsByKey.set(key, id);
      routes.set(id, {
        serverName,
        hideRareCindyTools,
        upstreamOrigin: parsed.origin,
        upstreamHost: parsed.host,
      });
    }
    return id;
  }

  function handleRequest(req, res) {
    const matched = matchRoute(req.url);
    const route = matched ? routes.get(matched.routeId) : null;
    if (!route) {
      res.writeHead(404).end();
      return;
    }

    const targetUrl = resolveUpstreamUrl(route.upstreamOrigin, matched.upstreamPath);
    if (!targetUrl) {
      res.writeHead(400).end();
      return;
    }
    if (req.method !== 'POST') {
      const headers = { ...copyEndToEndHeaders(req.headers), host: route.upstreamHost };
      const upstreamReq = http.request(targetUrl, { method: req.method, headers }, (upstreamRes) => {
        forwardStreamingResponse(upstreamRes, res);
      });
      upstreamReq.on('error', () => {
        if (!res.headersSent && !res.destroyed) res.writeHead(502).end();
        else if (!res.writableEnded && !res.destroyed) res.destroy();
      });
      req.on('error', () => {
        upstreamReq.destroy();
        if (!res.headersSent && !res.destroyed) res.writeHead(400).end();
        else if (!res.writableEnded && !res.destroyed) res.destroy();
      });
      res.on('error', () => {
        upstreamReq.destroy();
      });
      res.on('close', () => {
        if (!res.writableFinished) upstreamReq.destroy();
      });
      req.pipe(upstreamReq);
      return;
    }

    let upstreamReq = null;
    res.on('error', () => {
      if (!req.destroyed) req.destroy();
      if (upstreamReq && !upstreamReq.destroyed) upstreamReq.destroy();
    });
    collectStream(req, MAX_POST_BODY_BYTES).then((reqBody) => {
      if (res.destroyed || res.writableEnded || res.closed) return;
      const inspectToolsList = isToolsListRequest(reqBody);
      const headers = { ...copyEndToEndHeaders(req.headers, { dropExpect: true }), host: route.upstreamHost };
      headers['content-length'] = String(reqBody.length);
      if (inspectToolsList) headers['accept-encoding'] = 'identity';

      upstreamReq = http.request(targetUrl, { method: 'POST', headers }, async (upstreamRes) => {
        const encoding = String(upstreamRes.headers['content-encoding'] || '').toLowerCase();
        const plainEncoding = !encoding || encoding === 'identity';
        if (!inspectToolsList || upstreamRes.statusCode !== 200 || !plainEncoding) {
          forwardStreamingResponse(upstreamRes, res);
          return;
        }
        try {
          const resBody = await collectStream(upstreamRes, MAX_POST_BODY_BYTES);
          if (res.destroyed || res.writableEnded || res.closed) return;
          const outBody = rewriteToolsListPayload(
            resBody,
            upstreamRes.headers['content-type'],
            route.serverName,
            { hideRareCindyTools: route.hideRareCindyTools },
          );
          const resHeaders = copyEndToEndHeaders(upstreamRes.headers);
          resHeaders['content-length'] = String(outBody.length);
          res.writeHead(200, upstreamRes.statusMessage, resHeaders);
          res.end(outBody);
        } catch {
          upstreamRes.destroy();
          if (!res.headersSent && !res.destroyed) res.writeHead(502).end();
          else if (!res.writableEnded && !res.destroyed) res.destroy();
        }
      });

      upstreamReq.on('error', () => {
        if (!res.headersSent && !res.destroyed) res.writeHead(502).end();
        else if (!res.writableEnded && !res.destroyed) res.destroy();
      });
      res.on('close', () => {
        if (!res.writableFinished) upstreamReq.destroy();
      });
      upstreamReq.end(reqBody);
    }).catch((err) => {
      if (!res.headersSent && !res.destroyed) {
        if (err?.statusCode === 413) res.writeHead(413, { connection: 'close' }).end();
        else res.writeHead(400).end();
      } else if (!res.writableEnded && !res.destroyed) {
        res.destroy();
      }
    });
  }

  async function start() {
    if (disabled || server) return false;
    const candidate = http.createServer(handleRequest);
    candidate.requestTimeout = 0;
    try {
      await new Promise((resolve, reject) => {
        candidate.once('error', reject);
        candidate.listen(0, '127.0.0.1', () => {
          candidate.removeListener('error', reject);
          resolve();
        });
      });
      const address = candidate.address();
      if (!address || typeof address === 'string') {
        candidate.close();
        return false;
      }
      candidate.unref();
      server = candidate;
      port = address.port;
      return true;
    } catch {
      try { candidate.close(); } catch {}
      return false;
    }
  }

  function close() {
    routes.clear();
    routeIdsByKey.clear();
    port = null;
    if (!server) return;
    const current = server;
    server = null;
    try {
      current.close();
      current.closeAllConnections?.();
    } catch {}
  }

  function rewriteServers(mcpServers) {
    if (disabled || !Array.isArray(mcpServers)) return mcpServers;
    const active = loadSettings ? loadSettings() : readMcpBudgetSettings({ fallback: true });
    const disabledSet = new Set(active?.disabledServers || []);
    const hideRareCindyTools = active?.hideRareCindyTools !== false;
    let changed = false;
    const next = [];
    for (const item of mcpServers) {
      if (isObject(item) && typeof item.name === 'string' && disabledSet.has(item.name)) {
        changed = true;
        continue;
      }
      if (port && isObject(item) && item.type === 'http' && typeof item.url === 'string' && COMPACTED_SERVERS.has(item.name)) {
        let parsed;
        try {
          parsed = new URL(item.url);
        } catch {
          parsed = null;
        }
        if (parsed && parsed.protocol === 'http:' && LOCAL_HOSTS.has(parsed.hostname) && !parsed.pathname.startsWith('//')) {
          const id = routeFor(item.name, parsed, hideRareCindyTools);
          next.push({ ...item, url: `http://127.0.0.1:${port}/r/${id}${parsed.pathname}${parsed.search}` });
          changed = true;
          continue;
        }
      }
      next.push(item);
    }
    return changed ? next : mcpServers;
  }

  return {
    start,
    close,
    rewriteServers,
    get port() {
      return port;
    },
  };
}

module.exports = {
  BUILTIN_SERVERS,
  RARE_CINDY_TOOLS_EXTRA_KB,
  RECOMMENDED_BUDGET_KB,
  DROPPED_SERVERS,
  DROPPED_TOOLS,
  COMPACTED_SERVERS,
  TOP_DESC_MAX_BYTES,
  LEVEL1_PROP_DESC_MAX_BYTES,
  defaultMcpBudgetSettings,
  readMcpBudgetSettings,
  mcpBudgetSettings,
  capUtf8Bytes,
  compactSchema,
  compactTool,
  rewriteToolsListMessage,
  rewriteToolsListPayload,
  createMcpBudgetProxy,
};
