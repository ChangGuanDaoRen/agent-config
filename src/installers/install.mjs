// 资产安装与更新：本地目录引用或 Git 克隆到本地状态目录，锁定 commit/内容哈希；写入原子化并保留旧版本备份。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { ConfigError, assertConfig } from '../errors.mjs';
import { atomicReplaceDir, backupFile, ensureDir, hashPath, listFileHashes, relativeToHome, resolveFromHome } from '../util/fs.mjs';
import { defaultVars, expandTemplate } from '../config/paths.mjs';
import { assetKey, effectiveSource } from '../manifests/load.mjs';
import { getLockEntry, lockInstalledPath, removeLockEntry, setLockEntry, sourceDescriptor } from '../lockfile/lock.mjs';
import { snapshotAsset } from '../catalog/snapshot.mjs';

function runGit(args, cwd) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 120000,
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    }).trim();
  } catch (error) {
    const stderr = String(error?.stderr ?? error?.message ?? error).trim();
    throw new ConfigError('GIT_FAILED', `git ${args[0]} 失败：${stderr.slice(0, 500)}`);
  }
}

function gitHeadOf(localPath) {
  try {
    return runGit(['rev-parse', 'HEAD'], localPath) || null;
  } catch {
    return null;
  }
}

export function sourcePathForLocal(asset, home, vars = {}) {
  const source = effectiveSource(asset);
  if (!source) throw new ConfigError('ASSET_NO_SOURCE', `${assetKey(asset)} 没有本地/Git来源`);
  const base = path.resolve(home, expandTemplate(source.path, { ...defaultVars(home), ...vars }));
  return source.subpath ? path.resolve(base, source.subpath) : base;
}

function assertSourceExists(target, asset) {
  if (!fs.existsSync(target)) throw new ConfigError('ASSET_SOURCE_MISSING', `${assetKey(asset)} 来源不存在：${target}`);
  return target;
}

