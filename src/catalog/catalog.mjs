// 统一外部能力目录（Catalog）：把 Manifest / Lockfile / Profile 的分散信息合成一张表。
//
// 概念分开（见 docs/CATALOG.md）：
//   Source（来源：local/git/…）→ Asset（资产：mcp/skill/rule/agent/…）→ Adapter（接入方式）→
//   Mount（挂载对象：global/host/member/…）→ Load Policy（何时加载）→ Execution Model（怎么运行）。
// 这个模块只读 Manifest/Lockfile/Profile 与磁盘内容，不启动 MCP、不执行 Workflow、不改 Host 配置。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { loadManifests, assetKey, effectiveSource, normalizeDependencies, MANIFEST_FILES } from '../manifests/load.mjs';
import { readLock, lockInstalledPath, writeLock } from '../lockfile/lock.mjs';
import { listProfiles, loadProfile, enabledIds } from '../profiles/load.mjs';
import { defaultVars, expandTemplate } from '../config/paths.mjs';
import { hashPath, atomicReplaceDir, relativeToHome, listFileHashes } from '../util/fs.mjs';
import { verifyLockedAsset } from '../installers/install.mjs';
import { latestSnapshot, listSnapshots } from './snapshot.mjs';

export const ASSET_TYPES = ['mcp', 'skill', 'rule', 'agent'];

const DEFAULT_ADAPTER = { mcp: 'mcp-stdio', skill: 'filesystem', rule: 'filesystem', agent: 'host' };
const DEFAULT_LOAD_POLICY = { mcp: 'metadata-only', skill: 'on-demand', rule: 'always', agent: 'explicit' };
const DEFAULT_EXECUTION_MODEL = { mcp: 'mcp-tool', skill: 'prompt-inject', rule: 'prompt-inject', agent: 'external-agent' };
const ENABLE_KEY = { mcp: 'mcps', skill: 'skills', rule: 'rules', agent: 'agents' };
const SKIP_NAMES = new Set(['.git', 'node_modules', '.agent-toolkit', '.my-workshop', '.archive', '__pycache__', 'profiles', 'browser-profiles', '.wrangler']);
const SKIP_FILE_NAMES = new Set(['login_state.json']);
const SKIP_FILE_RE = /\.(?:log|pyc)$/i;

export function sourceRefOf(source) {
  if (!source || typeof source !== 'object') return '';
  if (source.type === 'local') return `local:${source.path}${source.subpath ? `#${source.subpath}` : ''}`;
  if (source.type === 'git') return `git:${source.url}@${source.ref ?? 'HEAD'}${source.subpath ? `#${source.subpath}` : ''}`;
  return `${source.type}:${JSON.stringify(source)}`;
}

function enabledHostsMap(home) {
  const map = new Map(); // key → [host]
  for (const host of listProfiles(home)) {
    let profile;
    try { profile = loadProfile(home, host); } catch { continue; }
    for (const type of ASSET_TYPES) {
      for (const id of enabledIds(profile, type)) {
        const key = `${type}:${id}`;
        if (!map.has(key)) map.set(key, []);
        map.get(key).push(host);
      }
    }
  }
  return map;
}

function localTarget(asset, home, vars) {
  const source = effectiveSource(asset);
  if (!source || source.type !== 'local') return null;
  try {
    const base = path.resolve(home, expandTemplate(source.path, { ...defaultVars(home), ...vars }));
    return source.subpath ? path.resolve(base, source.subpath) : base;
  } catch {
    return null;
  }
}

function adapterOf(asset) {
  if (asset.adapter) return asset.adapter;
  if (asset.type === 'mcp' && asset.transport === 'http') return 'mcp-http';
  return DEFAULT_ADAPTER[asset.type] ?? 'filesystem';
}

