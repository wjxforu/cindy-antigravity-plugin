'use strict';

/**
 * ACP engine entry for Cindy (`harnesses[].entry`).
 *
 * Cindy starts this file in raw-stdio mode, one process per task. It starts the
 * locally installed `agy acp` (session settings: no paid credits, no telemetry) and relays ACP,
 * adapting Antigravity's HTTP MCP support and adding steering on compatible versions.
 *   stdin  -> agy stdin    (ACP JSON-RPC from Cindy)
 *   agy stdout -> stdout   (ACP JSON-RPC to Cindy)
 *   agy stderr -> stderr   (diagnostics, ends up in the plugin log)
 * When Cindy closes stdin, agy's stdin is closed and agy exits on its own; when agy
 * exits, this process exits with the same code. When this process is asked to stop,
 * agy (and on Windows its whole process tree) is stopped first so nothing is orphaned.
 *
 * Started with `--cindy-remote-workspace` (the task's files and commands are on another
 * computer), the session runs under an agent without Antigravity's own file and command
 * tools, and the ACP messages are relayed by remote-workspace.js instead of byte for byte.
 * Nothing in the user's Antigravity settings is changed.
 */

const os = require('node:os');
const { attachSteering, lineTransform } = require('./agy-steering.js');
const { isSessionOpen } = require('./agy-mcp.js');
const { createMcpBudgetProxy, readMcpBudgetSettings } = require('./agy-mcp-budget.js');
const { ACP_ARGS, SKIP_PERMISSIONS_ARG, detectAgy, resolveAgy, spawnAgy, killTree } = require('./resolve-agy.js');
const { readSkipPermissions } = require('./agy-permissions.js');
const remoteWorkspace = require('./remote-workspace.js');

/** agy normally exits right after stdin closes; force it if it lingers. */
const STDIN_END_GRACE_MS = 5_000;
/** Cindy escalates to a hard kill 2 s after asking us to stop; stay inside that. */
const SIGNAL_GRACE_MS = 1_500;
const FLUSH_TIMEOUT_MS = 2_000;
const NOT_FOUND_EXIT_CODE = 127;

function exitAfterStderr(line, code) {
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    process.exit(code);
  };
  try {
    process.stderr.write(line + '\n', finish);
  } catch {
    finish();
  }
  setTimeout(finish, 1_000);
}

function describe(error) {
  if (!error) return 'unknown error';
  return error.code ? `${error.code}: ${error.message}` : String(error.message || error);
}

function exitCodeFor(code, signal) {
  if (typeof code === 'number') return code;
  if (signal && os.constants.signals[signal]) return 128 + os.constants.signals[signal];
  return 1;
}

