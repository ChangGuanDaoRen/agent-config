#!/usr/bin/env node
// agent-config CLI：资产清单 / Profile / 锁定与安装状态管理；不实现 MCP Runtime 或 Workflow Runtime。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigError } from '../errors.mjs';
import { normalizeType, loadManifests, findAsset } from '../manifests/load.mjs';
import { listProfiles, loadProfile, enableAsset, disableAsset } from '../profiles/load.mjs';
import { doctor } from '../doctor/doctor.mjs';
import { createContext, listAssets, statusAll, installByKey, updateByKey, uninstallByKey, syncProfiles, resolveHome, catalogAll, inspectByKey, diffByKey, rollbackByKey } from '../index.mjs';

const HELP = `agent-config — 本地资产与配置管理（MCP / Skills / Rules / Agent）

用法: agent-config [--home <目录>] [--json] <命令> [参数]

命令:
  list [--type mcp|skill|rule|agent]      列出已登记资产
  catalog [--type ...]                    统一外部能力目录（adapter/loadPolicy/executionModel/trust/status/provenance）
  inspect <type:id>                       单个资产详情：来源、锁定、依赖、兼容性、覆盖与体检
  diff <type:id>                          更新预览（只读）：来源与锁定内容的文件级/commit 级差异
  status [--host <host>]                  安装状态、版本、启用关系
  doctor | health                         检查 Manifest/Profile/Lockfile/路径/内容哈希/依赖
  sync [--host <host>] [--dry-run]        按 Profile 同步 Host 配置（修改前备份）
  install <type:id> [--force]             安装/登记资产并锁定 commit/哈希
  update <type:id>                        显式更新资产并刷新锁定（旧版本留快照）
  rollback <type:id>                      回滚到最近一次 install/update 前的快照
  uninstall <type:id> [--delete-files]    卸载登记（默认保留文件，备份后移走克隆）
  enable <host> <type:id>                 修改 Host Profile 启用资产
  disable <host> <type:id>                修改 Host Profile 禁用资产

环境变量:
  AGENT_CONFIG_HOME  本工具根目录（默认仓库根；Manifest/Profiles/Lockfile/state 都相对它）
  MY_AGENT_HOME      my-agent 根目录（默认 ../my-agent）
  PI_AGENT_DIR       Pi agent 目录（默认 ~/.pi/agent）
  MY_KEY_DIR         密钥目录（默认 ../my/key；只用于展开 vault 路径占位符，不读取凭据值）
`;

function parseArgs(argv) {
  const options = { json: false, dryRun: false, force: false, deleteFiles: false, home: '', host: '', type: '' };
  const rest = [];
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (item === '--json') { options.json = true; continue; }
    if (item === '--dry-run') { options.dryRun = true; continue; }
    if (item === '--force') { options.force = true; continue; }
    if (item === '--delete-files') { options.deleteFiles = true; continue; }
    if (item === '--home') { options.home = argv[++index] ?? ''; continue; }
    if (item === '--host') { options.host = argv[++index] ?? ''; continue; }
    if (item === '--type') { options.type = argv[++index] ?? ''; continue; }
    if (item === '-h' || item === '--help') { options.help = true; continue; }
    rest.push(item);
  }
  options.command = rest.shift() ?? '';
  options.args = rest;
  return options;
}

function out(text) { process.stdout.write(text.endsWith('\n') ? text : `${text}\n`); }
function printJson(value) { out(JSON.stringify(value, null, 2)); }

function splitKey(raw, explicitType = '') {
  const text = String(raw ?? '').trim();
  if (!text) throw new ConfigError('USAGE', '缺少资产键（如 mcp:github-mcp 或 skill:browser）');
  if (text.includes(':')) {
    const type = normalizeType(text.slice(0, text.indexOf(':')));
    const id = text.slice(text.indexOf(':') + 1);
    if (!type || !id) throw new ConfigError('USAGE', `资产键格式不对：${text}`);
    return `${type}:${id}`;
  }
  if (explicitType) {
    const type = normalizeType(explicitType);
    if (!type) throw new ConfigError('USAGE', `未知资产类型：${explicitType}`);
    return `${type}:${text}`;
  }
  return text;
}

function humanList(result) {
  const lines = [`资产 ${result.assets.length} 个（home: ${result.home}）`];
  for (const item of result.assets) {
    const state = item.installed ? `已安装 ${item.commit ? item.commit.slice(0, 7) : 'local'}` : '未安装';
    const hosts = item.enabledHosts.length ? `启用: ${item.enabledHosts.join(',')}` : '未启用';
    lines.push(`- [${item.type}] ${item.id}  ${state}  ${hosts}  ${item.description.slice(0, 60)}`);
  }
  return lines.join('\n');
}

