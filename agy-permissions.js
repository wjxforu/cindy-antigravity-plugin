'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { isObject } = require('./agy-mcp.js');
const { SKIP_PERMISSIONS_ARG } = require('./resolve-agy.js');

function permissionSettingsPath() {
  return path.join(os.homedir(), '.config', 'cindy-antigravity', 'permissions.json');
}

function normalizePermissionSettings(raw) {
  if (!isObject(raw)) throw new Error('Expected a permission settings object.');
  if (typeof raw.skipPermissions !== 'boolean') throw new Error('Expected skipPermissions to be a boolean.');
  return raw.skipPermissions;
}

function readSkipPermissions({ fallback = false } = {}) {
  try {
    const parsed = JSON.parse(fs.readFileSync(permissionSettingsPath(), 'utf8'));
    return normalizePermissionSettings(parsed);
  } catch (error) {
    if (error.code === 'ENOENT' || fallback) return false;
    throw error;
  }
}

function permissionSettings({ action, skipPermissions } = {}) {
  if (action === 'list') {
    return { skipPermissions: readSkipPermissions({ fallback: false }) };
  }
  const filePath = permissionSettingsPath();
  if (action === 'reset') {
    let existed = true;
    try {
      fs.unlinkSync(filePath);
    } catch (error) {
      if (error.code === 'ENOENT') existed = false;
      else throw error;
    }
    return { skipPermissions: false, changed: existed };
  }
  if (action !== 'save') throw new Error('Unknown permission settings action.');
  if (typeof skipPermissions !== 'boolean') throw new Error('Expected skipPermissions to be a boolean.');

  let prev = null;
  try {
    prev = readSkipPermissions({ fallback: false });
  } catch {
    prev = null;
  }

  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporary = filePath + '.' + randomUUID();
  try {
    fs.writeFileSync(temporary, JSON.stringify({ skipPermissions }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, filePath);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  return { skipPermissions, changed: prev !== skipPermissions };
}

module.exports = {
  SKIP_PERMISSIONS_ARG,
  readSkipPermissions,
  permissionSettings,
};
