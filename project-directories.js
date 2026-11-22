'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');

const settingsPath = path.join(os.homedir(), '.config', 'cindy-antigravity', 'settings.json');

function validateConfigPath(value) {
  if (typeof value !== 'string') throw new Error('Expected a configuration file path.');
  if (value === '') return;
  const normalized = path.normalize(value);
  if (!value.trim() || path.parse(value).root || normalized === '.' || normalized === '..'
    || normalized.startsWith('..' + path.sep) || value.includes(String.fromCharCode(0))) {
    throw new Error('Enter a file path inside the main project directory.');
  }
}

function readConfigPath() {
  try {
    const { configPath } = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    validateConfigPath(configPath);
    return configPath;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function contains(root, candidate) {
  const relative = path.relative(root, candidate);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

function git(dir, args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  if (process.platform !== 'win32') {
    env.PATH = [env.PATH, '/usr/bin', '/bin'].filter(Boolean).join(path.delimiter);
  }
  return execFileSync('git', ['-C', dir, ...args], {
    env, encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'],
  });
}

function mainProjectDirectory(cwd) {
  const lineEnd = process.platform === 'win32' ? /\r?\n$/ : /\n$/;
  let checkout;
  try {
    checkout = fs.realpathSync(git(cwd, ['rev-parse', '--show-toplevel']).replace(lineEnd, ''));
  } catch {
    // If Git is unavailable, use an ordinary repository root or a non-Git task directory.
    for (let candidate = cwd; ; candidate = path.dirname(candidate)) {
      const dotGit = fs.statSync(path.join(candidate, '.git'), { throwIfNoEntry: false });
      if (dotGit) return dotGit.isDirectory() ? candidate : null;
      if (fs.existsSync(path.join(candidate, 'HEAD')) && fs.existsSync(path.join(candidate, 'objects'))) return null;
      if (path.dirname(candidate) === candidate) return cwd;
    }
  }
  const gitDirectory = (option) => fs.realpathSync(path.resolve(cwd, git(cwd, ['rev-parse', option]).replace(lineEnd, '')));
  if (gitDirectory('--git-dir') === gitDirectory('--git-common-dir')) return checkout;

  const records = git(checkout, ['worktree', 'list', '--porcelain', '-z']).split('\0\0');
  if (records[0].split('\0').includes('bare')) return null;
  const worktrees = records.map((record) => record.split('\0')[0])
    .filter((field) => field.startsWith('worktree ')).map((field) => path.resolve(field.slice(9)));
  if (!worktrees.includes(checkout)) throw new Error('Could not verify linked Git worktree: ' + checkout);
  return fs.realpathSync(worktrees[0]);
}

function directory(value, base) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Expected a directory path');
  const target = fs.realpathSync(path.resolve(base, value));
  if (!fs.statSync(target).isDirectory()) throw new Error('Expected a directory: ' + target);
  return target;
}

function projectDirectories(configPath, workingDirectory) {
  if (!configPath || !path.isAbsolute(workingDirectory || '')) return [];
  const root = mainProjectDirectory(fs.realpathSync(workingDirectory));
  if (!root) return [];
  validateConfigPath(configPath);
  const entry = path.resolve(root, configPath);
  let config;
  try {
    config = fs.realpathSync(entry);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  if (!contains(root, config) || !fs.statSync(config).isFile()) {
    throw new Error('Project configuration must be a file inside ' + root);
  }
  const { addDirs } = JSON.parse(fs.readFileSync(config, 'utf8'));
  if (!Array.isArray(addDirs)) throw new Error('Expected addDirs in ' + config);
  return [...new Set(addDirs.map((item) => directory(item, root)))];
}

function projectSettings({ action, configPath, expectedConfigPath }) {
  const current = readConfigPath();
  if (action === 'list') return { configPath: current };
  if (action !== 'save') throw new Error('Unknown project settings action.');
  validateConfigPath(configPath);
  if (current !== expectedConfigPath) return { configPath: current, conflict: true };

  fs.mkdirSync(path.dirname(settingsPath), { recursive: true, mode: 0o700 });
  const temporary = settingsPath + '.' + randomUUID();
  try {
    fs.writeFileSync(temporary, JSON.stringify({ configPath }, null, 2) + '\n', {
      mode: 0o600, flag: 'wx',
    });
    fs.renameSync(temporary, settingsPath);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  return { configPath, changed: true };
}

module.exports = { readConfigPath, projectDirectories, projectSettings };
