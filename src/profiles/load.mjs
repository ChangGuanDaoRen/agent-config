// Host Profile：描述某个 Host 启用哪些 MCP/Skills/Rules 以及配置目标路径；与资产 Manifest 分开。
import fs from 'node:fs';
import path from 'node:path';
import { ConfigError, assertConfig } from '../errors.mjs';
import { atomicWriteJson, backupFile, readJsonStrict } from '../util/fs.mjs';
import { normalizeType } from '../manifests/load.mjs';

const HOST_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ENABLE_KEYS = { mcp: 'mcps', skill: 'skills', rule: 'rules' };

export function profileFile(home, host) {
  assertConfig(HOST_RE.test(String(host ?? '')), 'PROFILE_BAD_HOST', `Host 名不合法：${host}`);
  return path.join(home, 'profiles', `${host}.json`);
}

export function listProfiles(home) {
  const dir = path.join(home, 'profiles');
  try {
    return fs.readdirSync(dir).filter((name) => name.endsWith('.json') && !name.startsWith('.')).sort().map((name) => name.replace(/\.json$/, ''));
  } catch {
    return [];
  }
}

function validateProfile(profile, file, hostFromFile = '') {
  assertConfig(profile && typeof profile === 'object' && !Array.isArray(profile), 'PROFILE_INVALID', `${file} 顶层必须是对象`);
  assertConfig(profile.schemaVersion === undefined || profile.schemaVersion === 1, 'PROFILE_VERSION_UNSUPPORTED', `${file} schemaVersion 只支持 1`);
  const host = String(profile.host ?? hostFromFile);
  assertConfig(HOST_RE.test(host), 'PROFILE_BAD_HOST', `${file} host 名不合法`);
  if (hostFromFile) assertConfig(host === hostFromFile, 'PROFILE_HOST_MISMATCH', `${file} host 字段与文件名不一致`);
  assertConfig(profile.enable && typeof profile.enable === 'object', 'PROFILE_NO_ENABLE', `${file} 缺少 enable`);
  const enable = {};
  for (const [type, key] of Object.entries(ENABLE_KEYS)) {
    const list = profile.enable[key] ?? [];
    assertConfig(Array.isArray(list), 'PROFILE_BAD_ENABLE', `${file} enable.${key} 必须是数组`);
    const unique = [...new Set(list.map(String))];
    enable[key] = unique;
  }
  const targets = profile.targets && typeof profile.targets === 'object' ? profile.targets : {};
  return { ...profile, schemaVersion: profile.schemaVersion ?? 1, host, enable, targets };
}

export function loadProfile(home, host) {
  const file = profileFile(home, host);
  const parsed = readJsonStrict(file, { optional: false });
  return validateProfile(parsed, file, host);
}

export function saveProfile(home, host, profile, { backup = true } = {}) {
  const file = profileFile(home, host);
  const normalized = validateProfile(profile, file, host);
  if (backup) backupFile(file, { backupDir: path.join(home, 'state', 'backups', 'profiles') });
  atomicWriteJson(file, { ...normalized, schemaVersion: 1 });
  return normalized;
}

export function setEnabled(home, host, type, id, enabled) {
  const normalizedType = normalizeType(type);
  assertConfig(normalizedType && ENABLE_KEYS[normalizedType], 'PROFILE_BAD_TYPE', `未知资产类型：${type}`);
  const key = ENABLE_KEYS[normalizedType];
  const profile = loadProfile(home, host);
  const current = new Set(profile.enable[key]);
  if (enabled) current.add(String(id)); else current.delete(String(id));
  profile.enable[key] = [...current].sort();
  return saveProfile(home, host, profile);
}

export function enableAsset(home, host, type, id) { return setEnabled(home, host, type, id, true); }
export function disableAsset(home, host, type, id) { return setEnabled(home, host, type, id, false); }

export function isEnabled(profile, type, id) {
  const key = ENABLE_KEYS[normalizeType(type)];
  return Boolean(key && Array.isArray(profile.enable?.[key]) && profile.enable[key].includes(id));
}

export function enabledIds(profile, type) {
  const key = ENABLE_KEYS[normalizeType(type)];
  return key ? [...(profile.enable?.[key] ?? [])] : [];
}
