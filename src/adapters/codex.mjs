// Codex Adapter：按 Codex CLI 真实格式读写 ~/.codex/config.toml（[mcp_servers.*]）、
// ~/.codex/AGENTS.md（global + hosts/codex 规则物化）与 ~/.agents/skills/（技能复制）。
import fs from 'node:fs';
import path from 'node:path';
import { PACKAGE_ROOT } from '../config/paths.mjs';
import { ConfigError, assertConfig } from '../errors.mjs';
import {
  archivePath, assetKey, mcpEntryForHost, mcpKeyForHost, profileVars, readManagedMarker,
  requireInstalled, ruleRelativePath, ruleScope, syncDirEntry, targetPath, writeManagedFile,
  writeManagedMarker,
} from './common.mjs';
import { mcpRequiresInstall } from '../manifests/load.mjs';
import { enabledIds, isEnabled } from '../profiles/load.mjs';
import { ensureDir, readJson } from '../util/fs.mjs';

function targetsFor(home, profile) {
  return {
    mcpConfig: targetPath(home, profile, 'mcpConfig', { required: true }),
    skillsDir: targetPath(home, profile, 'skillsDir', { required: true }),
    rulesFile: targetPath(home, profile, 'rulesFile', { required: true }),
  };
}

const tomlStr = (value) => JSON.stringify(String(value));