function humanStatus(result) {
  const lines = [`安装登记 ${result.assets.length} 个（home: ${result.home}）`];
  for (const entry of result.assets) {
    lines.push(`- ${entry.type}:${entry.assetId}  path=${entry.installedPath}  commit=${entry.commit ? entry.commit.slice(0, 7) : 'local'}  hash=${String(entry.contentHash).slice(0, 12)}`);
  }
  for (const item of result.profiles) {
    if (!item.ok) { lines.push(`Host ${item.host}: 读取失败 ${item.error}`); continue; }
    const p = item.profile;
    lines.push(`Host ${p.host}: mcp=${(p.enabled.mcps ?? []).join(',') || '—'} skills=${(p.enabled.skills ?? []).join(',') || '—'} rules=${(p.enabled.rules ?? []).length} 项`);
    if (p.note) lines.push(`  说明：${p.note}`);
  }
  return lines.join('\n');
}

function humanDoctor(result) {
  const lines = [];
  for (const issue of result.issues) lines.push(`${issue.severity.toUpperCase()} ${issue.code} ${issue.message}`);
  lines.push(result.ok ? `PASS: 未发现错误（${result.counts.manifests} 资产，${result.counts.profiles} Host Profile，${result.counts.lockEntries} 条锁定）` : `FAIL: ${result.errors.length} 个错误，${result.warnings.length} 个警告`);
  return lines.join('\n');
}

function humanCatalog(result) {
  const lines = [`统一资产目录：${result.entries.length} 个（home: ${result.home}）`];
  for (const entry of result.entries) {
    const hosts = entry.enabledHosts.length ? entry.enabledHosts.join(',') : '—';
    lines.push(`- [${entry.type}] ${entry.id}  status=${entry.status}  trust=${entry.trustLevel}  adapter=${entry.adapter}  load=${entry.loadPolicy}  exec=${entry.executionModel}  scope=${entry.scope}  hosts=${hosts}`);
  }
  for (const issue of result.issues ?? []) lines.push(`${String(issue.severity ?? 'warning').toUpperCase()} ${issue.code} ${issue.message}`);
  return lines.join('\n');
}

function humanInspect(result) {
  const lines = [`${result.key}: ${result.ok ? '体检通过' : '体检发现问题'}`];
  const e = result.entry;
  lines.push(`  status=${e.status} trust=${e.trustLevel} adapter=${e.adapter} loadPolicy=${e.loadPolicy} executionModel=${e.executionModel} scope=${e.scope}`);
  lines.push(`  source=${e.sourceRef}${e.localOverride ? '（本地覆盖）' : ''}`);
  lines.push(`  version=${e.version ?? '—'} commit=${e.commit ? e.commit.slice(0, 7) : '—'} hash=${e.contentHash ? e.contentHash.slice(0, 12) : '—'}`);
  if (e.dependencies.length) lines.push(`  dependencies=${e.dependencies.map((d) => `${d.key}${d.optional ? '(可选)' : ''}`).join(',')}`);
  if (e.requiredCapabilities.length) lines.push(`  requiredCapabilities=${e.requiredCapabilities.join(',')}`);
  for (const check of result.checks) lines.push(`  ${check.ok ? 'OK ' : 'BAD'} ${check.code} ${check.message}`);
  return lines.join('\n');
}

function humanDiff(result) {
  if (!result.ok) return `diff 失败：${result.code} ${result.message}`;
  if (!result.changed) return `${result.key}: 无变化（${result.note ?? ''}）`;
  const lines = [`${result.key}: 有变化（${result.note ?? ''}）`];
  if (result.files) {
    lines.push(`  新增 ${result.files.added.length} / 修改 ${result.files.changed.length} / 删除 ${result.files.removed.length}${result.files.truncated ? '（列表已截断）' : ''}`);
    for (const rel of result.files.added.slice(0, 20)) lines.push(`  + ${rel}`);
    for (const rel of result.files.changed.slice(0, 20)) lines.push(`  ~ ${rel}`);
    for (const rel of result.files.removed.slice(0, 20)) lines.push(`  - ${rel}`);
  }
  if (result.commit) lines.push(`  commit ${String(result.commit.from).slice(0, 7)} → ${String(result.commit.to).slice(0, 7)}`);
  return lines.join('\n');
}

function humanSync(result) {
  const lines = [`sync${result.dryRun ? '（dry-run）' : ''}: ${result.results.length} 个 Host`];
  for (const host of result.results) {
    if (host.skipped) { lines.push(`- ${host.host}: 跳过（${host.reason}）`); continue; }
    lines.push(`- ${host.host}: ${host.changed ? '已更新' : '无变化'}，文件 ${(host.files ?? []).filter((f) => f.changed).length} 个`);
    for (const warning of host.warnings ?? []) lines.push(`  WARN ${warning.code}: ${warning.message}`);
    for (const file of (host.files ?? []).filter((item) => item.changed)) lines.push(`  ${result.dryRun ? '(将写)' : '写入'} ${file.path}${file.backup ? `  备份=${file.backup}` : ''}`);
  }
  return lines.join('\n');
}

