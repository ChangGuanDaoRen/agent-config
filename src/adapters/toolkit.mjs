// agent-toolkit Adapter：执行引擎不需要 Skills/Rules 资产 Profile；外部 MCP 的信任/审批策略
// 必须在工作区 mcp-servers.json 显式配置，agent-config 不自动生成或放宽策略。
import { ConfigError } from '../errors.mjs';
import { readJson } from '../util/fs.mjs';
import { targetPath } from './common.mjs';

const NOTE = 'agent-toolkit 的能力与 Workflow 来自代码与工作区，不使用 Skills/Rules 资产 Profile；外部 MCP 的信任/审批/幂等/暴露级别必须在工作区 mcp-servers.json 本地显式配置，agent-config 不自动生成也不放宽策略。';

export function readToolkit(home, ctx, profile) {
  const mcpConfig = targetPath(home, profile, 'mcpConfig', { required: false });
  return {
    host: 'toolkit',
    targets: mcpConfig ? { mcpConfig } : {},
    configured: { mcp: mcpConfig && readJson(mcpConfig, null) ? Object.keys(readJson(mcpConfig, { servers: [] }).servers ?? {}) : [] },
    enabled: { mcps: [], skills: [], rules: [] },
    note: profile.notes || NOTE,
  };
}

export function syncToolkit(home, ctx, profile) {
  return {
    host: 'toolkit',
    dryRun: false,
    changed: false,
    skipped: true,
    reason: profile.notes || NOTE,
    files: [],
    warnings: [],
  };
}