function executionModelOf(asset, adapter) {
  if (asset.executionModel) return asset.executionModel;
  if (adapter === 'mcp-http' || adapter === 'mcp-stdio') return 'mcp-tool';
  if (adapter === 'context-provider') return 'context-retrieval';
  if (adapter === 'hook') return 'lifecycle-hook';
  if (adapter === 'cli') return 'cli';
  if (adapter === 'http') return 'http';
  if (adapter === 'toolkit-workflow') return 'toolkit-workflow';
  if (adapter === 'a2a' || adapter === 'acp' || adapter === 'host') return 'external-agent';
  return DEFAULT_EXECUTION_MODEL[asset.type] ?? 'file-read';
}

function trustLevelOf(asset, lockEntry, verify) {
  if (asset.trustLevel) return asset.trustLevel;
  if (lockEntry && verify?.ok) return 'verified';
  if (effectiveSource(asset)?.type === 'git') return 'external';
  return 'unverified';
}

function statusOf(asset, lockEntry, verify, target) {
  if (asset.type === 'agent') return lockEntry ? 'installed' : 'declared';
  if (!lockEntry) return target && !fs.existsSync(target) ? 'missing' : 'available';
  if (verify?.ok) return 'installed';
  if (verify?.code === 'LOCK_DRIFT') return 'drift';
  if (verify?.code === 'ASSET_FILES_MISSING') return 'missing';
  return 'error';
}

/** 把一条 Manifest 资产 + 锁定条目 + 启用关系描述成统一目录条目。 */
function describeAsset(asset, { home, lockEntry, hosts, vars }) {
  const key = assetKey(asset);
  const source = effectiveSource(asset);
  const sourceRef = source
    ? sourceRefOf(source)
    : asset.transport === 'http'
      ? `http:${asset.url ?? ''}`
      : asset.runtime === 'command'
        ? `command:${asset.command ?? ''}`
        : '';
  const adapter = adapterOf(asset);
  const target = localTarget(asset, home, vars);
  let verify = null;
  if (lockEntry && asset.type !== 'agent') {
    try { verify = verifyLockedAsset(home, asset, lockEntry); } catch (error) { verify = { ok: false, code: 'ASSET_UNREADABLE', message: String(error?.message ?? error) }; }
  }
  const installed = Boolean(lockEntry);
  return {
    key,
    id: asset.id,
    name: asset.name ?? asset.id,
    type: asset.type,
    description: asset.description ?? '',
    // Source
    source,
    sourceRef,
    declaredSource: asset.source,
    localOverride: asset.localOverride ? { ...asset.localOverride } : null,
    ignorePatterns: Array.isArray(asset.ignorePatterns) ? [...asset.ignorePatterns] : [],
    // Asset / 版本与完整性
    version: asset.version ?? lockEntry?.version ?? null,
    commit: lockEntry?.commit ?? null,
    contentHash: lockEntry?.contentHash ?? null,
    // 接入与运行方式（互不混同）
    adapter,
    entry: asset.entry ?? asset.rulePath ?? asset.source?.subpath ?? null,
    loadPolicy: asset.loadPolicy ?? DEFAULT_LOAD_POLICY[asset.type] ?? 'on-demand',
    executionModel: executionModelOf(asset, adapter),
    // 挂载与适用范围
    scope: asset.scope ?? (asset.type === 'rule' ? (asset.ruleScope ?? 'global') : 'host'),
    enabledHosts: hosts,
    mounts: hosts.map((host) => ({ host, scope: 'host' })),
    // 依赖与能力
    dependencies: normalizeDependencies(asset.dependencies),
    compatibility: asset.compatibility ?? null,
    requiredCapabilities: Array.isArray(asset.requiredCapabilities) ? [...asset.requiredCapabilities] : [],
    // 信任与状态
    trustLevel: trustLevelOf(asset, lockEntry, verify),
    status: statusOf(asset, lockEntry, verify, target),
    statusDetail: verify && !verify.ok ? verify.message : '',
    // 来源追踪
    provenance: {
      manifest: `manifest/${MANIFEST_FILES[asset.type]}`,
      manifestKey: key,
      declaredSource: asset.source,
      effectiveSource: source,
      override: Boolean(asset.localOverride),
      lockFile: 'agent-lock.json',
      lockEntry: lockEntry ? {
        installedPath: lockEntry.installedPath,
        commit: lockEntry.commit ?? null,
        contentHash: lockEntry.contentHash ?? null,
        version: lockEntry.version ?? null,
        installKind: lockEntry.installKind ?? null,
        installedAt: lockEntry.installedAt ?? null,
        updatedAt: lockEntry.updatedAt ?? null,
        override: lockEntry.override === true,
      } : null,
    },
  };
}

