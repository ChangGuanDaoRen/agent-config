// agent-config 公共 API：资产清单/Profile/Lockfile/安装/Doctor/Host Adapter；不启动 MCP 进程、不执行 Workflow。
export * from './errors.mjs';
export * from './config/paths.mjs';
export * from './util/fs.mjs';
export * from './manifests/load.mjs';
export * from './profiles/load.mjs';
export * from './lockfile/lock.mjs';
export * from './installers/install.mjs';
export * from './doctor/doctor.mjs';
export * from './adapters/index.mjs';

import { resolveHome } from './config/paths.mjs';
import { loadManifests, findAsset } from './manifests/load.mjs';
import { readLock } from './lockfile/lock.mjs';
import { listProfiles, loadProfile } from './profiles/load.mjs';
import { readHostState, syncHost } from './adapters/index.mjs';
import { installAsset, updateAsset, uninstallAsset } from './installers/install.mjs';
import { doctor } from './doctor/doctor.mjs';

export function createContext(homeInput) {
  const home = resolveHome(homeInput);
  const loaded = loadManifests(home);
  return { home, manifests: loaded.manifests, byId: loaded.byId, errors: loaded.errors, lock: readLock(home) };
}

export function listAssets(homeInput, { type = '' } = {}) {
  const ctx = createContext(homeInput);
  const assets = [];
  for (const assetType of ['mcp', 'skill', 'rule', 'agent']) {
    if (type && assetType !== type) continue;
    for (const asset of Object.values(ctx.manifests[assetType]?.assets ?? {})) {
      const entry = ctx.lock.assets[`${asset.type}:${asset.id}`] ?? null;
      assets.push({
        key: `${asset.type}:${asset.id}`,
        id: asset.id,
        type: asset.type,
        description: asset.description,
        source: asset.source,
        version: asset.version ?? null,
        installed: Boolean(entry),
        commit: entry?.commit ?? null,
        contentHash: entry?.contentHash ?? null,
        enabledHosts: listProfiles(homeInput).filter((host) => {
          try {
            const profile = loadProfile(ctx.home, host);
            const listKey = { mcp: 'mcps', skill: 'skills', rule: 'rules', agent: 'agents' }[asset.type];
            return (profile.enable[listKey] ?? []).includes(asset.id);
          } catch { return false; }
        }),
      });
    }
  }
  return { home: ctx.home, assets, errors: ctx.errors };
}

export function statusAll(homeInput, { host = '' } = {}) {
  const ctx = createContext(homeInput);
  const hosts = host ? [host] : listProfiles(ctx.home);
  const profiles = hosts.map((name) => {
    try {
      const profile = loadProfile(ctx.home, name);
      return { ok: true, profile: readHostState(ctx.home, ctx, profile) };
    } catch (error) {
      return { ok: false, host: name, error: String(error?.message ?? error), code: error?.code ?? 'ERROR' };
    }
  });
  return { home: ctx.home, assets: Object.values(ctx.lock.assets), profiles };
}

export function installByKey(homeInput, key, options = {}) {
  const ctx = createContext(homeInput);
  const asset = findAsset(ctx, key);
  return installAsset(ctx.home, asset, options);
}

export function updateByKey(homeInput, key, options = {}) {
  const ctx = createContext(homeInput);
  const asset = findAsset(ctx, key);
  return updateAsset(ctx.home, asset, options);
}

export function uninstallByKey(homeInput, key, options = {}) {
  const ctx = createContext(homeInput);
  const asset = findAsset(ctx, key);
  return uninstallAsset(ctx.home, asset, options);
}

export function syncProfiles(homeInput, { host = '', dryRun = false } = {}) {
  const ctx = createContext(homeInput);
  const hosts = host ? [host] : listProfiles(ctx.home);
  const results = [];
  for (const name of hosts) {
    const profile = loadProfile(ctx.home, name);
    results.push(syncHost(ctx.home, ctx, profile, { dryRun }));
  }
  return { home: ctx.home, dryRun, results };
}

export { doctor };
