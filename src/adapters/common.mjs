// Host Adapter 公共工具：路径变量解析、已安装资产校验、MCP 条目生成、受管文件安全写入。
import fs from 'node:fs';
import path from 'node:path';
import { ConfigError, assertConfig } from '../errors.mjs';
import { defaultVars, expandTemplate, resolveConfigPath } from '../config/paths.mjs';
import { assetKey } from '../manifests/load.mjs';
import { enabledIds, isEnabled } from '../profiles/load.mjs';
import { getLockEntry, lockInstalledPath } from '../lockfile/lock.mjs';
import { verifyLockedAsset } from '../installers/install.mjs';
import { atomicWriteText, backupFile, copyPath, ensureDir, hashPath, stampNow, writeConfigJson } from '../util/fs.mjs';

export function profileVars(home, profile) {
  return { ...defaultVars(home), ...(profile.vars && typeof profile.vars === 'object' ? profile.vars : {}) };
}

export function targetPath(home, profile, targetName, { required = false } = {}) {
  const raw = profile.targets?.[targetName];
  if (typeof raw !== 'string' || raw.trim() === '') {
    if (required) throw new ConfigError('PROFILE_TARGET_MISSING', `Host ${profile.host} 的 Profile 缺少 targets.${targetName}`);
    return '';
  }
  return resolveConfigPath(raw, { home, vars: profileVars(home, profile) });
}

export function requireInstalled(ctx, asset) {
  const entry = getLockEntry(ctx.home, asset);
  if (!entry) throw new ConfigError('ASSET_NOT_INSTALLED', `${assetKey(asset)} 尚未安装，先运行 agent-config install ${asset.type}:${asset.id}`);
  const check = verifyLockedAsset(ctx.home, asset, entry);
  if (!check.ok) throw new ConfigError(check.code, check.message);
  return { entry, installedPath: check.installed };
}

export function expandEnvMap(env, home, vars) {
  const out = {};
  for (const [key, value] of Object.entries(env ?? {})) {
    if (typeof value !== 'string') throw new ConfigError('MANIFEST_BAD_ENV', `env.${key} 必须是字符串模板`);
    out[key] = expandTemplate(value, vars);
  }
  return out;
}

export function runtimeCommand(asset, vars = {}) {
  if (asset.runtime === 'command') {
    assertConfig(typeof asset.command === 'string' && asset.command.trim() !== '', 'MANIFEST_BAD_COMMAND', `${assetKey(asset)} runtime=command 需要 command`);
    return expandTemplate(asset.command, vars);
  }
  if (asset.runtime === 'python') return process.env.AGENT_CONFIG_PYTHON || 'python';
  return process.execPath; // node：用当前运行 agent-config 的 Node，避免写死机器路径
}

export function mcpKeyForHost(asset, host) {
  const map = asset?.hostKey && typeof asset.hostKey === 'object' && !Array.isArray(asset.hostKey) ? asset.hostKey : null;
  return map && typeof map[host] === 'string' && map[host] ? map[host] : asset.id;
}

export function expandHeaders(headers, vars = {}) {
  if (!headers) return undefined;
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    let expanded = expandTemplate(value, vars);
    // Pi 的 !command 头部按 shell token 解析，Windows 下统一成正斜杠更稳。
    if (expanded.startsWith('!')) expanded = expanded.replace(/\\/g, '/');
    out[name] = expanded;
  }
  return out;
}

/** MEMORY_ROOT 私人数据路径保护：不能落在 agent-config 仓库或安装状态目录里（避免被复制/提交）。 */
function assertMemoryDataRoot(env, { home, installedPath }) {
  const rootValue = env.MEMORY_ROOT;
  if (!rootValue) return;
  const dataRoot = path.resolve(rootValue);
  const configRoot = path.resolve(home);
  const installed = path.resolve(installedPath);
  const inside = (child, parent) => {
    const rel = path.relative(parent, child);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  };
  if (inside(dataRoot, configRoot)) {
    throw new ConfigError('MEMORY_ROOT_INSIDE_REPO', `MEMORY_ROOT 不能指向 agent-config 仓库内部：${dataRoot}`);
  }
  if (inside(dataRoot, installed)) {
    throw new ConfigError('MEMORY_ROOT_INSIDE_REPO', `MEMORY_ROOT 不能指向 Memory 代码仓库内部：${dataRoot}（数据必须与 Git 仓库分离）`);
  }
  if (inside(dataRoot, path.join(configRoot, 'state'))) {
    throw new ConfigError('MEMORY_ROOT_INSIDE_REPO', `MEMORY_ROOT 不能指向 agent-config state 目录：${dataRoot}`);
  }
}

/** 同源资产按 Host 覆盖启动参数（env 合并；args/command/url/headers/options 整体替换）。 */
function hostEffectiveAsset(asset, host) {
  const all = asset.hostOverrides && typeof asset.hostOverrides === 'object' && !Array.isArray(asset.hostOverrides) ? asset.hostOverrides : null;
  const override = all && host && all[host] && typeof all[host] === 'object' ? all[host] : null;
  if (!override) return asset;
  return { ...asset, ...override, env: { ...(asset.env ?? {}), ...(override.env ?? {}) } };
}

