// Pi Adapter：按 Pi 真实格式读写 ~/.pi/agent/mcp.json（mcpServers）、skills/<name>/ 与 rules/{global,hosts/pi}/。
import fs from 'node:fs';
import path from 'node:path';
import { ConfigError, assertConfig } from '../errors.mjs';
import { archivePath, assetKey, mcpEntryForHost, mcpKeyForHost, profileVars, readManagedMarker, requireInstalled, ruleRelativePath, ruleScope, syncDirEntry, targetPath, writeConfigJson, writeManagedFile, writeManagedMarker } from './common.mjs';
import { mcpRequiresInstall } from '../manifests/load.mjs';
import { enabledIds, isEnabled } from '../profiles/load.mjs';
import { ensureDir, readJson, stampNow } from '../util/fs.mjs';

function targetsFor(home, profile) {
  return {
    mcpConfig: targetPath(home, profile, 'mcpConfig', { required: true }),
    skillsDir: targetPath(home, profile, 'skillsDir', { required: true }),
    rulesDir: targetPath(home, profile, 'rulesDir', { required: true }),
  };
}

function piMcpEntry(asset, entry) {
  const pi = asset.pi && typeof asset.pi === 'object' ? asset.pi : {};
  const { transport: _transport, ...rest } = entry;
  return {
    ...rest,
    ...(asset.description ? { description: asset.description } : {}),
    ...(pi.exposure ? { exposure: pi.exposure } : {}),
    ...(pi.timeout ? { timeout: pi.timeout } : {}),
    ...(pi.toolExposure ? { toolExposure: pi.toolExposure } : {}),
  };
}

export function readPi(home, ctx, profile) {
  const targets = targetsFor(home, profile);
  const mcp = readJson(targets.mcpConfig, { mcpServers: {} });
  let skillNames = [];
  try { skillNames = fs.readdirSync(targets.skillsDir, { withFileTypes: true }).filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && fs.existsSync(path.join(targets.skillsDir, entry.name, 'SKILL.md'))).map((entry) => entry.name).sort(); } catch { /* 目录未建 */ }
  return {
    host: 'pi',
    targets,
    configured: {
      mcp: Object.keys(mcp?.mcpServers && typeof mcp.mcpServers === 'object' ? mcp.mcpServers : {}),
      skills: skillNames,
      rulesManaged: Object.keys(readManagedMarker(targets.rulesDir).items ?? {}),
    },
    enabled: { mcps: enabledIds(profile, 'mcp'), skills: enabledIds(profile, 'skill'), rules: enabledIds(profile, 'rule') },
  };
}

function validateEnabledExist(ctx, profile, type) {
  for (const id of enabledIds(profile, type)) {
    if (!ctx.manifests[type]?.assets?.[id]) throw new ConfigError('PROFILE_UNKNOWN_ASSET', `${profile.host} 启用了不存在的 ${type}:${id}`);
  }
}

