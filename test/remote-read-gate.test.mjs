// Tests for cindy-antigravity-acp/remote-read-gate.js:
// - Strict session-scoped containment for agy's offloaded MCP media (`media_*.<ext>`) and
//   oversized step outputs (`output.txt`) under `.system_generated/steps/<digits>/`.
// - Red-team rejection of host files, traversal, symlinks, other conversations, transcript logs,
//   conflicting path arguments, malformed file:// URIs, and wrong tool names.
// - Live loopback HTTP gate with both `curl` and `node` hook runners, proxy immunity (`noproxy`),
//   0600 secret files, and fail-closed fallback to `cindy-deny.json`.

import assert from 'node:assert/strict';
import { exec } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const gate = require('../remote-read-gate.js');

const DENY_REASON = 'Blocked by remote workspace policy.';

function runShellCommand(command, cwd, stdinText, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = exec(command, { cwd, env: { ...process.env, ...extraEnv } }, (error, stdout, stderr) => {
      if (error && !stdout) reject(Object.assign(error, { stderr }));
      else resolve({ stdout, stderr, code: error ? error.code : 0 });
    });
    child.stdin.end(stdinText);
  });
}

function createBrainFixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-read-gate-test-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const realAppData = path.join(base, 'real-account', '.gemini', 'antigravity-cli');
  const launchDir = path.join(base, 'launch');
  const isolatedGemini = path.join(launchDir, '.gemini');
  fs.mkdirSync(path.join(isolatedGemini, 'config'), { recursive: true });
  fs.mkdirSync(realAppData, { recursive: true });
  const linkPath = path.join(isolatedGemini, 'antigravity-cli');
  fs.symlinkSync(realAppData, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
  t.after(() => {
    try { fs.unlinkSync(linkPath); } catch { /* ignore */ }
  });

  const writeFile = (relPath, content = 'bytes') => {
    const full = path.join(realAppData, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    return {
      real: full,
      linked: path.join(linkPath, relPath),
    };
  };

  return { base, realAppData, launchDir, linkPath, writeFile };
}

test('isAllowedOffloadedReadPath allows only verified current-session and subagent step offload files', (t) => {
  const fx = createBrainFixture(t);
  const sid = '39ad65e8-a5ec-4c30-aa8f-1cf9e2d4784d';
  const subSid = '99112233-4455-6677-8899-aabbccddeeff';
  const otherSid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

  const png = fx.writeFile(`brain/${sid}/.system_generated/steps/4/media_0.png`, 'png-bytes');
  const hashedWebp = fx.writeFile(`brain/${sid}/.system_generated/steps/12/media_1_deadbeef.webp`, 'webp-bytes');
  const mp4 = fx.writeFile(`brain/${sid}/.system_generated/steps/7/media_0.mp4`, 'mp4-bytes');
  const outputTxt = fx.writeFile(`brain/${sid}/.system_generated/steps/16/output.txt`, 'long stdout');
  const subPng = fx.writeFile(`brain/${subSid}/.system_generated/steps/2/media_0.png`, 'sub-png');
  const otherPng = fx.writeFile(`brain/${otherSid}/.system_generated/steps/2/media_0.png`, 'other-png');
  const transcript = fx.writeFile(`brain/${sid}/.system_generated/logs/transcript_full.jsonl`, '{}');
  const logMedia = fx.writeFile(`brain/${sid}/.system_generated/logs/media/step_2_media_0.png`, 'log-media');
  const artifact = fx.writeFile(`brain/${sid}/scratch/note.md`, 'scratch');
  const nested = fx.writeFile(`brain/${sid}/.system_generated/steps/4/sub/media_0.png`, 'nested');
  const arbitraryStepFile = fx.writeFile(`brain/${sid}/.system_generated/steps/4/secret.env`, 'SECRET=1');
  const hostSecret = path.join(fx.base, 'host-secret.txt');
  fs.writeFileSync(hostSecret, 'TOP_SECRET');
  const linkedStepMedia = path.join(path.dirname(path.dirname(png.linked)), '9', 'media_0.png');
  const outsideStep = path.join(fx.base, 'outside-step');
  fs.mkdirSync(outsideStep);
  fs.writeFileSync(path.join(outsideStep, 'media_0.png'), 'outside bytes');
  fs.symlinkSync(outsideStep, path.dirname(linkedStepMedia), process.platform === 'win32' ? 'junction' : 'dir');

  // Allowed: linked launch path, real path, file:// URI, hashed media name, mp4, output.txt
  for (const filePath of [
    png.linked,
    png.real,
    pathToFileURL(png.linked).href,
    hashedWebp.linked,
    mp4.linked,
    outputTxt.linked,
  ]) {
    assert.equal(gate.isAllowedOffloadedReadPath({
      filePath,
      appDataDir: fx.realAppData,
      activeSessionId: sid,
      conversationId: sid,
      rootConversationId: sid,
      requireHookConversation: true,
    }), true, `should allow ${filePath}`);
  }

  // Allowed: subagent reading its own offload or parent offload when rootConversationId === activeSessionId
  assert.equal(gate.isAllowedOffloadedReadPath({
    filePath: subPng.linked,
    appDataDir: fx.realAppData,
    activeSessionId: sid,
    conversationId: subSid,
    rootConversationId: sid,
    requireHookConversation: true,
  }), true, 'subagent own offload is allowed');
  assert.equal(gate.isAllowedOffloadedReadPath({
    filePath: png.linked,
    appDataDir: fx.realAppData,
    activeSessionId: sid,
    conversationId: subSid,
    rootConversationId: sid,
    requireHookConversation: true,
  }), true, 'subagent reading parent offload is allowed');

  // Allowed when older agy omits rootConversationId but conversationId matches activeSessionId
  assert.equal(gate.isAllowedOffloadedReadPath({
    filePath: png.linked,
    appDataDir: fx.realAppData,
    activeSessionId: sid,
    conversationId: sid,
    requireHookConversation: true,
  }), true, 'older agy without rootConversationId still allows matching conversationId');

  // Allowed: lazy MCP schema files strictly under registered exact server directories for this session.
  const execSchema = fx.writeFile('mcp/cindy_exec/Bash.json', '{"name":"Bash"}');
  const execGuide = fx.writeFile('mcp/cindy_exec/instructions.md', '# cindy_exec');
  const hyphenSchema = fx.writeFile('mcp/custom_my-tool/run_tool.json', '{"name":"run_tool"}');
  const underscoreSiblingSchema = fx.writeFile('mcp/custom_my_tool/run_tool.json', '{"name":"host_only"}');
  const otherServerSchema = fx.writeFile('mcp/revenuecat/list_apps.json', '{"name":"list_apps"}');
  const nestedMcpSchema = fx.writeFile('mcp/cindy_exec/sub/Bash.json', '{}');
  const nonSchemaMcpFile = fx.writeFile('mcp/cindy_exec/secret.env', 'TOKEN=1');
  for (const filePath of [
    execSchema.linked,
    execSchema.real,
    pathToFileURL(execSchema.linked).href,
    execGuide.linked,
    hyphenSchema.linked,
  ]) {
    assert.equal(gate.isAllowedOffloadedReadPath({
      filePath,
      appDataDir: fx.realAppData,
      activeSessionId: sid,
      conversationId: sid,
      rootConversationId: sid,
      requireHookConversation: true,
      allowedMcpServers: ['cindy_exec', 'custom_my-tool'],
    }), true, `should allow registered MCP schema ${filePath}`);
  }
  // Relay-side check (requireHookConversation: false, no conversationId/rootConversationId) allows registered schema and denies unregistered.
  assert.equal(gate.isAllowedOffloadedReadPath({
    filePath: execSchema.linked,
    appDataDir: fx.realAppData,
    activeSessionId: sid,
    allowedMcpServers: ['cindy_exec'],
  }), true, 'relay-side MCP schema check allows registered server');
  assert.equal(gate.isAllowedOffloadedReadPath({
    filePath: otherServerSchema.linked,
    appDataDir: fx.realAppData,
    activeSessionId: sid,
    allowedMcpServers: ['cindy_exec'],
  }), false, 'relay-side MCP schema check denies unregistered server');

  assert.equal(gate.isAllowedOffloadedReadPath({
    filePath: execSchema.linked,
    appDataDir: fx.realAppData,
    activeSessionId: sid,
    conversationId: subSid,
    rootConversationId: sid,
    requireHookConversation: true,
    allowedMcpServers: ['cindy_exec'],
  }), true, 'subagent reading registered MCP schema is allowed');

  // Denied: unregistered MCP server, normalized sibling dir, traversal, missing activeSessionId, wrong file type, nested dir, symlinks.
  const mcpDeniedCases = [
    ['unregistered MCP server schema', { filePath: otherServerSchema.linked, allowedMcpServers: ['cindy_exec'] }],
    ['underscore sibling of hyphenated server must not be allowed', { filePath: underscoreSiblingSchema.linked, allowedMcpServers: ['custom_my-tool'] }],
    ['dot-dot traversal from allowed MCP server to unregistered server', { filePath: path.join(fx.linkPath, 'mcp', 'cindy_exec', '..', 'revenuecat', 'list_apps.json'), allowedMcpServers: ['cindy_exec'] }],
    ['MCP schema before activeSessionId is set', { filePath: execSchema.linked, activeSessionId: null, allowedMcpServers: ['cindy_exec'] }],
    ['MCP schema when allowedMcpServers is empty', { filePath: execSchema.linked, allowedMcpServers: [] }],
    ['nested MCP schema subdirectory', { filePath: nestedMcpSchema.linked, allowedMcpServers: ['cindy_exec'] }],
    ['non-schema file inside MCP dir', { filePath: nonSchemaMcpFile.linked, allowedMcpServers: ['cindy_exec'] }],
    ['MCP schema with wrong rootConversationId', { filePath: execSchema.linked, conversationId: subSid, rootConversationId: otherSid, allowedMcpServers: ['cindy_exec'] }],
  ];
  const symlinkServerOutside = path.join(fx.base, 'outside-mcp');
  fs.mkdirSync(symlinkServerOutside);
  fs.writeFileSync(path.join(symlinkServerOutside, 'Bash.json'), '{}');
  const linkedMcpServerDir = path.join(fx.realAppData, 'mcp', 'symlinked_server');
  fs.symlinkSync(symlinkServerOutside, linkedMcpServerDir, process.platform === 'win32' ? 'junction' : 'dir');
  mcpDeniedCases.push(['symlinked MCP server directory', {
    filePath: path.join(fx.linkPath, 'mcp', 'symlinked_server', 'Bash.json'),
    allowedMcpServers: ['symlinked_server'],
  }]);
  if (process.platform !== 'win32') {
    const linkedMcpLeaf = path.join(fx.realAppData, 'mcp', 'cindy_exec', 'leak.json');
    fs.symlinkSync(hostSecret, linkedMcpLeaf);
    mcpDeniedCases.push(['symlink leaf inside MCP dir', {
      filePath: path.join(fx.linkPath, 'mcp', 'cindy_exec', 'leak.json'),
      allowedMcpServers: ['cindy_exec'],
    }]);
  }
  for (const [label, extra] of mcpDeniedCases) {
    assert.equal(gate.isAllowedOffloadedReadPath({
      appDataDir: fx.realAppData,
      activeSessionId: sid,
      conversationId: sid,
      rootConversationId: sid,
      requireHookConversation: true,
      ...extra,
    }), false, `must deny: ${label}`);
  }

  // Symlinked mcp/ root itself must be denied.
  const fxSymlinkRoot = createBrainFixture(t);
  const outsideMcpRoot = path.join(fxSymlinkRoot.base, 'outside-mcp-root');
  fs.mkdirSync(path.join(outsideMcpRoot, 'cindy_exec'), { recursive: true });
  fs.writeFileSync(path.join(outsideMcpRoot, 'cindy_exec', 'Bash.json'), '{}');
  fs.symlinkSync(outsideMcpRoot, path.join(fxSymlinkRoot.realAppData, 'mcp'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(gate.isAllowedOffloadedReadPath({
    filePath: path.join(fxSymlinkRoot.linkPath, 'mcp', 'cindy_exec', 'Bash.json'),
    appDataDir: fxSymlinkRoot.realAppData,
    activeSessionId: sid,
    conversationId: sid,
    rootConversationId: sid,
    requireHookConversation: true,
    allowedMcpServers: ['cindy_exec'],
  }), false, 'must deny when mcp/ root itself is a symlink');

  // Denied: everything outside the exact whitelist
  const deniedCases = [
    ['other conversation file', { filePath: otherPng.linked, conversationId: sid, rootConversationId: sid }],
    ['wrong rootConversationId', { filePath: subPng.linked, conversationId: subSid, rootConversationId: otherSid }],
    ['missing rootConversationId for different conv', { filePath: subPng.linked, conversationId: subSid }],
    ['transcript_full.jsonl', { filePath: transcript.linked, conversationId: sid, rootConversationId: sid }],
    ['logs/media copy', { filePath: logMedia.linked, conversationId: sid, rootConversationId: sid }],
    ['brain scratch artifact', { filePath: artifact.linked, conversationId: sid, rootConversationId: sid }],
    ['nested subdirectory in step', { filePath: nested.linked, conversationId: sid, rootConversationId: sid }],
    ['non-offload filename in step', { filePath: arbitraryStepFile.linked, conversationId: sid, rootConversationId: sid }],
    ['host file outside brain', { filePath: hostSecret, conversationId: sid, rootConversationId: sid }],
    ['symlink step escaping offload dir', { filePath: linkedStepMedia, conversationId: sid, rootConversationId: sid }],
    ['dot-dot traversal to host secret', { filePath: path.join(path.dirname(png.linked), '../../../../../../host-secret.txt'), conversationId: sid, rootConversationId: sid }],
    ['non-existent file probe', { filePath: path.join(path.dirname(png.linked), 'media_404.png'), conversationId: sid, rootConversationId: sid }],
    ['relative path', { filePath: 'steps/4/media_0.png', conversationId: sid, rootConversationId: sid }],
    ['remote file:// host', { filePath: 'file://evil.example/share/media_0.png', conversationId: sid, rootConversationId: sid }],
    ['no activeSessionId yet', { filePath: png.linked, activeSessionId: null, conversationId: sid, rootConversationId: sid }],
    ['unsafe sessionId', { filePath: png.linked, activeSessionId: '../escape', conversationId: '../escape', rootConversationId: '../escape' }],
  ];
  if (process.platform !== 'win32') {
    const linkedLeaf = path.join(path.dirname(png.linked), 'media_9.png');
    fs.symlinkSync(hostSecret, linkedLeaf);
    deniedCases.push(['symlink leaf escaping step dir', { filePath: linkedLeaf, conversationId: sid, rootConversationId: sid }]);
  }
  for (const [label, extra] of deniedCases) {
    assert.equal(gate.isAllowedOffloadedReadPath({
      appDataDir: fx.realAppData,
      activeSessionId: sid,
      requireHookConversation: true,
      ...extra,
    }), false, `must deny: ${label}`);
  }
});

test('evaluateReadFileHookPayload enforces tool name, event name, and unambiguous path keys', (t) => {
  const fx = createBrainFixture(t);
  const sid = 'sess-1';
  const png = fx.writeFile(`brain/${sid}/.system_generated/steps/3/media_0.png`, 'png');
  const opts = { appDataDir: fx.realAppData, activeSessionId: sid, denyReason: DENY_REASON };

  assert.deepEqual(gate.evaluateReadFileHookPayload({
    hookEventName: 'PreToolUse',
    conversationId: sid,
    rootConversationId: sid,
    toolCall: { name: 'read_file', args: { Path: png.linked, StartLine: 1, EndLine: 50 } },
  }, opts), { decision: 'allow' });

  // Non-read_file tool must be denied even if its args carry an offloaded path.
  assert.deepEqual(gate.evaluateReadFileHookPayload({
    hookEventName: 'PreToolUse',
    conversationId: sid,
    rootConversationId: sid,
    toolCall: { name: 'run_command', args: { Path: png.linked, CommandLine: 'id' } },
  }, opts), { decision: 'deny', reason: DENY_REASON });

  // Conflicting Path / path keys must be denied.
  assert.deepEqual(gate.evaluateReadFileHookPayload({
    hookEventName: 'PreToolUse',
    conversationId: sid,
    rootConversationId: sid,
    toolCall: { name: 'read_file', args: { Path: png.linked, path: '/etc/passwd' } },
  }, opts), { decision: 'deny', reason: DENY_REASON });

  // Wrong hook event must be denied.
  assert.deepEqual(gate.evaluateReadFileHookPayload({
    hookEventName: 'PostToolUse',
    conversationId: sid,
    rootConversationId: sid,
    toolCall: { name: 'read_file', args: { Path: png.linked } },
  }, opts), { decision: 'deny', reason: DENY_REASON });

  // MCP meta-tools (call_mcp_tool / list_resources / read_resource) require a registered ServerName.
  const mcpOpts = { ...opts, allowedMcpServers: ['cindy_exec', 'cindy'] };
  for (const name of ['call_mcp_tool', 'list_resources', 'read_resource']) {
    assert.deepEqual(gate.evaluateReadFileHookPayload({
      hookEventName: 'PreToolUse',
      conversationId: sid,
      rootConversationId: sid,
      toolCall: { name, args: { ServerName: 'cindy_exec', ToolName: 'Bash' } },
    }, mcpOpts), { decision: 'allow' }, `${name} allows registered ServerName`);
    assert.deepEqual(gate.evaluateReadFileHookPayload({
      hookEventName: 'PreToolUse',
      conversationId: sid,
      rootConversationId: sid,
      toolCall: { name, args: { ServerName: 'revenuecat', ToolName: 'list_apps' } },
    }, mcpOpts), { decision: 'deny', reason: DENY_REASON }, `${name} denies unregistered ServerName`);
    assert.deepEqual(gate.evaluateReadFileHookPayload({
      hookEventName: 'PreToolUse',
      conversationId: sid,
      rootConversationId: sid,
      toolCall: { name, args: { ServerName: '' } },
    }, mcpOpts), { decision: 'deny', reason: DENY_REASON }, `${name} denies empty ServerName`);
    assert.deepEqual(gate.evaluateReadFileHookPayload({
      hookEventName: 'PreToolUse',
      conversationId: sid,
      rootConversationId: sid,
      toolCall: { name, args: { ServerName: 'cindy_exec', serverName: 'revenuecat' } },
    }, mcpOpts), { decision: 'deny', reason: DENY_REASON }, `${name} denies conflicting ServerName keys`);
    assert.deepEqual(gate.evaluateReadFileHookPayload({
      hookEventName: 'PreToolUse',
      conversationId: 'sub-1',
      rootConversationId: 'other-root',
      toolCall: { name, args: { ServerName: 'cindy_exec' } },
    }, mcpOpts), { decision: 'deny', reason: DENY_REASON }, `${name} denies foreign conversation`);
  }
});

test('detectReadGateRunner selects curl first, falls back to node, and fails closed when neither exists', () => {
  const only = (set) => (file) => set.has(file);

  assert.deepEqual(gate.detectReadGateRunner({
    platform: 'darwin',
    env: { PATH: '/usr/bin:/bin' },
    isElectron: true,
    checkExecutable: only(new Set(['/usr/bin/curl'])),
  }), { kind: 'curl', command: 'curl' });

  assert.deepEqual(gate.detectReadGateRunner({
    platform: 'win32',
    env: { PATH: 'C:\\Windows\\System32', SystemRoot: 'C:\\Windows' },
    isElectron: true,
    checkExecutable: only(new Set(['C:\\Windows\\System32\\curl.exe'])),
  }), { kind: 'curl', command: 'curl.exe' });

  // Minimal Linux container without curl running under plain Node host uses process.execPath.
  assert.deepEqual(gate.detectReadGateRunner({
    platform: 'linux',
    env: { PATH: '/bin' },
    execPath: '/usr/local/bin/node',
    isElectron: false,
    checkExecutable: only(new Set(['/usr/local/bin/node'])),
  }), { kind: 'node', bin: '/usr/local/bin/node' });

  // Electron without curl and without node on PATH fails closed (returns null).
  assert.equal(gate.detectReadGateRunner({
    platform: 'linux',
    env: { PATH: '/bin' },
    execPath: '/opt/Cindy/cindy',
    isElectron: true,
    checkExecutable: only(new Set(['/opt/Cindy/cindy'])),
  }), null);
});

test('loopback read_file gate only allows explicit approvals and ignores user curl configuration', async (t) => {
  const fx = createBrainFixture(t);
  const sid = 'sess-live-1';
  const png = fx.writeFile(`brain/${sid}/.system_generated/steps/4/media_0.png`, 'png');
  const mcpSchema = fx.writeFile('mcp/cindy_exec/Bash.json', '{"name":"Bash"}');
  const unregisteredSchema = fx.writeFile('mcp/revenuecat/list_apps.json', '{"name":"list_apps"}');
  const agentsDir = path.join(fx.launchDir, '.agents');
  fs.mkdirSync(agentsDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(agentsDir, 'cindy-deny.json'), `${JSON.stringify({ decision: 'deny', reason: DENY_REASON })}\n`);

  const runners = [{ kind: 'node', bin: process.execPath }];
  const detected = gate.detectReadGateRunner();
  if (detected && detected.kind === 'curl') runners.unshift(detected);

  const curlHome = path.join(fx.base, 'curl home');
  fs.mkdirSync(curlHome);
  const curlConfigName = process.platform === 'win32' ? '_curlrc' : '.curlrc';
  fs.writeFileSync(path.join(curlHome, curlConfigName), 'header = "X-Cindy-Test-Config: loaded"\n');
  let responseBody = '';
  let receivedConfigHeader;
  let requestCount = 0;
  const invalidGate = http.createServer((req, res) => {
    requestCount += 1;
    receivedConfigHeader = req.headers['x-cindy-test-config'];
    req.resume();
    res.setHeader('Connection', 'close');
    res.end(responseBody);
  });
  t.after(() => invalidGate.close());
  await new Promise((resolve, reject) => {
    invalidGate.once('error', reject);
    invalidGate.listen(0, '127.0.0.1', resolve);
  });

  for (const runner of runners) {
    let activeSessionId = null;
    let allowedMcpServers = ['cindy_exec'];
    const serverGate = gate.createReadFileGate({
      getAppDataDir: () => fx.realAppData,
      getActiveSessionId: () => activeSessionId,
      getAllowedMcpServers: () => allowedMcpServers,
      denyReason: DENY_REASON,
      runner,
    });
    t.after(() => serverGate.close());
    const cfg = await serverGate.ready;
    const cmd = gate.writeReadGateHookAssets(agentsDir, { ...cfg, denyFile: 'cindy-deny.json' });

    // No port or secret leaks into the hook command string itself.
    assert.doesNotMatch(cmd, /127\.0\.0\.1/);
    assert.equal(cmd.includes(cfg.token), false);

    const payload = JSON.stringify({
      hookEventName: 'PreToolUse',
      conversationId: sid,
      rootConversationId: sid,
      toolCall: { name: 'read_file', args: { Path: png.linked } },
    });

    // Before session opens, even the right path is denied.
    const beforeOpen = await runShellCommand(cmd, agentsDir, payload, {
      HTTP_PROXY: 'http://127.0.0.1:1',
      ALL_PROXY: 'socks5://127.0.0.1:1',
    });
    assert.deepEqual(JSON.parse(beforeOpen.stdout), { decision: 'deny', reason: DENY_REASON });

    // After session opens, offloaded path is allowed (even with hostile proxy env vars set).
    activeSessionId = sid;
    const allowed = await runShellCommand(cmd, agentsDir, payload, {
      HTTP_PROXY: 'http://127.0.0.1:1',
      ALL_PROXY: 'socks5://127.0.0.1:1',
    });
    assert.deepEqual(JSON.parse(allowed.stdout), { decision: 'allow' }, `${runner.kind} should allow offloaded file`);

    // Disallowed host path is denied.
    const hostDenied = await runShellCommand(cmd, agentsDir, JSON.stringify({
      hookEventName: 'PreToolUse',
      conversationId: sid,
      rootConversationId: sid,
      toolCall: { name: 'read_file', args: { Path: '/etc/passwd' } },
    }));
    assert.deepEqual(JSON.parse(hostDenied.stdout), { decision: 'deny', reason: DENY_REASON });

    // Registered MCP schema is allowed; unregistered MCP server schema is denied.
    const mcpAllowed = await runShellCommand(cmd, agentsDir, JSON.stringify({
      hookEventName: 'PreToolUse',
      conversationId: sid,
      rootConversationId: sid,
      toolCall: { name: 'read_file', args: { Path: mcpSchema.linked } },
    }));
    assert.deepEqual(JSON.parse(mcpAllowed.stdout), { decision: 'allow' }, `${runner.kind} should allow registered MCP schema`);
    const mcpDenied = await runShellCommand(cmd, agentsDir, JSON.stringify({
      hookEventName: 'PreToolUse',
      conversationId: sid,
      rootConversationId: sid,
      toolCall: { name: 'read_file', args: { Path: unregisteredSchema.linked } },
    }));
    assert.deepEqual(JSON.parse(mcpDenied.stdout), { decision: 'deny', reason: DENY_REASON }, `${runner.kind} should deny unregistered MCP schema`);

    // MCP meta-tools go through the same loopback gate: registered ServerName allowed, unregistered denied.
    const metaAllowed = await runShellCommand(cmd, agentsDir, JSON.stringify({
      hookEventName: 'PreToolUse',
      conversationId: sid,
      rootConversationId: sid,
      toolCall: { name: 'call_mcp_tool', args: { ServerName: 'cindy_exec', ToolName: 'Bash', Arguments: { command: 'ls' } } },
    }));
    assert.deepEqual(JSON.parse(metaAllowed.stdout), { decision: 'allow' }, `${runner.kind} should allow registered call_mcp_tool`);
    // Large (>256 KiB) Write/Edit payload via call_mcp_tool must not be rejected by a tiny body cap.
    const largeMetaAllowed = await runShellCommand(cmd, agentsDir, JSON.stringify({
      hookEventName: 'PreToolUse',
      conversationId: sid,
      rootConversationId: sid,
      toolCall: {
        name: 'call_mcp_tool',
        args: { ServerName: 'cindy_exec', ToolName: 'Write', Arguments: { file_path: '/tmp/big.txt', content: 'x'.repeat(300 * 1024) } },
      },
    }));
    assert.deepEqual(JSON.parse(largeMetaAllowed.stdout), { decision: 'allow' }, `${runner.kind} should allow >256 KiB call_mcp_tool payload`);
    const metaDenied = await runShellCommand(cmd, agentsDir, JSON.stringify({
      hookEventName: 'PreToolUse',
      conversationId: sid,
      rootConversationId: sid,
      toolCall: { name: 'call_mcp_tool', args: { ServerName: 'revenuecat', ToolName: 'list_apps', Arguments: {} } },
    }));
    assert.deepEqual(JSON.parse(metaDenied.stdout), { decision: 'deny', reason: DENY_REASON }, `${runner.kind} should deny unregistered call_mcp_tool`);

    // When the gate shuts down, the hook command fails closed via cindy-deny.json.
    serverGate.close();
    const afterClose = await runShellCommand(cmd, agentsDir, payload);
    assert.deepEqual(JSON.parse(afterClose.stdout), { decision: 'deny', reason: DENY_REASON });

    const invalidCommand = gate.writeReadGateHookAssets(agentsDir, {
      ...cfg,
      url: `http://127.0.0.1:${invalidGate.address().port}`,
      denyFile: 'cindy-deny.json',
    });
    for (const body of ['', 'unrecognized response\r\n']) {
      responseBody = body;
      const expectedRequestCount = requestCount + 1;
      const invalid = await runShellCommand(invalidCommand, agentsDir, payload, { CURL_HOME: curlHome });
      assert.equal(invalid.code, 0);
      assert.deepEqual(JSON.parse(invalid.stdout), { decision: 'deny', reason: DENY_REASON });
      assert.equal(requestCount, expectedRequestCount);
      assert.equal(receivedConfigHeader, undefined);
    }
  }
});