/** 依赖与冲突检查：缺失依赖、依赖环、同类型同来源重复登记。 */
export function analyzeEntries(entries) {
  const issues = [];
  const byKey = new Map(entries.map((entry) => [entry.key, entry]));
  for (const entry of entries) {
    for (const dep of entry.dependencies) {
      if (!byKey.has(dep.key)) {
        issues.push({ severity: dep.optional ? 'warning' : 'error', code: 'CATALOG_DEP_MISSING', asset: entry.key, message: `${entry.key} 依赖的 ${dep.key} 不在 Manifest 中${dep.optional ? '（可选）' : ''}` });
      }
    }
  }
  // 环检测（三色 DFS）
  const color = new Map();
  const stack = [];
  const visit = (key) => {
    const state = color.get(key) ?? 0;
    if (state === 1) {
      const at = stack.indexOf(key);
      const cycle = [...stack.slice(at), key].join(' → ');
      issues.push({ severity: 'error', code: 'CATALOG_DEP_CYCLE', asset: key, message: `依赖环：${cycle}` });
      return;
    }
    if (state === 2) return;
    color.set(key, 1);
    stack.push(key);
    for (const dep of byKey.get(key)?.dependencies ?? []) {
      if (byKey.has(dep.key)) visit(dep.key);
    }
    stack.pop();
    color.set(key, 2);
  };
  for (const entry of entries) visit(entry.key);

  // 同类型、同一来源引用被两个不同 id 登记：提示可能的重复/冲突（不自动合并）。
  const seen = new Map();
  for (const entry of entries) {
    if (entry.sourceRef) {
      const ref = `${entry.type}::${entry.sourceRef}`;
      if (seen.has(ref) && seen.get(ref) !== entry.key) {
        issues.push({ severity: 'warning', code: 'CATALOG_DUPLICATE_SOURCE', asset: entry.key, message: `${entry.key} 与 ${seen.get(ref)} 使用同一来源 ${entry.sourceRef}` });
      } else {
        seen.set(ref, entry.key);
      }
    }
    const compatHosts = Array.isArray(entry.compatibility?.hosts) ? entry.compatibility.hosts : null;
    if (compatHosts) {
      for (const host of entry.enabledHosts) {
        if (!compatHosts.includes(host)) {
          issues.push({ severity: 'warning', code: 'CATALOG_COMPAT_HOST_MISMATCH', asset: entry.key, message: `${entry.key} 的 compatibility.hosts 未声明 ${host}，但 Profile 启用了它` });
        }
      }
    }
  }
  return issues;
}

/** 依赖拓扑序（被依赖的在前）；有环或缺失时把能排的排出来，不抛错。 */
export function dependencyOrder(entries, keys = null) {
  const byKey = new Map(entries.map((entry) => [entry.key, entry]));
  const wanted = keys ? keys.map(String) : entries.map((entry) => entry.key);
  const out = [];
  const done = new Set();
  const visiting = new Set();
  const visit = (key) => {
    if (done.has(key) || visiting.has(key)) return;
    const entry = byKey.get(key);
    if (!entry) return;
    visiting.add(key);
    for (const dep of entry.dependencies) visit(dep.key);
    visiting.delete(key);
    done.add(key);
    out.push(key);
  };
  for (const key of wanted) visit(key);
  return out;
}

