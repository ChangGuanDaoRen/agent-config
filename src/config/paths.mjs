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
  return {
    AGENT_CONFIG_HOME: base,
    MY_AGENT_HOME: process.env.MY_AGENT_HOME ? path.resolve(process.env.MY_AGENT_HOME) : path.resolve(base, '..', 'my-agent'),
    PI_AGENT_DIR: process.env.PI_AGENT_DIR ? path.resolve(process.env.PI_AGENT_DIR) : path.join(os.homedir(), '.pi', 'agent'),
    MY_KEY_DIR: process.env.MY_KEY_DIR ? path.resolve(process.env.MY_KEY_DIR) : path.resolve(base, '..', 'my', 'key'),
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