export function runCli(argv, { cwd = process.cwd() } = {}) {
  const options = parseArgs(argv);
  const home = options.home ? path.resolve(cwd, options.home) : resolveHome();
  const ctx = createContext(home);
  if (options.help || !options.command) { out(HELP); return 0; }
  if (options.command === 'help') { out(HELP); return 0; }

  if (options.command === 'list') {
    const result = listAssets(home, { type: normalizeType(options.type || '') || '' });
    if (options.json) printJson(result); else out(humanList(result));
    return result.errors?.length ? 1 : 0;
  }

  if (options.command === 'catalog') {
    const result = catalogAll(home, { type: normalizeType(options.type || '') || '' });
    if (options.json) printJson(result); else out(humanCatalog(result));
    return result.issues.some((issue) => issue.severity === 'error') ? 1 : 0;
  }

  if (options.command === 'inspect') {
    const key = splitKey(options.args[0], options.type);
    const result = inspectByKey(home, key);
    if (options.json) printJson(result); else out(humanInspect(result));
    return result.ok ? 0 : 1;
  }

  if (options.command === 'diff') {
    const key = splitKey(options.args[0], options.type);
    const result = diffByKey(home, key);
    if (options.json) printJson(result); else out(humanDiff(result));
    return result.ok ? 0 : 1;
  }

  if (options.command === 'rollback') {
    const key = splitKey(options.args[0], options.type);
    const result = rollbackByKey(home, key);
    if (options.json) printJson(result);
    else out(result.ok ? `${result.key}: 已回滚到 ${result.restoredAt} 的快照${result.restoredDir ? `（安装目录已恢复：${result.restoredDir}）` : ''}` : `${result.key}: 回滚失败 ${result.code} ${result.message ?? ''}`);
    return result.ok ? 0 : 1;
  }

  if (options.command === 'status') {
    const result = statusAll(home, { host: options.host });
    if (options.json) printJson(result); else out(humanStatus(result));
    return 0;
  }

  if (options.command === 'doctor' || options.command === 'health') {
    const result = doctor({ home });
    if (options.json) printJson(result); else out(humanDoctor(result));
    return result.ok ? 0 : 1;
  }

  if (options.command === 'sync') {
    const result = syncProfiles(home, { host: options.host, dryRun: options.dryRun });
    if (options.json) printJson(result); else out(humanSync(result));
    return 0;
  }

  if (options.command === 'install' || options.command === 'update' || options.command === 'uninstall') {
    const key = splitKey(options.args[0], options.type);
    let result;
    if (options.command === 'install') result = installByKey(home, key, { force: options.force });
    else if (options.command === 'update') result = updateByKey(home, key);
    else result = uninstallByKey(home, key, { keepFiles: !options.deleteFiles });
    if (options.json) printJson(result);
    else if (options.command === 'install') out(`${result.key}: ${result.status}${result.drift ? '（警告：内容与锁定哈希不一致，请运行 update）' : ''}${result.entry?.commit ? ` commit=${result.entry.commit.slice(0, 7)}` : ''}`);
    else if (options.command === 'update') out(`${result.key}: ${result.status}${result.entry?.commit ? ` commit=${result.entry.commit.slice(0, 7)}` : ''}`);
    else out(`${result.key}: ${result.status}`);
    return 0;
  }

  if (options.command === 'enable' || options.command === 'disable') {
    const host = options.args[0] || options.host;
    const key = splitKey(options.args[1], options.type);
    if (!host) throw new ConfigError('USAGE', `用法: agent-config ${options.command} <host> <type:id>`);
    const loaded = loadManifests(home);
    const asset = findAsset(loaded, key);
    const profile = options.command === 'enable'
      ? enableAsset(home, host, asset.type, asset.id)
      : disableAsset(home, host, asset.type, asset.id);
    if (options.json) printJson({ host, profile });
    else out(`${host}: ${options.command} ${asset.type}:${asset.id} 完成（运行 agent-config sync --host ${host} 才会写入 Host 配置）`);
    return 0;
  }

  throw new ConfigError('UNKNOWN_COMMAND', `未知命令：${options.command}；查看 agent-config --help`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    process.exitCode = runCli(process.argv.slice(2));
  } catch (error) {
    const wantsJson = process.argv.includes('--json');
    const payload = { error: String(error?.message ?? error), code: error?.code ?? 'ERROR' };
    if (wantsJson) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    else process.stderr.write(`${payload.error}\n`);
    process.exitCode = 1;
  }
}