/** 把 TOML 文本拆成 preamble + 按 [table] 分段的 sections（保持原有行序与空白）。 */
function splitTomlSections(text) {
  const lines = text.split(/\r?\n/);
  const preamble = [];
  const sections = [];
  let current = null;
  for (const line of lines) {
    const match = /^\s*\[\[?([^\[\]]+)\]\]?\s*(?:#.*)?$/.exec(line);
    if (match) {
      current = { header: match[1].trim(), lines: [line] };
      sections.push(current);
    } else if (current) {
      current.lines.push(line);
    } else {
      preamble.push(line);
    }
  }
  return { preamble, sections };
}

/** 从表头名取出 mcp_servers 的 server key（mcp_servers.<key> 或 mcp_servers.<key>.*）。 */
function mcpServerKeyOfHeader(header) {
  const match = /^mcp_servers\.([A-Za-z0-9_-]+)(?:\..+)?$/.exec(header);
  return match ? match[1] : null;
}

function codexMcpSections(asset, key, entry, { home, vars }) {
  const out = [];
  const pi = asset.pi && typeof asset.pi === 'object' ? asset.pi : {};
  const lines = [`[mcp_servers.${key}]`];
  if (entry.transport === 'http') {
    lines.push(`url = ${tomlStr(entry.url)}`);
    const headers = entry.headers && typeof entry.headers === 'object' ? entry.headers : {};
    const statics = [];
    const dynamics = [];
    for (const [name, value] of Object.entries(headers)) {
      const raw = String(value);
      if (raw.startsWith('!')) dynamics.push({ name, command: raw.slice(1).trim() });
      else statics.push([name, raw]);
    }
    if (statics.length > 0) {
      lines.push(`http_headers = { ${statics.map(([name, value]) => `${JSON.stringify(name)} = ${tomlStr(value)}`).join(', ')} }`);
    }
    if (dynamics.length > 1) {
      throw new ConfigError('CODEX_MCP_HEADERS_HELPER', `${assetKey(asset)} 有多个动态头，Codex 的 http_headers_helper 只有一个命令入口`);
    }
    if (dynamics.length === 1) {
      const helper = path.join(PACKAGE_ROOT, 'scripts', 'codex-http-headers-helper.mjs').replace(/\\/g, '/');
      const command = `${process.execPath.replace(/\\/g, '/')} ${helper} ${dynamics[0].name} ${dynamics[0].command}`;
      lines.push(`http_headers_helper = ${tomlStr(command)}`);
    }
  } else {
    let command = entry.command;
    let args = Array.isArray(entry.args) ? [...entry.args] : [];
    // 可选的 stdio 发现探针桥：老 MCP 服务器不应答 Codex 的 server/discover → 由桥回 -32601。
    if (asset.codex && asset.codex.stdioBridge === true) {
      const bridge = path.join(PACKAGE_ROOT, 'scripts', 'codex-mcp-bridge.mjs').replace(/\\/g, '/');
      args = [bridge, command, ...args];
      command = process.execPath;
    }
    lines.push(`command = ${tomlStr(command)}`);
    lines.push(`args = [${args.map((item) => tomlStr(item)).join(', ')}]`);
  }
  if (Number.isFinite(pi.timeout) && pi.timeout > 0) lines.push(`tool_timeout_sec = ${Math.round(pi.timeout)}`);
  lines.push('startup_timeout_sec = 30');
  // 注意：这里不映射 pi 的 exposure（deferred）。Codex 的 deferred 工具依赖专门的
  // `tool_search` 工具（type=tool_search，非 function），本机网关的内核在工作区前端会丢弃
  // 该类型工具，模型看不到它 → deferred 工具就永远取不到。所以 Codex 的 MCP 工具一律保持
  // direct（不写 omit_tools_from），只按 toolExposure 的 hidden 写 disabled_tools。
  if (pi.toolExposure && typeof pi.toolExposure === 'object') {
    const hidden = Object.entries(pi.toolExposure).filter(([, value]) => value === 'hidden').map(([name]) => name);
    if (hidden.length > 0) lines.push(`disabled_tools = [${hidden.map((name) => tomlStr(name)).join(', ')}]`);
  }
  out.push(lines.join('\n'));
  if (entry.transport !== 'http' && entry.env && Object.keys(entry.env).length > 0) {
    const envLines = [`[mcp_servers.${key}.env]`];
    for (const [name, value] of Object.entries(entry.env)) envLines.push(`${name} = ${tomlStr(value)}`);
    out.push(envLines.join('\n'));
  }
  return out.join('\n\n') + '\n';
}

export function readCodex(home, ctx, profile) {
  const targets = targetsFor(home, profile);
  let mcpKeys = [];
  try {
    const text = fs.readFileSync(targets.mcpConfig, 'utf8');
    const { sections } = splitTomlSections(text);
    const keys = new Set();
    for (const section of sections) {
      const key = mcpServerKeyOfHeader(section.header);
      if (key) keys.add(key);
    }
    mcpKeys = [...keys].sort();
  } catch { /* 配置未建 */ }
  let skillNames = [];
  try {
    skillNames = fs.readdirSync(targets.skillsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && fs.existsSync(path.join(targets.skillsDir, entry.name, 'SKILL.md')))
      .map((entry) => entry.name)
      .sort();
  } catch { /* 目录未建 */ }
  const marker = readManagedMarker(path.dirname(targets.mcpConfig));
  const rulesManaged = Object.keys(marker.items ?? {}).filter((key) => key.startsWith('rule:')).map((key) => key.slice(5)).sort();
  return {
    host: 'codex',
    targets,
    configured: { mcp: mcpKeys, skills: skillNames, rulesManaged },
    enabled: { mcps: enabledIds(profile, 'mcp'), skills: enabledIds(profile, 'skill'), rules: enabledIds(profile, 'rule') },
  };
}

function validateEnabledExist(ctx, profile, type) {
  for (const id of enabledIds(profile, type)) {
    if (!ctx.manifests[type]?.assets?.[id]) throw new ConfigError('PROFILE_UNKNOWN_ASSET', `${profile.host} 启用了不存在的 ${type}:${id}`);
  }
}

export function syncCodex(home, ctx, profile, { dryRun = false } = {}) {
  const targets = targetsFor(home, profile);
  const vars = profileVars(home, profile);
  const backupDir = path.join(home, 'state', 'backups', 'hosts', 'codex');
  const results = [];
  const warnings = [];

  validateEnabledExist(ctx, profile, 'mcp');
  validateEnabledExist(ctx, profile, 'skill');
  validateEnabledExist(ctx, profile, 'rule');

  // 1) MCP：生成 [mcp_servers.<key>] 段并合并进 config.toml；只移除本 Adapter 受管的旧段。
  const codexHome = path.dirname(targets.mcpConfig);
  const markerFileDir = codexHome;
  const oldMarker = readManagedMarker(markerFileDir);
  const nextMarkerItems = { ...(oldMarker.items ?? {}) };
  const managedMcpKeys = new Set(Object.keys(nextMarkerItems).filter((key) => key.startsWith('mcp:')).map((key) => key.slice(4)));
  const newMcpBlocks = [];
  const newMcpKeys = new Set();
  let mcpText = '';
  try { mcpText = fs.readFileSync(targets.mcpConfig, 'utf8'); } catch { mcpText = ''; }
  for (const id of enabledIds(profile, 'mcp')) {
    const asset = ctx.manifests.mcp.assets[id];
    const key = mcpKeyForHost(asset, 'codex');
    if (newMcpKeys.has(key)) {
      throw new ConfigError('HOST_MCP_KEY_CONFLICT', `codex 的 MCP 键 ${key} 被多个资产占用：${id}`);
    }
    newMcpKeys.add(key);
    const installedPath = mcpRequiresInstall(asset) ? requireInstalled(ctx, asset).installedPath : '';
    const entry = mcpEntryForHost(asset, { home, vars, installedPath, host: 'codex' });
    newMcpBlocks.push(codexMcpSections(asset, key, entry, { home, vars }));
  }
  for (const [itemKey, item] of Object.entries(nextMarkerItems)) {
    if (itemKey.startsWith('mcp:')) delete nextMarkerItems[itemKey];
  }
  for (const id of enabledIds(profile, 'mcp')) {
    const asset = ctx.manifests.mcp.assets[id];
    nextMarkerItems[`mcp:${mcpKeyForHost(asset, 'codex')}`] = { assetKey: assetKey(asset) };
  }
  const { preamble, sections } = splitTomlSections(mcpText);
  const keptSections = sections.filter((section) => {
    const key = mcpServerKeyOfHeader(section.header);
    if (!key) return true;
    if (newMcpKeys.has(key)) return false;
    if (managedMcpKeys.has(key)) return false;
    return true;
  });
  const outLines = [...preamble];
  for (const section of keptSections) outLines.push(...section.lines);
  let nextConfigText = outLines.join('\n');
  if (!nextConfigText.endsWith('\n')) nextConfigText += '\n';
  if (newMcpBlocks.length > 0) nextConfigText += '\n' + newMcpBlocks.join('\n');
  const mcpWritten = writeManagedFile(targets.mcpConfig, nextConfigText, { dryRun, backupDir });
  results.push({ path: targets.mcpConfig, ...mcpWritten });

  // 2) Skills：复制启用的已安装技能到 Codex 用户技能目录（~/.agents/skills）；不覆盖未受管理目录。
  ensureDir(targets.skillsDir);
  const skillsMarker = readManagedMarker(targets.skillsDir);
  const nextSkillItems = { ...(skillsMarker.items ?? {}) };
  const archiveSkills = path.join(targets.skillsDir, '.agent-config-archive');
  for (const id of enabledIds(profile, 'skill')) {
    const asset = ctx.manifests.skill.assets[id];
    const { installedPath } = requireInstalled(ctx, asset);
    const target = path.join(targets.skillsDir, id);
    if (fs.existsSync(target) && !nextSkillItems[id]) {
      warnings.push({ code: 'UNMANAGED_SKILL_CONFLICT', message: `Codex 技能目录已有未受管理的同名目录 ${id}，未覆盖；请先移走或归档` });
      continue;
    }
    const sync = syncDirEntry({ sourceDir: installedPath, targetDir: target, archiveRoot: archiveSkills, dryRun, backupDir });
    nextSkillItems[id] = { assetKey: assetKey(asset), source: installedPath };
    results.push({ path: target, ...sync });
  }
  for (const [id, info] of Object.entries(nextSkillItems)) {
    if (isEnabled(profile, 'skill', id)) continue;
    const target = path.join(targets.skillsDir, id);
    if (fs.existsSync(target)) {
      if (!dryRun) {
        const dest = archivePath(target, archiveSkills);
        fs.renameSync(target, dest);
      }
      results.push({ path: target, changed: true, written: !dryRun, archived: true });
    }
    delete nextSkillItems[id];
  }
  const markerWritten = writeManagedMarker(targets.skillsDir, { kind: 'codex-skills', items: nextSkillItems }, { dryRun });
  results.push({ path: path.join(targets.skillsDir, '.agent-config-managed.json'), ...markerWritten });

  // 3) Rules：把启用的 global + hosts/codex 规则按顺序拼成 ~/.codex/AGENTS.md（Codex 启动会话时读一次）。
  const ruleAssets = [];
  for (const id of enabledIds(profile, 'rule')) {
    const asset = ctx.manifests.rule.assets[id];
    const scope = ruleScope(asset);
    if (!(scope.scope === 'global' || (scope.scope === 'host' && scope.host === 'codex'))) continue;
    const { installedPath } = requireInstalled(ctx, asset);
    if (!fs.existsSync(installedPath) || !fs.statSync(installedPath).isFile()) {
      throw new ConfigError('ASSET_RULE_MISSING', `${assetKey(asset)} 规则文件不存在：${installedPath}`);
    }
    ruleAssets.push({ id, scope, rel: ruleRelativePath(asset), installedPath });
  }
  ruleAssets.sort((a, b) => {
    if (a.scope.scope !== b.scope.scope) return a.scope.scope === 'global' ? -1 : 1;
    return a.rel.localeCompare(b.rel);
  });
  const ruleParts = [
    '<!-- 由 agent-config（Codex Adapter）从 agent-rules 生成：启用的 global/*.md 与 hosts/codex/*.md 按顺序拼接；勿手改，改源文件后重新运行 agent-config sync --host codex -->',
    ...ruleAssets.map((item) => fs.readFileSync(item.installedPath, 'utf8').replace(/\s+$/, '')),
  ];
  const rulesWritten = writeManagedFile(targets.rulesFile, ruleParts.join('\n\n') + '\n', { dryRun, backupDir });
  results.push({ path: targets.rulesFile, ...rulesWritten });
  for (const key of Object.keys(nextMarkerItems)) {
    if (key.startsWith('rule:')) delete nextMarkerItems[key];
  }
  for (const item of ruleAssets) nextMarkerItems[`rule:${item.rel}`] = { assetKey: assetKey(ctx.manifests.rule.assets[item.id]) };
  const codexMarkerWritten = writeManagedMarker(markerFileDir, { kind: 'codex', items: nextMarkerItems }, { dryRun });
  results.push({ path: path.join(markerFileDir, '.agent-config-managed.json'), ...codexMarkerWritten });

  return {
    host: 'codex',
    dryRun,
    changed: results.some((item) => item.changed),
    files: results,
    warnings,
  };
}
