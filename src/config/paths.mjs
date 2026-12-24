// 路径变量展开：配置里只写相对路径或 ${ENV_VAR} 占位符，避免把机器绝对路径写死在资产清单/Profile。
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigError } from '../errors.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PACKAGE_ROOT = path.resolve(HERE, '..', '..');

export function resolveHome(explicit) {
  if (explicit) return path.resolve(explicit);
  if (process.env.AGENT_CONFIG_HOME) return path.resolve(process.env.AGENT_CONFIG_HOME);
  return PACKAGE_ROOT;
}

export function defaultVars(home) {
  const base = path.resolve(home);
  // Memory 代码仓库与私人记忆数据根分离：
  //   MEMORY_REPO_PATH = 记忆引擎 Git 仓库路径（只存 engine 代码/模板/测试）
  //   MEMORY_ROOT      = 实际私人记忆数据目录（不进版本库，不放进 agent-config）
  // 本机布局 C:/tools/agent-config 的 ../../my/memory 即 C:/my/memory；可用 env 覆盖。
  const defaultMemory = path.resolve(base, '..', '..', 'my', 'memory');
  return {
    AGENT_CONFIG_HOME: base,
    MY_AGENT_HOME: process.env.MY_AGENT_HOME ? path.resolve(process.env.MY_AGENT_HOME) : path.resolve(base, '..', 'my-agent'),
    PI_AGENT_DIR: process.env.PI_AGENT_DIR ? path.resolve(process.env.PI_AGENT_DIR) : path.join(os.homedir(), '.pi', 'agent'),
    CODEX_HOME: process.env.CODEX_HOME ? path.resolve(process.env.CODEX_HOME) : path.join(os.homedir(), '.codex'),
    MY_KEY_DIR: process.env.MY_KEY_DIR ? path.resolve(process.env.MY_KEY_DIR) : path.resolve(base, '..', '..', 'my', 'key'),
    MEMORY_REPO_PATH: process.env.MEMORY_REPO_PATH ? path.resolve(process.env.MEMORY_REPO_PATH) : defaultMemory,
    MEMORY_ROOT: process.env.MEMORY_ROOT ? path.resolve(process.env.MEMORY_ROOT) : defaultMemory,
    MEMORY_AGENT_ID: process.env.MEMORY_AGENT_ID ?? '',
    MEMORY_ACCESS_PROFILE: process.env.MEMORY_ACCESS_PROFILE ?? '',
    NODE_EXE: process.execPath,
    HOME: os.homedir(),
  };
}

export function expandTemplate(value, vars = {}) {
  if (typeof value !== 'string') return value;
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name) => {
    const resolved = vars[name] ?? process.env[name];
    if (resolved === undefined) throw new ConfigError('PATH_VAR_MISSING', `路径变量未定义：${name}`);
    return String(resolved);
  });
}

export function resolveConfigPath(value, { home, vars = {}, base = null } = {}) {
  if (typeof value !== 'string' || value.trim() === '') return '';
  const expanded = expandTemplate(value.trim(), { ...defaultVars(home), ...vars });
  return path.resolve(base ?? home, expanded);
}

export function resolveWorkspacePath(relPath, home, vars = {}) {
  return path.resolve(home, expandTemplate(relPath, { ...defaultVars(home), ...vars }));
}
