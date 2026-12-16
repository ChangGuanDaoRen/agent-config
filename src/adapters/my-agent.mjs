// my-agent Adapter：按真实格式读写 data/mcp.json、data/skills.json（disabled/aliases）与 data/rules.json。
import fs from 'node:fs';
import path from 'node:path';
import { ConfigError, assertConfig } from '../errors.mjs';
import { readJson, writeConfigJson } from '../util/fs.mjs';
import { assetKey, ruleRelativePath, ruleScope, targetPath, profileVars, requireInstalled, mcpEntryForHost } from './common.mjs';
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

  // 1) MCP 配置：保留非本工具管理的条目（如 memory / context7），只重写 manifest 管理的条目。
  validateEnabledExist(ctx, profile, 'mcp');
  const manifestMcpIds = Object.keys(ctx.manifests.mcp?.assets ?? {});
  const oldMcp = readJson(targets.mcpConfig, {});
  assertConfig(oldMcp && typeof oldMcp === 'object' && !Array.isArray(oldMcp), 'HOST_CONFIG_INVALID', `${targets.mcpConfig} 顶层必须是对象`);
  const nextMcp = { ...oldMcp };
  for (const id of manifestMcpIds) {
    if (isEnabled(profile, 'mcp', id)) {
      const asset = ctx.manifests.mcp.assets[id];
      const { installedPath } = requireInstalled(ctx, asset);
      nextMcp[id] = mcpEntryForHost(asset, { home, vars, installedPath });
    } else {
      delete nextMcp[id];
    }
  }
  const mcpWritten = writeConfigJson(targets.mcpConfig, nextMcp, { dryRun, backupDir });
  results.push({ path: targets.mcpConfig, ...mcpWritten });

  // 2) Skills 配置：只改 disabled（manifest 管理的 skill），保留 aliases / 旧 skills 记录等字段。
  validateEnabledExist(ctx, profile, 'skill');
  const oldSkills = readJson(targets.skillsConfig, {});
  const skillIds = Object.keys(ctx.manifests.skill?.assets ?? {});
  const managedSkills = new Set(skillIds);
  const oldDisabled = Array.isArray(oldSkills?.disabled) ? oldSkills.disabled.map(String) : [];
  const nextDisabled = new Set(oldDisabled.filter((name) => !managedSkills.has(name)));
  for (const id of skillIds) if (!isEnabled(profile, 'skill', id)) nextDisabled.add(id);
  for (const id of skillIds) if (isEnabled(profile, 'skill', id)) requireInstalled(ctx, ctx.manifests.skill.assets[id]);
  const nextSkills = { ...oldSkills, disabled: [...nextDisabled].sort() };
  if (!Array.isArray(nextSkills.aliases)) {
    if (!nextSkills.aliases || typeof nextSkills.aliases !== 'object') delete nextSkills.aliases;
  }
  const skillsWritten = writeConfigJson(targets.skillsConfig, nextSkills, { dryRun, backupDir });
  results.push({ path: targets.skillsConfig, ...skillsWritten });

  // 3) Rules 配置：只禁用本 Host 实际会加载的作用域内、未启用的 manifest 规则文件。
  validateEnabledExist(ctx, profile, 'rule');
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
    if (isEnabled(profile, 'rule', asset.id)) requireInstalled(ctx, asset);
    else nextRuleDisabled.add(ruleRelativePath(asset));
  }
  const nextRules = { ...oldRules, disabled: [...nextRuleDisabled].sort() };
  const rulesWritten = writeConfigJson(targets.rulesConfig, nextRules, { dryRun, backupDir });
  results.push({ path: targets.rulesConfig, ...rulesWritten });

  return {
    host: 'my-agent', dryRun, changed: results.some((item) => item.changed),
    files: results, warnings,
  };
}