export function syncPi(home, ctx, profile, { dryRun = false } = {}) {
  const targets = targetsFor(home, profile);
  const vars = profileVars(home, profile);
  const backupDir = path.join(home, 'state', 'backups', 'hosts', 'pi');
  const results = [];
  const warnings = [];

  // 1) MCP：保留非受管条目；按 Host 键名映射写入/清理；先完成所有校验再写文件。
  validateEnabledExist(ctx, profile, 'mcp');
  validateEnabledExist(ctx, profile, 'skill');
  validateEnabledExist(ctx, profile, 'rule');
  const oldMcp = readJson(targets.mcpConfig, { mcpServers: {} });
  assertConfig(oldMcp && typeof oldMcp === 'object' && !Array.isArray(oldMcp), 'HOST_CONFIG_INVALID', `${targets.mcpConfig} 顶层必须是对象`);
  const oldServers = oldMcp.mcpServers && typeof oldMcp.mcpServers === 'object' ? oldMcp.mcpServers : {};
  const nextServers = { ...oldServers };
  const enabledMcpKeys = new Map();
  const mcpWrites = new Map();
  for (const id of enabledIds(profile, 'mcp')) {
    const asset = ctx.manifests.mcp.assets[id];
    const key = mcpKeyForHost(asset, 'pi');
    if (enabledMcpKeys.has(key)) {
      throw new ConfigError('HOST_MCP_KEY_CONFLICT', `pi 的 MCP 键 ${key} 被多个资产占用：${enabledMcpKeys.get(key)} 与 ${id}`);
    }
    enabledMcpKeys.set(key, id);
    const installedPath = mcpRequiresInstall(asset) ? requireInstalled(ctx, asset).installedPath : '';
    mcpWrites.set(key, piMcpEntry(asset, mcpEntryForHost(asset, { home, vars, installedPath, host: 'pi' })));
  }
  for (const id of enabledIds(profile, 'skill')) requireInstalled(ctx, ctx.manifests.skill.assets[id]);
  for (const id of enabledIds(profile, 'rule')) {
    const asset = ctx.manifests.rule.assets[id];
    const { installedPath } = requireInstalled(ctx, asset);
    if (!fs.existsSync(installedPath) || !fs.statSync(installedPath).isFile()) throw new ConfigError('ASSET_RULE_MISSING', `${assetKey(asset)} 规则文件不存在：${installedPath}`);
  }
  for (const [key, entry] of mcpWrites) nextServers[key] = entry;
  for (const asset of Object.values(ctx.manifests.mcp?.assets ?? {})) {
    const key = mcpKeyForHost(asset, 'pi');
    if (!enabledMcpKeys.has(key)) delete nextServers[key];
  }
  const mcpWritten = writeConfigJson(targets.mcpConfig, { ...oldMcp, mcpServers: nextServers }, { dryRun, backupDir });
  results.push({ path: targets.mcpConfig, ...mcpWritten });

  // 2) Skills：复制启用的已安装技能到 Pi skills 目录；不覆盖未受管理的同名目录。
  ensureDir(targets.skillsDir);
  const skillsMarker = readManagedMarker(targets.skillsDir);
  const nextSkillItems = { ...(skillsMarker.items ?? {}) };
  const archiveSkills = path.join(targets.skillsDir, '.agent-config-archive');
  let skillsChanged = false;
  for (const id of enabledIds(profile, 'skill')) {
    const asset = ctx.manifests.skill.assets[id];
    const { installedPath } = requireInstalled(ctx, asset);
    const target = path.join(targets.skillsDir, id);
    if (fs.existsSync(target) && !nextSkillItems[id]) {
      warnings.push({ code: 'UNMANAGED_SKILL_CONFLICT', message: `Pi 技能目录已有未受管理的同名目录 ${id}，未覆盖；请先移走或归档` });
      continue;
    }
    const sync = syncDirEntry({ sourceDir: installedPath, targetDir: target, archiveRoot: archiveSkills, dryRun, backupDir });
    if (sync.changed) skillsChanged = true;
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
      skillsChanged = true;
      results.push({ path: target, changed: true, written: !dryRun, archived: true });
    }
    delete nextSkillItems[id];
  }
  const markerWritten = writeManagedMarker(targets.skillsDir, { kind: 'pi-skills', items: nextSkillItems }, { dryRun });
  results.push({ path: path.join(targets.skillsDir, '.agent-config-managed.json'), ...markerWritten });
  if (markerWritten.changed) skillsChanged = true;

  // 3) Rules：按 global / hosts/pi 目录写入启用规则；删除只针对 markers 中受管理文件（归档不物理删）。
  ensureDir(targets.rulesDir);
  const rulesMarker = readManagedMarker(targets.rulesDir);
  const nextRuleItems = { ...(rulesMarker.items ?? {}) };
  const archiveRules = path.join(targets.rulesDir, '.agent-config-archive');
  const rulesChangedPaths = [];
  for (const id of enabledIds(profile, 'rule')) {
    const asset = ctx.manifests.rule.assets[id];
    const sc = ruleScope(asset);
    let relTarget;
    if (sc.scope === 'global') {
      relTarget = path.posix.join('global', path.posix.basename(ruleRelativePath(asset)));
    } else if (sc.scope === 'host' && sc.host === 'pi') {
      relTarget = path.posix.join('hosts', 'pi', path.posix.basename(ruleRelativePath(asset)));
    } else {
      continue; // 属于其它 Host 的规则不同步到 Pi
    }
    const { installedPath } = requireInstalled(ctx, asset);
    if (!fs.existsSync(installedPath) || !fs.statSync(installedPath).isFile()) throw new ConfigError('ASSET_RULE_MISSING', `${assetKey(asset)} 规则文件不存在：${installedPath}`);
    const target = path.join(targets.rulesDir, ...relTarget.split('/'));
    const text = fs.readFileSync(installedPath, 'utf8');
    const written = writeManagedFile(target, text, { dryRun, backupDir });
    nextRuleItems[relTarget] = { assetKey: assetKey(asset), source: installedPath };
    if (written.changed) rulesChangedPaths.push(target);
    results.push({ path: target, ...written });
  }
  for (const rel of Object.keys(nextRuleItems)) {
    const item = nextRuleItems[rel];
    const enabledAsset = item?.assetKey?.startsWith('rule:') ? ctx.manifests.rule.assets[item.assetKey.slice(5)] : null;
    if (enabledAsset && isEnabled(profile, 'rule', enabledAsset.id)) continue;
    // 如果 rel 仍然被某个启用资产占用（例如 enabled 列表在遍历时写入），跳过
    if (fs.existsSync(path.join(targets.rulesDir, ...rel.split('/')))) {
      const target = path.join(targets.rulesDir, ...rel.split('/'));
      if (!dryRun) {
        const dest = archivePath(target, archiveRules);
        fs.renameSync(target, dest);
      }
      rulesChangedPaths.push(target);
      results.push({ path: target, changed: true, written: !dryRun, archived: true });
    }
    delete nextRuleItems[rel];
  }
  const rulesMarkerWritten = writeManagedMarker(targets.rulesDir, { kind: 'pi-rules', items: nextRuleItems }, { dryRun });
  results.push({ path: path.join(targets.rulesDir, '.agent-config-managed.json'), ...rulesMarkerWritten });

  return {
    host: 'pi', dryRun,
    changed: results.some((item) => item.changed),
    files: results, warnings,
  };
}