/** 构建统一目录：entries + 依赖/冲突问题 + manifest 载入错误。 */
export function buildCatalog(home, { vars = null } = {}) {
  const loaded = loadManifests(home);
  const lock = readLock(home);
  const hosts = enabledHostsMap(home);
  const varsResolved = vars ?? defaultVars(home);
  const entries = [];
  for (const type of ASSET_TYPES) {
    for (const asset of Object.values(loaded.manifests[type]?.assets ?? {})) {
      const key = assetKey(asset);
      entries.push(describeAsset(asset, { home, lockEntry: lock.assets[key] ?? null, hosts: hosts.get(key) ?? [], vars: varsResolved }));
    }
  }
  const issues = analyzeEntries(entries);
  for (const error of loaded.errors) issues.push({ severity: 'error', code: error.code, message: error.message, ...(error.id ? { asset: error.id } : {}) });
  return { home, entries, byKey: new Map(entries.map((entry) => [entry.key, entry])), issues };
}

/** 只取问题列表（doctor / health 用）。 */
export function catalogIssues(home) {
  const catalog = buildCatalog(home);
  return catalog.issues;
}

export function findCatalogEntry(catalog, key) {
  const text = String(key ?? '').trim();
  if (catalog.byKey.has(text)) return catalog.byKey.get(text);
  const matches = catalog.entries.filter((entry) => entry.id === text);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) throw Object.assign(new Error(`资产 id 在多种类型下存在：${text}（请用 type:${text}）`), { code: 'ASSET_AMBIGUOUS' });
  throw Object.assign(new Error(`资产不存在：${text}`), { code: 'ASSET_UNKNOWN' });
}