async function run(agyPath) {
  const { readConfigPath, projectDirectories } = require('./project-directories.js');
  let configPath;
  try {
    configPath = readConfigPath();
  } catch (error) {
    process.stderr.write(`[agy-acp] Ignoring invalid local project settings: ${describe(error)}\n`);
  }

  const disabledBudget = process.env.AGY_ACP_DISABLE_MCP_BUDGET === '1';
  if (!disabledBudget) {
    try {
      readMcpBudgetSettings();
    } catch (error) {
      process.stderr.write(`[agy-acp] Ignoring invalid MCP budget settings: ${describe(error)}\n`);
    }
  }
  const mcpBudget = createMcpBudgetProxy({
    disabled: disabledBudget,
  });
  await mcpBudget.start();

  let skipPermissions = false;
  try {
    skipPermissions = readSkipPermissions();
  } catch (error) {
    process.stderr.write(`[agy-acp] Ignoring invalid permission settings: ${describe(error)}\n`);
  }

  let child;
  try {
    const acpArgs = skipPermissions ? [...ACP_ARGS, SKIP_PERMISSIONS_ARG] : ACP_ARGS;
    child = spawnAgy(agyPath, acpArgs, { stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (error) {
    mcpBudget.close();
    exitAfterStderr(`[agy-acp] Could not start Antigravity at ${agyPath} (${describe(error)}).`, NOT_FOUND_EXIT_CODE);
    return;
  }

  let initializeId;
  let sessionCapabilities;
  let childExited = false;
  let finished = false;
  let stopCode = null;
  let forceTimer = null;

  const finish = (code) => {
    if (finished) return;
    finished = true;
    clearTimeout(forceTimer);
    mcpBudget.close();
    detachSteering();
    const done = () => process.exit(code);
    if (process.stdout.writableLength > 0) {
      process.stdout.once('drain', done);
      setTimeout(done, FLUSH_TIMEOUT_MS);
    } else {
      done();
    }
  };

  const terminate = () => {
    if (childExited) return;
    if (process.platform === 'win32') {
      killTree(child);
      return;
    }
    killTree(child, 'SIGTERM');
    setTimeout(() => {
      if (!childExited) killTree(child, 'SIGKILL');
    }, SIGNAL_GRACE_MS).unref();
  };

  const stop = (signal) => {
    if (stopCode !== null) return;
    stopCode = 128 + (os.constants.signals[signal] || os.constants.signals.SIGTERM);
    mcpBudget.close();
    terminate();
    setTimeout(() => finish(stopCode), SIGNAL_GRACE_MS + 300).unref();
  };

  // agy -> Cindy. Frames end at LF; Unicode line separators may appear inside JSON strings.
  const output = lineTransform((line) => {
    let message;
    try { message = JSON.parse(line); } catch {}
    if (message?.id !== undefined && message.method === undefined && message.id === initializeId) {
      // agy 1.5.14 reports these under agentCapabilities; older shapes put them on the result.
      const agentCapabilities = message.result?.agentCapabilities ?? {};
      const capabilities = agentCapabilities.sessionCapabilities ?? agentCapabilities.session_capabilities
        ?? message.result?.sessionCapabilities ?? message.result?.session_capabilities;
      if (capabilities && typeof capabilities === 'object') sessionCapabilities = capabilities;
    }
    return line;
  });
  output.on('error', () => stop('SIGTERM'));
  output.pipe(process.stdout, { end: false });

  function reject(id, message) {
    output.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32602, message } }) + '\n');
  }

  // Cindy -> agy. Only a frame that opens a session is rewritten (for project directories and
  // trimmed local Cindy MCP budgets); every other frame keeps its original bytes.
  let input = process.stdin;
  if (configPath || !disabledBudget) {
    input = lineTransform((line) => {
      let request;
      try { request = JSON.parse(line); } catch { return line; }
      if (request?.method === 'initialize') {
        if (initializeId === undefined) initializeId = request.id;
        return line;
      }
      if (!isSessionOpen(request?.method)) return line;
      let nextParams = null;
      if (configPath) {
        let directories;
        try {
          directories = projectDirectories(configPath, request.params?.cwd);
        } catch (error) {
          reject(request.id, describe(error));
          return null;
        }
        if (directories.length) {
          if (!sessionCapabilities || !('additionalDirectories' in sessionCapabilities)) {
            reject(request.id, 'This Antigravity version does not accept additional directories; update the Antigravity CLI to open this project.');
            return null;
          }
          const existing = Array.isArray(request.params?.additionalDirectories) ? request.params.additionalDirectories : [];
          nextParams = {
            ...(request.params || {}),
            additionalDirectories: [...new Set([...existing, ...directories])],
          };
        }
      }
      const prevServers = request.params?.mcpServers;
      const nextServers = mcpBudget.rewriteServers(prevServers);
      if (nextServers !== prevServers) {
        nextParams = { ...(nextParams ?? request.params), mcpServers: nextServers };
      }
      if (!nextParams) return line;
      return JSON.stringify({ ...request, params: nextParams }) + '\n';
    });
    input.on('error', () => stop('SIGTERM'));
    process.stdin.pipe(input);
  }

  const detachSteering = attachSteering(input, output, child, () => stop('SIGTERM'));

  child.on('error', (error) => {
    if (child.pid === undefined) {
      // Never started (missing file, permission denied): there will be no exit event.
      childExited = true;
      finished = true;
      exitAfterStderr(`[agy-acp] Could not start Antigravity at ${agyPath} (${describe(error)}).`, NOT_FOUND_EXIT_CODE);
      return;
    }
    process.stderr.write(`[agy-acp] Antigravity process error: ${describe(error)}\n`);
  });

  child.on('exit', (code, signal) => {
    childExited = true;
    const status = stopCode !== null ? stopCode : exitCodeFor(code, signal);
    // Let the remaining stdout bytes reach Cindy, but don't wait forever for pipes
    // that a grandchild may still hold open.
    const closeTimer = setTimeout(() => finish(status), FLUSH_TIMEOUT_MS);
    child.once('close', () => {
      clearTimeout(closeTimer);
      finish(status);
    });
  });

  child.stdin.on('error', () => {
    // EPIPE after agy exited; the exit handler takes care of shutting down.
  });
  child.stderr.pipe(process.stderr, { end: false });

  process.stdin.on('end', () => {
    // pipe() has already ended agy's stdin; agy treats that as disconnect.
    if (childExited || forceTimer) return;
    forceTimer = setTimeout(terminate, STDIN_END_GRACE_MS);
    forceTimer.unref();
  });
  process.stdout.on('error', () => {
    // Cindy stopped reading: nobody can receive ACP output any more.
    stop('SIGTERM');
  });

  const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'];
  if (process.platform === 'win32') signals.push('SIGBREAK');
  for (const signal of signals) process.on(signal, () => stop(signal));
  process.on('disconnect', () => stop('SIGTERM'));
  process.on('uncaughtException', (error) => {
    try {
      process.stderr.write(`[agy-acp] internal error: ${describe(error)}\n`);
    } catch {
      // ignore
    }
    stop('SIGTERM');
  });
  // Last line of defence for any exit path: never leave agy running.
  process.on('exit', () => {
    if (!childExited) killTree(child, 'SIGKILL');
  });
}