function gitCloneAsset(asset, home, vars = {}) {
  const source = effectiveSource(asset);
  const expandedUrl = expandTemplate(source.url, { ...defaultVars(home), ...vars });
  const looksLocal = !/^[a-z][a-z0-9+.-]*:\/\//i.test(expandedUrl) && !/^[^@]+@[^:]+:/.test(expandedUrl);
  const url = looksLocal ? path.resolve(home, expandedUrl) : expandedUrl;
  const tmpRoot = path.join(home, 'state', 'tmp');
  ensureDir(tmpRoot);
  const work = path.join(tmpRoot, `${asset.type}-${asset.id}-${process.pid}-${crypto.randomBytes(3).toString('hex')}`);
  ensureDir(work);
  const cloneDir = path.join(work, 'repo');
  try {
    runGit(['clone', '--quiet', url, cloneDir]);
    const ref = source.ref ?? 'HEAD';
    let commit;
    try {
      commit = runGit(['rev-parse', `${ref}^{commit}`], cloneDir);
    } catch {
      throw new ConfigError('GIT_REF_UNKNOWN', `${assetKey(asset)} 找不到 Git ref：${ref}`);
    }
    runGit(['checkout', '--quiet', commit], cloneDir);
    fs.rmSync(path.join(cloneDir, '.git'), { recursive: true, force: true });
    const assetDir = source.subpath ? path.resolve(cloneDir, source.subpath) : cloneDir;
    assertConfig(fs.existsSync(assetDir), 'ASSET_SOURCE_MISSING', `${assetKey(asset)} 克隆中找不到 subpath：${source.subpath}`);
    const dest = path.join(home, 'state', 'installed', asset.type, asset.id);
    const backupDir = path.join(home, 'state', 'backups', asset.type);
    ensureDir(path.dirname(dest));
    const { backup } = atomicReplaceDir(cloneDir, dest, { backupDir });
    const installedAssetDir = source.subpath ? path.resolve(dest, source.subpath) : dest;
    return { installedAssetDir, commit, backup };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

/** 计算并返回资产当前来源信息（不写 lockfile）。 */
export function resolveAssetSource(asset, home, vars = {}) {
  const source = effectiveSource(asset);
  if (!source) throw new ConfigError('ASSET_NO_SOURCE', `${assetKey(asset)} 没有本地/Git来源，无需安装锁定`);
  if (source.type === 'local') {
    const base = path.resolve(home, expandTemplate(source.path, { ...defaultVars(home), ...vars }));
    const assetDir = assertSourceExists(source.subpath ? path.resolve(base, source.subpath) : base, asset);
    const commit = gitHeadOf(base);
    const hashOptions = { ignorePatterns: asset.ignorePatterns };
    const contentHash = hashPath(assetDir, hashOptions);
    return { kind: 'local', assetDir, installedPath: relativeToHome(home, assetDir), commit, contentHash, files: listFileHashes(assetDir, hashOptions), backup: '' };
  }
  const cloned = gitCloneAsset(asset, home, vars);
  const hashOptions = { ignorePatterns: asset.ignorePatterns };
  const contentHash = hashPath(cloned.installedAssetDir, hashOptions);
  return {
    kind: 'git',
    assetDir: cloned.installedAssetDir,
    installedPath: relativeToHome(home, cloned.installedAssetDir),
    commit: cloned.commit,
    contentHash,
    files: listFileHashes(cloned.installedAssetDir, hashOptions),
    backup: cloned.backup,
  };
}

const MAX_LOCK_FILES = 2000;

function lockEntryFrom(asset, resolved) {
  const files = resolved.files && Object.keys(resolved.files).length <= MAX_LOCK_FILES ? resolved.files : null;
  return {
    source: sourceDescriptor(effectiveSource(asset)),
    installedPath: resolved.installedPath,
    commit: resolved.commit ?? null,
    contentHash: resolved.contentHash,
    version: asset.version ?? null,
    installKind: resolved.kind,
    ...(files ? { files } : {}),
    ...(asset.localOverride ? { override: true } : {}),
  };
}

export function installAsset(home, asset, { force = false, vars = {} } = {}) {
  const key = assetKey(asset);
  const existing = getLockEntry(home, asset);
  if (existing && !force) {
    const installed = lockInstalledPath(home, existing);
    const stillThere = installed && fs.existsSync(installed);
    const sameSource = JSON.stringify(existing.source) === JSON.stringify(sourceDescriptor(effectiveSource(asset)));
    if (stillThere && sameSource) {
      let drift = false;
        try { drift = hashPath(installed, { ignorePatterns: asset.ignorePatterns }) !== existing.contentHash; } catch { drift = true; }
      return { key, status: 'already-installed', drift, entry: existing };
    }
  }
  if (existing) snapshotAsset(home, asset, existing, { installedDir: existing.installKind === 'git' ? lockInstalledPath(home, existing) : '' });
  const resolved = resolveAssetSource(asset, home, vars);
  const entry = setLockEntry(home, asset, lockEntryFrom(asset, resolved));
  return { key, status: 'installed', drift: false, entry, backup: resolved.backup ?? '' };
}

export function updateAsset(home, asset, { vars = {} } = {}) {
  const key = assetKey(asset);
  const previous = getLockEntry(home, asset);
  if (previous) snapshotAsset(home, asset, previous, { installedDir: previous.installKind === 'git' ? lockInstalledPath(home, previous) : '' });
  const resolved = resolveAssetSource(asset, home, vars);
  const entry = setLockEntry(home, asset, lockEntryFrom(asset, resolved));
  const changed = !previous || previous.contentHash !== entry.contentHash || previous.commit !== entry.commit;
  return { key, status: changed ? 'updated' : 'unchanged', entry, previous, backup: resolved.backup ?? '' };
}

export function uninstallAsset(home, asset, { keepFiles = true } = {}) {
  const key = assetKey(asset);
  const entry = getLockEntry(home, asset);
  if (!entry) return { key, status: 'not-installed' };
  if (!keepFiles && entry.installKind === 'git') {
    const dir = path.join(home, 'state', 'installed', asset.type, asset.id);
    if (fs.existsSync(dir)) {
      const backupDir = path.join(home, 'state', 'backups', asset.type);
      ensureDir(backupDir);
      const target = path.join(backupDir, `${asset.id}.removed-${Date.now()}`);
      fs.renameSync(dir, target);
    }
  }
  removeLockEntry(home, asset);
  return { key, status: 'uninstalled' };
}

/** 校验锁定条目与当前安装内容是否一致；返回 {ok, code, message, installed}。 */
export function verifyLockedAsset(home, asset, entry) {
  if (!entry) return { ok: false, code: 'ASSET_NOT_INSTALLED', message: `${assetKey(asset)} 尚未安装` };
  const installed = lockInstalledPath(home, entry);
  if (!installed || !fs.existsSync(installed)) return { ok: false, code: 'ASSET_FILES_MISSING', message: `${assetKey(asset)} 安装路径不存在：${installed || '(空)'}` };
  let hash;
    try { hash = hashPath(installed, { ignorePatterns: asset.ignorePatterns }); } catch (error) { return { ok: false, code: 'ASSET_UNREADABLE', message: `${assetKey(asset)} 无法读取：${error?.message ?? error}` }; }
  if (hash !== entry.contentHash) {
    return { ok: false, code: 'LOCK_DRIFT', message: `${assetKey(asset)} 内容与锁定哈希不一致（需要 agent-config update ${asset.type}:${asset.id}）`, installed };
  }
  return { ok: true, installed };
}
