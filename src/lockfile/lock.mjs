// Lockfile：记录已安装资产锁定的提交/内容哈希/安装路径，保证同步与启动不会无条件追最新版本。
import path from 'node:path';
import { ConfigError, assertConfig } from '../errors.mjs';
import { atomicWriteJson, backupFile, ensureDir, readJsonStrict, relativeToHome, resolveFromHome } from '../util/fs.mjs';
import { assetKey } from '../manifests/load.mjs';

export const LOCK_FILE = 'agent-lock.json';

export function lockFile(home) {
  return path.join(home, LOCK_FILE);
}

export function createEmptyLock() {
  return { schemaVersion: 1, assets: {} };
}

export function readLock(home) {
  const file = lockFile(home);
  const parsed = readJsonStrict(file, { optional: true });
  if (parsed === null) return createEmptyLock();
  assertConfig(parsed && typeof parsed === 'object' && !Array.isArray(parsed), 'LOCK_INVALID', 'agent-lock.json 顶层必须是对象');
  assertConfig(parsed.schemaVersion === undefined || parsed.schemaVersion === 1, 'LOCK_VERSION_UNSUPPORTED', 'agent-lock.json schemaVersion 只支持 1');
  assertConfig(parsed.assets && typeof parsed.assets === 'object', 'LOCK_INVALID', 'agent-lock.json 缺少 assets');
  return { schemaVersion: 1, assets: { ...parsed.assets } };
}

export function writeLock(home, lock, { backup = true } = {}) {
  const file = lockFile(home);
  if (backup) backupFile(file, { backupDir: path.join(home, 'state', 'backups', 'lockfile') });
  const sorted = {};
  for (const key of Object.keys(lock.assets ?? {}).sort()) sorted[key] = lock.assets[key];
  const next = { schemaVersion: 1, assets: sorted };
  atomicWriteJson(file, next);
  return next;
}

export function getLockEntry(home, assetOrKey) {
  const key = typeof assetOrKey === 'string' ? assetOrKey : assetKey(assetOrKey);
  const lock = readLock(home);
  return lock.assets[key] ?? null;
}

export function setLockEntry(home, asset, entry) {
  const lock = readLock(home);
  const key = assetKey(asset);
  const previous = lock.assets[key] ?? null;
  lock.assets[key] = {
    assetId: asset.id,
    type: asset.type,
    source: asset.source ?? null,
    ...entry,
    ...(previous?.installedAt ? { installedAt: previous.installedAt } : {}),
    updatedAt: new Date().toISOString(),
  };
  writeLock(home, lock);
  return lock.assets[key];
}

export function removeLockEntry(home, assetOrKey) {
  const key = typeof assetOrKey === 'string' ? assetOrKey : assetKey(assetOrKey);
  const lock = readLock(home);
  if (!lock.assets[key]) return false;
  delete lock.assets[key];
  writeLock(home, lock);
  return true;
}

export function lockInstalledPath(home, entry) {
  if (!entry?.installedPath) return '';
  return resolveFromHome(home, entry.installedPath);
}

export function relativeInstalledPath(home, target) {
  return relativeToHome(home, target);
}

export function sourceDescriptor(source) {
  if (!source) return null;
  return source.type === 'local'
    ? { type: 'local', path: source.path, ...(source.subpath ? { subpath: source.subpath } : {}) }
    : { type: 'git', url: source.url, ref: source.ref ?? null, ...(source.subpath ? { subpath: source.subpath } : {}) };
}

export function assertLockedEntry(home, asset, entry) {
  if (!entry) throw new ConfigError('ASSET_NOT_INSTALLED', `${assetKey(asset)} 尚未安装（先运行 agent-config install ${asset.type}:${asset.id}）`);
  const installed = lockInstalledPath(home, entry);
  if (!installed || !path.isAbsolute(installed)) throw new ConfigError('LOCK_BAD_PATH', `${assetKey(asset)} 安装路径无效`);
  return installed;
}
