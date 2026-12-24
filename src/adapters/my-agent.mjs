// my-agent Adapter：按真实格式读写 data/mcp.json、data/skills.json（disabled/aliases）与 data/rules.json。
import fs from 'node:fs';
import path from 'node:path';
import { ConfigError, assertConfig } from '../errors.mjs';
import { readJson, writeConfigJson } from '../util/fs.mjs';
import { assetKey, ruleRelativePath, ruleScope, targetPath, profileVars, requireInstalled, mcpEntryForHost, mcpKeyForHost } from './common.mjs';
import { mcpRequiresInstall } from '../manifests/load.mjs';
import { enabledIds, isEnabled } from '../profiles/load.mjs';

function targetsFor(home, profile) {
  return {
    mcpConfig: targetPath(home, profile, 'mcpConfig', { required: true }),
    skillsConfig: targetPath(home, profile, 'skillsConfig', { required: true }),
    rulesConfig: targetPath(home, profile, 'rulesConfig', { required: true }),
  };
}

export function readMyAgent(home, ctx, profile) {
  const targets = targetsFor(home, profile);
  const mcp = readJson(targets.mcpConfig, {});
  const skillsConfig = readJson(targets.skillsConfig, {});
  const rulesConfig = readJson(targets.rulesConfig, {});
  return {
    host: 'my-agent',
    targets,
    configured: {
      mcp: Object.keys(mcp && typeof mcp === 'object' ? mcp : {}),
      skillsDisabled: Array.isArray(skillsConfig?.disabled) ? skillsConfig.disabled : [],
      rulesDisabled: Array.isArray(rulesConfig?.disabled) ? rulesConfig.disabled : [],
    },
    enabled: {
      mcps: enabledIds(profile, 'mcp'),
      skills: enabledIds(profile, 'skill'),
      rules: enabledIds(profile, 'rule'),
    },
  };
}

function validateEnabledExist(ctx, profile, type) {
  for (const id of enabledIds(profile, type)) {
    if (!ctx.manifests[type]?.assets?.[id]) throw new ConfigError('PROFILE_UNKNOWN_ASSET', `${profile.host} 启用了不存在的 ${type}:${id}`);
  }
}

export function syncMyAgent(home, ctx, profile, { dryRun = false } = {}) {
  const targets = targetsFor(home, profile);
  const vars = profileVars(home, profile);
  const backupDir = path.join(home, 'state', 'backups', 'hosts', 'my-agent');
  const results = [];
  const warnings = [];

  // 1) MCP 配置：保留非受管条目；按 Host 键名映射写入/清理；先完成所有校验再写文件。
  validateEnabledExist(ctx, profile, 'mcp');
  validateEnabledExist(ctx, profile, 'skill');
  validateEnabledExist(ctx, profile, 'rule');
  const oldMcp = readJson(targets.mcpConfig, {});
  assertConfig(oldMcp && typeof oldMcp === 'object' && !Array.isArray(oldMcp), 'HOST_CONFIG_INVALID', `${targets.mcpConfig} 顶层必须是对象`);
  const nextMcp = { ...oldMcp };
  const enabledMcpKeys = new Map();
  const mcpWrites = new Map();
  for (const id of enabledIds(profile, 'mcp')) {
    const asset = ctx.manifests.mcp.assets[id];
    if ((asset.transport ?? 'stdio') === 'http') {
      throw new ConfigError('HOST_MCP_TRANSPORT_UNSUPPORTED', `my-agent 只支持 stdio MCP，不能启用 HTTP 资产：${assetKey(asset)}`);
    }
    const key = mcpKeyForHost(asset, 'my-agent');
    if (enabledMcpKeys.has(key)) {
      throw new ConfigError('HOST_MCP_KEY_CONFLICT', `my-agent 的 MCP 键 ${key} 被多个资产占用：${enabledMcpKeys.get(key)} 与 ${id}`);
    }
    enabledMcpKeys.set(key, id);
    const installedPath = mcpRequiresInstall(asset) ? requireInstalled(ctx, asset).installedPath : '';
    mcpWrites.set(key, mcpEntryForHost(asset, { home, vars, installedPath, host: 'my-agent' }));
  }
  for (const id of enabledIds(profile, 'skill')) requireInstalled(ctx, ctx.manifests.skill.assets[id]);
  for (const asset of Object.values(ctx.manifests.rule?.assets ?? {})) {
    const sc = ruleScope(asset);
    if ((sc.scope === 'global' || (sc.scope === 'host' && sc.host === 'my-agent')) && isEnabled(profile, 'rule', asset.id)) requireInstalled(ctx, asset);
  }
  for (const [key, entry] of mcpWrites) nextMcp[key] = entry;
  for (const asset of Object.values(ctx.manifests.mcp?.assets ?? {})) {
    const key = mcpKeyForHost(asset, 'my-agent');
    if (!enabledMcpKeys.has(key)) delete nextMcp[key];
  }
  const mcpWritten = writeConfigJson(targets.mcpConfig, nextMcp, { dryRun, backupDir });
  results.push({ path: targets.mcpConfig, ...mcpWritten });

  // 2) Skills 配置：只改 disabled（manifest 管理的 skill），保留 aliases / 旧 skills 记录等字段。
  const oldSkills = readJson(targets.skillsConfig, {});
  const skillIds = Object.keys(ctx.manifests.skill?.assets ?? {});
  const managedSkills = new Set(skillIds);
  const oldDisabled = Array.isArray(oldSkills?.disabled) ? oldSkills.disabled.map(String) : [];
  const nextDisabled = new Set(oldDisabled.filter((name) => !managedSkills.has(name)));
  for (const id of skillIds) if (!isEnabled(profile, 'skill', id)) nextDisabled.add(id);
  const nextSkills = { ...oldSkills, disabled: [...nextDisabled].sort() };
  if (!Array.isArray(nextSkills.aliases)) {
    if (!nextSkills.aliases || typeof nextSkills.aliases !== 'object') delete nextSkills.aliases;
  }
  const skillsWritten = writeConfigJson(targets.skillsConfig, nextSkills, { dryRun, backupDir });
  results.push({ path: targets.skillsConfig, ...skillsWritten });

  // 3) Rules 配置：只禁用本 Host 实际会加载的作用域内、未启用的 manifest 规则文件。
  const oldRules = readJson(targets.rulesConfig, {});
  const ruleAssets = Object.values(ctx.manifests.rule?.assets ?? {});
  const relevant = ruleAssets.filter((asset) => {
    const sc = ruleScope(asset);
    return sc.scope === 'global' || (sc.scope === 'host' && sc.host === 'my-agent');
  });
  const managedPaths = new Set(relevant.map(ruleRelativePath));
  const oldRuleDisabled = Array.isArray(oldRules?.disabled) ? oldRules.disabled.map((item) => String(item).replace(/\\/g, '/')) : [];
  const nextRuleDisabled = new Set(oldRuleDisabled.filter((item) => !managedPaths.has(item)));
  for (const asset of relevant) {
    if (!isEnabled(profile, 'rule', asset.id)) nextRuleDisabled.add(ruleRelativePath(asset));
  }
  const nextRules = { ...oldRules, disabled: [...nextRuleDisabled].sort() };
  const rulesWritten = writeConfigJson(targets.rulesConfig, nextRules, { dryRun, backupDir });
  results.push({ path: targets.rulesConfig, ...rulesWritten });

  return {
    host: 'my-agent', dryRun, changed: results.some((item) => item.changed),
    files: results, warnings,
  };
}
