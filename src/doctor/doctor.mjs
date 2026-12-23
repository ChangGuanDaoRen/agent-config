// doctor：检查 Manifest / Profile / Lockfile / 安装路径与内容哈希；只读，不修改任何文件。
import fs from 'node:fs';
import path from 'node:path';
import { defaultVars, expandTemplate } from '../config/paths.mjs';
import { loadManifests, assetKey, effectiveSource, mcpRequiresInstall } from '../manifests/load.mjs';
import { enabledIds, listProfiles, loadProfile } from '../profiles/load.mjs';
import { lockInstalledPath, readLock } from '../lockfile/lock.mjs';
import { verifyLockedAsset } from '../installers/install.mjs';
import { catalogIssues } from '../catalog/catalog.mjs';

function sourceDescriptorFor(asset) {
  const source = effectiveSource(asset);
  if (!source) return null;
  return source.type === 'local'
    ? { type: 'local', path: source.path, ...(source.subpath ? { subpath: source.subpath } : {}) }
    : { type: 'git', url: source.url, ref: source.ref ?? null, ...(source.subpath ? { subpath: source.subpath } : {}) };
}

export function doctor({ home }) {
  const issues = [];
  const add = (severity, code, message, extra = {}) => issues.push({ severity, code, message, ...extra });
  const loaded = loadManifests(home);
  for (const error of loaded.errors) add('error', error.code, error.message, error.id ? { asset: error.id } : {});

  const lock = readLock(home);
  const lockKeys = new Set(Object.keys(lock.assets));
  const manifestKeys = new Set();

  for (const type of ['mcp', 'skill', 'rule', 'agent']) {
    for (const asset of Object.values(loaded.manifests[type]?.assets ?? {})) {
      const key = assetKey(asset);
      manifestKeys.add(key);
      const entry = lock.assets[key] ?? null;
      const source = effectiveSource(asset);
      if (source && source.type === 'local') {
        try {
          const base = path.resolve(home, expandTemplate(source.path, defaultVars(home)));
          const target = source.subpath ? path.resolve(base, source.subpath) : base;
          if (!fs.existsSync(target)) add('error', 'ASSET_SOURCE_MISSING', `${key} 本地来源不存在：${target}`, { asset: key });
        } catch (error) {
          add('error', 'PATH_VAR_MISSING', `${key} 来源路径变量无法展开：${error?.message ?? error}`, { asset: key });
        }
      }
      if (type === 'agent') continue; // Agent 声明资产不要求安装锁定；只校验声明与来源存在性
      const needsLock = type !== 'mcp' || mcpRequiresInstall(asset);
      if (!needsLock) continue;
      if (!entry) {
        add('warning', 'ASSET_NOT_INSTALLED', `${key} 尚未安装（agent-config install ${type}:${asset.id}）`);
      } else {
        const check = verifyLockedAsset(home, asset, entry);
        if (!check.ok) add(check.code === 'LOCK_DRIFT' ? 'warning' : 'error', check.code, check.message, { asset: key });
        if (JSON.stringify(entry.source) !== JSON.stringify(sourceDescriptorFor(asset))) add('error', 'LOCK_SOURCE_MISMATCH', `${key} 锁定来源与 Manifest 不一致（需要重新 install 或 update）`, { asset: key });
      }
    }
  }
  for (const key of lockKeys) {
    if (!manifestKeys.has(key)) add('warning', 'LOCK_ORPHAN', `锁文件中的 ${key} 已不在 Manifest 中`);
  }

  // 统一目录检查：依赖缺失/依赖环/重复来源。
  for (const issue of catalogIssues(home)) {
    add(issue.severity ?? 'warning', issue.code, issue.message, issue.asset ? { asset: issue.asset } : {});
  }

  const vars = defaultVars(home);
  const profiles = listProfiles(home);
  for (const host of profiles) {
    let profile;
    try {
      profile = loadProfile(home, host);
    } catch (error) {
      add('error', error?.code ?? 'PROFILE_INVALID', String(error?.message ?? error), { host });
      continue;
    }
    for (const [type, keyName] of [['mcp', 'mcps'], ['skill', 'skills'], ['rule', 'rules']]) {
      for (const id of enabledIds(profile, type)) {
        const asset = loaded.manifests[type]?.assets?.[id];
        if (!asset) {
          add('error', 'PROFILE_UNKNOWN_ASSET', `${host} 启用了不存在的 ${type}:${id}`, { host, asset: `${type}:${id}` });
          continue;
        }
        const needsLock = type !== 'mcp' || mcpRequiresInstall(asset);
        if (needsLock && !lock.assets[assetKey(asset)]) add('warning', 'PROFILE_ASSET_NOT_INSTALLED', `${host} 启用的 ${type}:${id} 尚未安装`, { host, asset: assetKey(asset) });
      }
    }
    for (const [name, value] of Object.entries(profile.targets ?? {})) {
      if (typeof value !== 'string' || value === '') continue;
      try { expandTemplate(value, vars); } catch (error) {
        add('error', 'PROFILE_TARGET_VAR_MISSING', `${host} targets.${name} 变量无法展开：${error?.message ?? error}`, { host });
      }
    }
  }

  const errors = issues.filter((item) => item.severity === 'error');
  const warnings = issues.filter((item) => item.severity === 'warning');
  return { ok: errors.length === 0, home, issues, errors, warnings, counts: { manifests: manifestKeys.size, profiles: profiles.length, lockEntries: lockKeys.size } };
}