const NOT_FOUND_MESSAGE =
  '[agy-acp] The Antigravity CLI (agy) was not found on this computer. Install it from https://antigravity.google, then start the task again.';

/**
 * The project is on another computer: only an agy that is known to honour the restricted agent
 * may run the task. Any doubt ends here, before agy sees a single message.
 */
async function runRemoteWorkspace() {
  const found = await detectAgy();
  if (!found.path) {
    exitAfterStderr(NOT_FOUND_MESSAGE, NOT_FOUND_EXIT_CODE);
    return;
  }
  if (!found.available) {
    exitAfterStderr(`[agy-acp] The Antigravity CLI at ${found.path} could not be run (${found.detail || 'unknown reason'}).`, NOT_FOUND_EXIT_CODE);
    return;
  }
  if (!remoteWorkspace.versionSupported(found.version)) {
    exitAfterStderr(
      `[agy-acp] Antigravity ${found.version || '(unknown version)'} cannot run a task whose files are on another computer; it needs ${remoteWorkspace.MIN_VERSION.join('.')} or later. It was not started.`,
      remoteWorkspace.REMOTE_WORKSPACE_EXIT_CODE,
    );
    return;
  }
  remoteWorkspace.startRemoteWorkspace(found.path, {
    acpArgs: ACP_ARGS,
    guest: remoteWorkspace.isGuestWorkspaceLaunch(process.argv),
    spawnAgy,
    killTree,
    exitAfterStderr,
    describe,
    exitCodeFor,
    notFoundExitCode: NOT_FOUND_EXIT_CODE,
    timings: { stdinEndGrace: STDIN_END_GRACE_MS, signalGrace: SIGNAL_GRACE_MS, flush: FLUSH_TIMEOUT_MS },
  });
}

if (remoteWorkspace.isRemoteWorkspaceLaunch(process.argv)) {
  runRemoteWorkspace();
} else {
  const agyPath = resolveAgy();
  if (agyPath) {
    run(agyPath).catch((error) => {
      exitAfterStderr(`[agy-acp] Failed to start Antigravity bridge (${describe(error)}).`, NOT_FOUND_EXIT_CODE);
    });
  } else exitAfterStderr(NOT_FOUND_MESSAGE, NOT_FOUND_EXIT_CODE);
}