export function mcpEntryForHost(asset, { home, vars, installedPath, host = '' }) {
  const effective = hostEffectiveAsset(asset, host);
  if ((effective.transport ?? 'stdio') === 'http') {
    const headers = expandHeaders(effective.headers, vars);
    return {
      url: expandTemplate(effective.url, vars),
      transport: 'http',
      ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
    };
  }
  const env = expandEnvMap(effective.env, home, vars);
  if (effective.id === 'memory' || Object.prototype.hasOwnProperty.call(env, 'MEMORY_ROOT')) {
    assertMemoryDataRoot(env, { home, installedPath: installedPath || path.join(home, '__external__') });
  }
  const options = effective.options && typeof effective.options === 'object' ? effective.options : {};
  const applyOptions = (entry) => {
    if (effective.workspaceArg === true) entry.workspaceArg = true;
    if (effective.timeoutMs) entry.timeoutMs = effective.timeoutMs;
    if (effective.listTimeoutMs) entry.listTimeoutMs = effective.listTimeoutMs;
    for (const [key, value] of Object.entries(options)) {
      if (['transport', 'command', 'args', 'env'].includes(key)) continue;
      entry[key] = value;
    }
    return entry;
  };
  if ((effective.runtime ?? 'node') === 'command') {
    const command = runtimeCommand(effective, vars);
    const args = Array.isArray(effective.args) ? effective.args.map((item) => expandTemplate(String(item), vars)) : [];
    return applyOptions({
      transport: 'stdio',
      command,
      args,
      ...(Object.keys(env).length > 0 ? { env } : {}),
    });
  }
  assertConfig(effective.entry, 'MANIFEST_MCP_NO_ENTRY', `${assetKey(effective)} 缺少 entry`);
  const entryPath = path.isAbsolute(effective.entry) ? effective.entry : path.resolve(installedPath, effective.entry);
  if (!fs.existsSync(entryPath)) throw new ConfigError('ASSET_ENTRY_MISSING', `${assetKey(effective)} 入口不存在：${entryPath}`);
  const args = [entryPath, ...(Array.isArray(effective.args) ? effective.args.map((item) => expandTemplate(String(item), vars)) : [])];
  return applyOptions({
    transport: 'stdio',
    command: runtimeCommand(effective),
    args,
    ...(Object.keys(env).length > 0 ? { env } : {}),
  });
}

export function ruleRelativePath(asset) {
  const raw = String(asset.rulePath ?? asset.source?.subpath ?? '').replace(/\\/g, '/');
  assertConfig(raw !== '' && !raw.startsWith('/') && !raw.split('/').some((part) => part === '..' || part === '.'), 'MANIFEST_RULE_PATH', `${assetKey(asset)} 规则路径不合法：${raw}`);
  return raw;
}

export function ruleScope(asset) {
  const scope = asset.ruleScope ?? 'global';
  if (scope === 'host') return { scope: 'host', host: asset.host };
  return { scope, host: '' };
}

export function writeHostConfig(file, next, { dryRun = false, backupDir = '' } = {}) {
  return writeConfigJson(file, next, { dryRun, backupDir });
}

export function writeManagedFile(file, text, { dryRun = false, backupDir = '' } = {}) {
  let previous = null;
  try { previous = fs.readFileSync(file, 'utf8'); } catch { /* 新文件 */ }
  const changed = previous !== text;
  if (!changed || dryRun) return { changed, backup: '', written: false };
  const backup = backupFile(file, { backupDir });
  atomicWriteText(file, text);
  return { changed, backup, written: true };
}

export function archivePath(target, archiveRoot, stamp = stampNow()) {
  ensureDir(archiveRoot);
  const dest = path.join(archiveRoot, stamp, path.basename(target));
  ensureDir(path.dirname(dest));
  return dest;
}

export function syncDirEntry({ sourceDir, targetDir, archiveRoot, dryRun, backupDir, ignorePatterns }) {
  if (!fs.existsSync(sourceDir) || !fs.statSync(sourceDir).isDirectory()) throw new ConfigError('ASSET_DIR_MISSING', `技能/规则目录不存在：${sourceDir}`);
  let same = false;
  try { same = fs.existsSync(targetDir) && hashPath(sourceDir, { ignorePatterns }) === hashPath(targetDir, { ignorePatterns }); } catch { same = false; }
  if (same) return { changed: false, backup: '', written: false };
  if (dryRun) return { changed: true, backup: '', written: false };
  ensureDir(path.dirname(targetDir));
  const tmp = `${targetDir}.${process.pid}.${Date.now().toString(36)}.tmp`;
  fs.rmSync(tmp, { recursive: true, force: true });
  copyPath(sourceDir, tmp);
  let backup = '';
  if (fs.existsSync(targetDir)) {
    backup = archivePath(targetDir, archiveRoot);
    fs.renameSync(targetDir, backup);
  }
  fs.renameSync(tmp, targetDir);
  return { changed: true, backup, written: true };
}

export function readManagedMarker(dir) {
  const file = path.join(dir, '.agent-config-managed.json');
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return data && typeof data === 'object' ? data : { items: {} };
  } catch {
    return { items: {} };
  }
}

export function writeManagedMarker(dir, marker, { dryRun = false } = {}) {
  const file = path.join(dir, '.agent-config-managed.json');
  return writeManagedFile(file, `${JSON.stringify({ schemaVersion: 1, ...marker }, null, 2)}\n`, { dryRun });
}

export { enabledIds, isEnabled, assetKey, lockInstalledPath };
export { writeConfigJson };