function collectFileHashes(dir) {
  const map = new Map();
  const walk = (rel) => {
    const full = rel ? path.join(dir, rel) : dir;
    let stat;
    try { stat = fs.lstatSync(full); } catch { return; }
    if (stat.isSymbolicLink()) { map.set(rel, `symlink:${fs.readlinkSync(full)}`); return; }
    if (stat.isFile()) {
      map.set(rel, crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex'));
      return;
    }
    if (!stat.isDirectory()) return;
    let names = [];
    try { names = fs.readdirSync(full, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); } catch { return; }
    for (const item of names) {
      if (SKIP_NAMES.has(item.name)) continue;
      if (item.isFile() && (SKIP_FILE_NAMES.has(item.name) || SKIP_FILE_RE.test(item.name))) continue;
      walk(rel ? path.join(rel, item.name) : item.name);
    }
  };
  walk('');
  return map;
}

/** 两个目录的文件级 diff（added/removed/changed），最多列 limit 条。 */
export function diffDirectories(beforeDir, afterDir, { limit = 200 } = {}) {
  const before = collectFileHashes(beforeDir);
  const after = collectFileHashes(afterDir);
  const added = [];
  const removed = [];
  const changed = [];
  for (const [rel, hash] of after) {
    if (!before.has(rel)) added.push(rel);
    else if (before.get(rel) !== hash) changed.push(rel);
  }
  for (const rel of before.keys()) if (!after.has(rel)) removed.push(rel);
  const total = added.length + removed.length + changed.length;
  return {
    added: added.slice(0, limit),
    removed: removed.slice(0, limit),
    changed: changed.slice(0, limit),
    total,
    truncated: total > limit,
  };
}

function gitLsRemote(url, ref) {
  try {
    const out = execFileSync('git', ['ls-remote', url, ref ?? 'HEAD'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000, windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    }).trim();
    const first = out.split(/\r?\n/).find((line) => line.trim() !== '');
    if (!first) return null;
    return first.split(/\s+/)[0] ?? null;
  } catch {
    return null;
  }
}

/**
 * 更新预览（只读）：比较当前来源与锁定内容，给出将发生的变化。
 * 本地来源做文件级 diff；Git 来源比较远端 ref 的 commit（内容级 diff 需要克隆，这里不做）。
 */
export function diffAsset(home, key) {
  const catalog = buildCatalog(home);
  const entry = findCatalogEntry(catalog, key);
  const lock = readLock(home);
  const lockEntry = lock.assets[entry.key] ?? null;
  if (!lockEntry) return { ok: false, code: 'ASSET_NOT_INSTALLED', message: `${entry.key} 尚未安装，无锁定版本可比较` };
  const source = entry.source;
  if (!source) return { ok: false, code: 'ASSET_NO_SOURCE', message: `${entry.key} 没有本地/Git来源，无需锁定版本比较` };
  if (source.type === 'local') {
    let sourceDir;
    try {
      const base = path.resolve(home, expandTemplate(source.path, defaultVars(home)));
      sourceDir = source.subpath ? path.resolve(base, source.subpath) : base;
    } catch (error) {
      return { ok: false, code: 'PATH_VAR_MISSING', message: String(error?.message ?? error) };
    }
    if (!fs.existsSync(sourceDir)) return { ok: false, code: 'ASSET_SOURCE_MISSING', message: `来源不存在：${sourceDir}` };
    // 本地来源与安装路径是同一目录，没法「读旧文件」：用锁定时记下的文件哈希表（lock.files）做文件级 diff。
    const hashOptions = { ignorePatterns: entry.asset?.ignorePatterns };
    const current = listFileHashes(sourceDir, hashOptions);
    const lockedFiles = lockEntry.files && typeof lockEntry.files === 'object' ? lockEntry.files : null;
    if (!lockedFiles) {
      const changed = hashPath(sourceDir, hashOptions) !== lockEntry.contentHash;
      return {
        ok: true, key: entry.key, sourceRef: entry.sourceRef, changed, files: null,
        hash: { from: lockEntry.contentHash, to: changed ? hashPath(sourceDir, hashOptions) : lockEntry.contentHash },
        note: changed ? '来源内容与锁定哈希不一致；锁定条目没有文件表（旧版本锁定），只能报哈希级变化。' : '来源与锁定内容一致。',
      };
    }
    const added = [];
    const removed = [];
    const changed = [];
    for (const [rel, hash] of Object.entries(current)) {
      if (!(rel in lockedFiles)) added.push(rel);
      else if (lockedFiles[rel] !== hash) changed.push(rel);
    }
    for (const rel of Object.keys(lockedFiles)) if (!(rel in current)) removed.push(rel);
    added.sort(); removed.sort(); changed.sort();
    const total = added.length + removed.length + changed.length;
    const limit = 200;
    return {
      ok: true,
      key: entry.key,
      sourceRef: entry.sourceRef,
      changed: total > 0,
      files: { added: added.slice(0, limit), removed: removed.slice(0, limit), changed: changed.slice(0, limit), total, truncated: total > limit },
      hash: { from: lockEntry.contentHash, to: total > 0 ? hashPath(sourceDir, hashOptions) : lockEntry.contentHash },
      note: total > 0 ? '运行 agent-config update 才会刷新锁定；sync 不会自动用未锁定内容。' : '来源与锁定内容一致。',
    };
  }
  if (source.type === 'git') {
    const expandedUrl = expandTemplate(source.url, defaultVars(home));
    const looksLocal = !/^[a-z][a-z0-9+.-]*:\/\//i.test(expandedUrl) && !/^[^@]+@[^:]+:/.test(expandedUrl);
    const url = looksLocal ? path.resolve(home, expandedUrl) : expandedUrl;
    const remote = gitLsRemote(url, source.ref ?? 'HEAD');
    if (!remote) return { ok: false, code: 'GIT_REMOTE_UNREACHABLE', message: `读不到远端 ref：${source.ref ?? 'HEAD'}` };
    const changed = remote !== lockEntry.commit;
    return {
      ok: true,
      key: entry.key,
      sourceRef: entry.sourceRef,
      changed,
      commit: { from: lockEntry.commit ?? null, to: remote },
      files: null,
      note: changed ? '远端 commit 已变化；运行 update 会克隆并刷新锁定（内容级 diff 需先克隆，未提供）。' : '远端 commit 与锁定一致。',
    };
  }
  return { ok: false, code: 'UNSUPPORTED_SOURCE', message: `不支持的来源类型：${source.type}` };
}

/**
 * 回滚到最近一次快照（install/update 改写锁定前自动留下）。
 * 恢复锁定条目；Git 安装的快照里带 dir/ 时一并恢复安装目录（旧目录备份到 state/backups/<type>/）。
 */
export function rollbackAsset(home, key) {
  const catalog = buildCatalog(home);
  const entry = findCatalogEntry(catalog, key);
  const snapshot = latestSnapshot(home, entry);
  if (!snapshot) return { ok: false, code: 'NO_SNAPSHOT', message: `${entry.key} 没有可回滚的快照` };
  const lock = readLock(home);
  const current = lock.assets[entry.key] ?? null;
  lock.assets[entry.key] = snapshot.entry;
  writeLock(home, lock, { backup: true });
  let restoredDir = '';
  if (snapshot.hasDir) {
    const snapshotDir = path.join(snapshot.dir, 'dir');
    const dest = path.join(home, 'state', 'installed', entry.type, entry.id);
    const backupDir = path.join(home, 'state', 'backups', entry.type);
    const { backup } = atomicReplaceDir(snapshotDir, dest, { backupDir });
    restoredDir = relativeToHome(home, dest);
    if (backup) restoredDir = `${restoredDir}（旧目录备份：${relativeToHome(home, backup)}）`;
  }
  // 快照用过即消耗：再点回滚会退到更早一份快照，不会反复恢复到同一份。
  try { fs.rmSync(snapshot.dir, { recursive: true, force: true }); } catch { /* 清理失败不影响已完成的回滚 */ }
  return {
    ok: true,
    key: entry.key,
    restoredAt: snapshot.at,
    previous: current,
    entry: snapshot.entry,
    restoredDir,
    remainingSnapshots: listSnapshots(home, entry).length,
  };
}

/** 单个资产体检：来源、锁定、依赖、兼容性、覆盖。 */
export function inspectAsset(home, key) {
  const catalog = buildCatalog(home);
  const entry = findCatalogEntry(catalog, key);
  const checks = [];
  const add = (ok, code, message) => checks.push({ ok, code, message });
  add(entry.status === 'installed' || entry.type === 'agent' || entry.status === 'available', 'STATUS', `状态：${entry.status}${entry.statusDetail ? `（${entry.statusDetail}）` : ''}`);
  if (entry.localOverride) add(true, 'LOCAL_OVERRIDE', '正在使用本地覆盖（localOverride）；锁定来源以覆盖为准');
  if (entry.source && entry.source.type === 'local') {
    const target = localTarget(entry, home, defaultVars(home));
    add(Boolean(target && fs.existsSync(target)), 'SOURCE_EXISTS', target && fs.existsSync(target) ? `本地来源存在：${relativeToHome(home, target)}` : `本地来源不存在：${target ?? '(路径无法展开)'}`);
  }
  for (const dep of entry.dependencies) {
    const present = catalog.byKey.has(dep.key);
    add(present || dep.optional, 'DEPENDENCY', `${present ? '依赖存在' : (dep.optional ? '可选依赖缺失' : '依赖缺失')}：${dep.key}`);
  }
  const hosts = Array.isArray(entry.compatibility?.hosts) ? entry.compatibility.hosts : null;
  if (hosts) {
    const bad = entry.enabledHosts.filter((host) => !hosts.includes(host));
    add(bad.length === 0, 'COMPATIBILITY', bad.length === 0 ? '启用它的 Host 都在 compatibility.hosts 里' : `compatibility.hosts 未声明：${bad.join('、')}`);
  }
  const relatedIssues = catalog.issues.filter((issue) => issue.asset === entry.key);
  return {
    ok: checks.every((check) => check.ok),
    key: entry.key,
    entry,
    checks,
    issues: relatedIssues,
    snapshots: listSnapshots(home, entry).length,
  };
}
