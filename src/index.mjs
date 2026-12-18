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
export * from './catalog/catalog.mjs';
export * from './catalog/snapshot.mjs';

import { resolveHome } from './config/paths.mjs';
import { loadManifests, findAsset } from './manifests/load.mjs';
import { readLock } from './lockfile/lock.mjs';
import { listProfiles, loadProfile } from './profiles/load.mjs';
import { readHostState, syncHost } from './adapters/index.mjs';
import { installAsset, updateAsset, uninstallAsset } from './installers/install.mjs';
import { doctor } from './doctor/doctor.mjs';
import { buildCatalog, findCatalogEntry, inspectAsset, diffAsset, rollbackAsset } from './catalog/catalog.mjs';

export function createContext(homeInput) {
  const home = resolveHome(homeInput);
  const loaded = loadManifests(home);
  return { home, manifests: loaded.manifests, byId: loaded.byId, errors: loaded.errors, lock: readLock(home) };
}

/** 统一资产目录（含 Source/Adapter/Mount/LoadPolicy/ExecutionModel/信任/状态/来源追踪）。 */
export function catalogAll(homeInput, { type = '' } = {}) {
  const home = resolveHome(homeInput);
  const catalog = buildCatalog(home);
  return {
    home,
    entries: type ? catalog.entries.filter((entry) => entry.type === type) : catalog.entries,
    issues: catalog.issues,
  };
}

export function listAssets(homeInput, { type = '' } = {}) {
  const catalog = catalogAll(homeInput, { type });
  const assets = catalog.entries.map((entry) => ({
    key: entry.key,
    id: entry.id,
    name: entry.name,
    type: entry.type,
    description: entry.description,
    source: entry.source,
    sourceRef: entry.sourceRef,
    version: entry.version,
    installed: Boolean(entry.provenance.lockEntry),
    commit: entry.commit,
    contentHash: entry.contentHash,
    enabledHosts: entry.enabledHosts,
    // 统一外部能力模型字段
    adapter: entry.adapter,
    loadPolicy: entry.loadPolicy,
    executionModel: entry.executionModel,
    scope: entry.scope,
    trustLevel: entry.trustLevel,
    status: entry.status,
    dependencies: entry.dependencies,
    requiredCapabilities: entry.requiredCapabilities,
    compatibility: entry.compatibility,
    localOverride: entry.localOverride,
    provenance: entry.provenance,
  }));
  return { home: catalog.home, assets, errors: catalog.issues.filter((issue) => issue.severity === 'error') };
}

export function inspectByKey(homeInput, key) {
  return inspectAsset(resolveHome(homeInput), key);
}

export function diffByKey(homeInput, key) {
  return diffAsset(resolveHome(homeInput), key);
}

export function rollbackByKey(homeInput, key) {
  return rollbackAsset(resolveHome(homeInput), key);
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

export { doctor, findCatalogEntry };
