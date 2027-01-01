// 资产 Manifest：mcps / skills / rules / agents 分开文件维护，描述资产来源与元数据，不存凭据。
import path from 'node:path';
import { ConfigError, assertConfig } from '../errors.mjs';
import { readJsonStrict } from '../util/fs.mjs';

export const MANIFEST_FILES = {
  mcp: 'mcps.json',
  skill: 'skills.json',
  rule: 'rules.json',
  agent: 'agents.json',
};

// 统一外部能力模型的字段枚举（Source / Asset / Adapter / Mount / Load Policy / Execution Model 分开表达）。
export const ADAPTERS = ['mcp-stdio', 'mcp-http', 'filesystem', 'git', 'cli', 'http', 'a2a', 'acp', 'hook', 'context-provider', 'toolkit-workflow', 'host'];
export const LOAD_POLICIES = ['always', 'metadata-only', 'on-demand', 'task-match', 'explicit', 'lifecycle'];
export const EXECUTION_MODELS = ['prompt-inject', 'file-read', 'mcp-tool', 'http', 'cli', 'context-retrieval', 'lifecycle-hook', 'external-agent', 'toolkit-workflow'];
export const SCOPES = ['global', 'host', 'member', 'project', 'workspace', 'task', 'session'];
export const TRUST_LEVELS = ['trusted', 'verified', 'unverified', 'external'];

const ID_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/;
const TYPE_PLURALS = { mcp: 'mcps', skill: 'skills', rule: 'rules', agent: 'agents' };
const SECRET_KEY_RE = /^(?:token|password|passwd|secret|apikey|api_key|authorization|cookie|credential|privatekey|private_key)$/i;
const SAFE_SECRET_TEMPLATE_RE = /^(?:Bearer\s+)?\$\{[A-Za-z_][A-Za-z0-9_]*\}$/i;

export function mcpRequiresInstall(asset) {
  if (asset?.type !== 'mcp') return true;
  if ((asset.transport ?? 'stdio') === 'http') return false;
  if ((asset.runtime ?? 'node') === 'command') return false;
  return true;
}

export function normalizeType(type) {
  const key = String(type ?? '').trim().toLowerCase();
  const map = {
    mcp: 'mcp', mcps: 'mcp',
    skill: 'skill', skills: 'skill',
    rule: 'rule', rules: 'rule',
    agent: 'agent', agents: 'agent',
  };
  return map[key] ?? '';
}

function scanSecrets(value, trail = '') {
  const issues = [];
  if (Array.isArray(value)) {
    value.forEach((item, index) => issues.push(...scanSecrets(item, `${trail}[${index}]`)));
    return issues;
  }
  if (!value || typeof value !== 'object') return issues;
  for (const [key, child] of Object.entries(value)) {
    const nextTrail = trail ? `${trail}.${key}` : key;
    if (SECRET_KEY_RE.test(key) && typeof child === 'string') {
      const trimmed = child.trim();
      const dynamicCommand = trimmed.startsWith('!') && trimmed.length > 1;
      if (!dynamicCommand && !SAFE_SECRET_TEMPLATE_RE.test(trimmed)) {
        issues.push({ path: nextTrail, message: 'Manifest 禁止保存明文凭据/密钥，请改用环境变量占位符或 !command 动态命令' });
      }
      continue;
    }
    if (child && typeof child === 'object') issues.push(...scanSecrets(child, nextTrail));
  }
  return issues;
}

function validateSource(source, id, file) {
  assertConfig(source && typeof source === 'object', 'MANIFEST_BAD_SOURCE', `${file}:${id} 缺少 source`);
  assertConfig(['local', 'git'].includes(source.type), 'MANIFEST_BAD_SOURCE', `${file}:${id} source.type 只能是 local 或 git`);
  if (source.type === 'local') {
    assertConfig(typeof source.path === 'string' && source.path.trim() !== '', 'MANIFEST_BAD_SOURCE', `${file}:${id} local source 需要 path`);
  } else {
    assertConfig(typeof source.url === 'string' && source.url.trim() !== '', 'MANIFEST_BAD_SOURCE', `${file}:${id} git source 需要 url`);
  }
  if (source.subpath !== undefined) assertConfig(typeof source.subpath === 'string', 'MANIFEST_BAD_SOURCE', `${file}:${id} source.subpath 必须是字符串`);
  if (source.ref !== undefined) assertConfig(typeof source.ref === 'string' && source.ref !== '', 'MANIFEST_BAD_SOURCE', `${file}:${id} source.ref 必须是非空字符串`);
}

/** 统一外部能力模型的附加字段校验（全部可选；缺省由 catalog 推导默认值）。 */
function validateCatalogFields(asset, id, file) {
  const where = `${file}:${id}`;
  if (asset.name !== undefined) assertConfig(typeof asset.name === 'string' && asset.name.trim() !== '' && asset.name.length <= 120, 'MANIFEST_BAD_FIELD', `${where} name 必须是非空字符串（≤120 字）`);
  if (asset.adapter !== undefined) assertConfig(ADAPTERS.includes(asset.adapter), 'MANIFEST_BAD_FIELD', `${where} adapter 只能是 ${ADAPTERS.join('/')}`);
  if (asset.loadPolicy !== undefined) assertConfig(LOAD_POLICIES.includes(asset.loadPolicy), 'MANIFEST_BAD_FIELD', `${where} loadPolicy 只能是 ${LOAD_POLICIES.join('/')}`);
  if (asset.executionModel !== undefined) assertConfig(EXECUTION_MODELS.includes(asset.executionModel), 'MANIFEST_BAD_FIELD', `${where} executionModel 只能是 ${EXECUTION_MODELS.join('/')}`);
  if (asset.scope !== undefined) assertConfig(SCOPES.includes(asset.scope), 'MANIFEST_BAD_FIELD', `${where} scope 只能是 ${SCOPES.join('/')}`);
  if (asset.trustLevel !== undefined) assertConfig(TRUST_LEVELS.includes(asset.trustLevel), 'MANIFEST_BAD_FIELD', `${where} trustLevel 只能是 ${TRUST_LEVELS.join('/')}`);
  if (asset.requiredCapabilities !== undefined) {
    assertConfig(Array.isArray(asset.requiredCapabilities) && asset.requiredCapabilities.every((item) => typeof item === 'string' && item.trim() !== ''), 'MANIFEST_BAD_FIELD', `${where} requiredCapabilities 必须是非空字符串数组`);
  }
  if (asset.ignorePatterns !== undefined) {
    assertConfig(Array.isArray(asset.ignorePatterns) && asset.ignorePatterns.every((item) => {
      const text = typeof item === 'string' ? item.trim() : '';
      return text !== '' && !text.includes('\\') && !/^[a-z]:/i.test(text) && !text.split('/').includes('..');
    }), 'MANIFEST_BAD_FIELD', `${where} ignorePatterns 必须是资产根相对glob字符串数组（禁止绝对路径与..）`);
  }
  if (asset.ignorePatterns !== undefined) {
    assertConfig(Array.isArray(asset.ignorePatterns) && asset.ignorePatterns.every((item) => {
      const text = typeof item === 'string' ? item.trim() : '';
      return text !== '' && !text.includes('\\') && !/^[a-z]:/i.test(text) && !text.split('/').includes('..');
    }), 'MANIFEST_BAD_FIELD', `${where} ignorePatterns 必须是资产根相对glob字符串数组（禁止绝对路径与..）`);
  }
  if (asset.dependencies !== undefined) {
    assertConfig(Array.isArray(asset.dependencies), 'MANIFEST_BAD_FIELD', `${where} dependencies 必须是数组`);
    for (const dep of asset.dependencies) {
      const key = typeof dep === 'string' ? dep : (dep && typeof dep === 'object' ? dep.key : '');
      assertConfig(typeof key === 'string' && /^[a-z]+:[a-z0-9][a-z0-9._-]{0,79}$/.test(key), 'MANIFEST_BAD_FIELD', `${where} dependencies 项必须是 type:id（如 mcp:github-mcp）`);
    }
  }
  if (asset.compatibility !== undefined) {
    assertConfig((typeof asset.compatibility === 'string') || (asset.compatibility && typeof asset.compatibility === 'object' && !Array.isArray(asset.compatibility)), 'MANIFEST_BAD_FIELD', `${where} compatibility 必须是字符串或对象`);
  }
  if (asset.localOverride !== undefined) {
    assertConfig(asset.localOverride && typeof asset.localOverride === 'object' && !Array.isArray(asset.localOverride), 'MANIFEST_BAD_FIELD', `${where} localOverride 必须是对象`);
    assertConfig(typeof asset.localOverride.path === 'string' && asset.localOverride.path.trim() !== '', 'MANIFEST_BAD_FIELD', `${where} localOverride 需要 path`);
    if (asset.localOverride.subpath !== undefined) assertConfig(typeof asset.localOverride.subpath === 'string', 'MANIFEST_BAD_FIELD', `${where} localOverride.subpath 必须是字符串`);
  }
}

/** 资产的生效来源：有 localOverride 时用本地覆盖目录，否则用声明的 source。 */
export function effectiveSource(asset) {
  const override = asset?.localOverride;
  if (override && typeof override === 'object' && typeof override.path === 'string' && override.path.trim() !== '') {
    return { type: 'local', path: override.path, ...(override.subpath ? { subpath: override.subpath } : {}) };
  }
  return asset?.source ?? null;
}

/** 依赖归一化：[{ key, optional }]（字符串或 { key, optional }）。 */
export function normalizeDependencies(list) {
  if (!Array.isArray(list)) return [];
  return list.map((item) => (typeof item === 'string'
    ? { key: item, optional: false }
    : { key: String(item?.key ?? ''), optional: item?.optional === true })).filter((item) => item.key !== '');
}

const HOST_OVERRIDE_KEYS = ['args', 'env', 'command', 'url', 'headers', 'options'];

/** hostOverrides：同一来源按 Host 覆盖启动参数（env 合并；args/command/url/headers/options 整体替换）。 */
function validateHostOverrides(asset, id, file) {
  if (asset.hostOverrides === undefined) return;
  const where = `${file}:${id}`;
  assertConfig(asset.hostOverrides && typeof asset.hostOverrides === 'object' && !Array.isArray(asset.hostOverrides), 'MANIFEST_BAD_FIELD', `${where} hostOverrides 必须是对象`);
  for (const [host, patch] of Object.entries(asset.hostOverrides)) {
    assertConfig(/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/.test(host), 'MANIFEST_BAD_FIELD', `${where} hostOverrides.${host} 的 Host 名不合法`);
    assertConfig(patch && typeof patch === 'object' && !Array.isArray(patch), 'MANIFEST_BAD_FIELD', `${where} hostOverrides.${host} 必须是对象`);
    for (const key of Object.keys(patch)) {
      assertConfig(HOST_OVERRIDE_KEYS.includes(key), 'MANIFEST_BAD_FIELD', `${where} hostOverrides.${host}.${key} 只能覆盖 ${HOST_OVERRIDE_KEYS.join('/')}`);
    }
    if (patch.args !== undefined) assertConfig(Array.isArray(patch.args) && patch.args.every((item) => typeof item === 'string'), 'MANIFEST_BAD_FIELD', `${where} hostOverrides.${host}.args 必须是字符串数组`);
    if (patch.env !== undefined) {
      assertConfig(patch.env && typeof patch.env === 'object' && !Array.isArray(patch.env), 'MANIFEST_BAD_FIELD', `${where} hostOverrides.${host}.env 必须是对象`);
      for (const [name, value] of Object.entries(patch.env)) assertConfig(typeof value === 'string', 'MANIFEST_BAD_FIELD', `${where} hostOverrides.${host}.env.${name} 必须是字符串模板`);
    }
    if (patch.command !== undefined) assertConfig(typeof patch.command === 'string' && patch.command.trim() !== '', 'MANIFEST_BAD_FIELD', `${where} hostOverrides.${host}.command 必须是非空字符串`);
    if (patch.url !== undefined) assertConfig(typeof patch.url === 'string' && patch.url.trim() !== '', 'MANIFEST_BAD_FIELD', `${where} hostOverrides.${host}.url 必须是非空字符串`);
    if (patch.headers !== undefined) {
      assertConfig(patch.headers && typeof patch.headers === 'object' && !Array.isArray(patch.headers), 'MANIFEST_BAD_FIELD', `${where} hostOverrides.${host}.headers 必须是对象`);
      for (const [name, value] of Object.entries(patch.headers)) assertConfig(typeof value === 'string' && value.trim() !== '', 'MANIFEST_BAD_FIELD', `${where} hostOverrides.${host}.headers.${name} 必须是非空字符串`);
    }
    if (patch.options !== undefined) assertConfig(patch.options && typeof patch.options === 'object' && !Array.isArray(patch.options), 'MANIFEST_BAD_FIELD', `${where} hostOverrides.${host}.options 必须是对象`);
  }
}

function validateAsset(type, id, asset, file) {
  assertConfig(ID_RE.test(id), 'MANIFEST_BAD_ID', `${file}: 资产 id「${id}」不合法（小写字母/数字/._-）`);
  assertConfig(asset && typeof asset === 'object' && !Array.isArray(asset), 'MANIFEST_BAD_ASSET', `${file}:${id} 不是对象`);
  assertConfig(asset.type === type, 'MANIFEST_TYPE_MISMATCH', `${file}:${id} 的 type 应为 ${type}`);
  assertConfig(typeof asset.description === 'string' && asset.description.trim() !== '', 'MANIFEST_NO_DESCRIPTION', `${file}:${id} 缺少 description`);
  validateCatalogFields(asset, id, file);
  if (asset.version !== undefined) assertConfig(typeof asset.version === 'string' && asset.version.trim() !== '', 'MANIFEST_BAD_VERSION', `${file}:${id} version 必须是非空字符串`);
  if (asset.hostKey !== undefined) {
    assertConfig(asset.hostKey && typeof asset.hostKey === 'object' && !Array.isArray(asset.hostKey), 'MANIFEST_BAD_HOST_KEY', `${file}:${id} hostKey 必须是对象`);
    for (const [host, key] of Object.entries(asset.hostKey)) {
      assertConfig(host.trim() !== '' && typeof key === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(key), 'MANIFEST_BAD_HOST_KEY', `${file}:${id} hostKey.${host} 必须是合法服务器名`);
    }
  }
  validateHostOverrides(asset, id, file);
  if (asset.pi !== undefined) {
    assertConfig(asset.pi && typeof asset.pi === 'object' && !Array.isArray(asset.pi), 'MANIFEST_BAD_FIELD', `${file}:${id} pi 必须是对象`);
    if (asset.pi.exposure !== undefined) assertConfig(['direct', 'codemode', 'deferred', 'hidden'].includes(asset.pi.exposure), 'MANIFEST_BAD_FIELD', `${file}:${id} pi.exposure 必须是 direct/codemode/deferred/hidden`);
    if (asset.pi.toolExposure !== undefined) assertConfig(asset.pi.toolExposure && typeof asset.pi.toolExposure === 'object' && !Array.isArray(asset.pi.toolExposure), 'MANIFEST_BAD_FIELD', `${file}:${id} pi.toolExposure 必须是对象`);
  }
  if (asset.headers !== undefined) {
    assertConfig(asset.headers && typeof asset.headers === 'object' && !Array.isArray(asset.headers), 'MANIFEST_BAD_HEADERS', `${file}:${id} headers 必须是对象`);
    for (const [name, value] of Object.entries(asset.headers)) {
      assertConfig(name.trim() !== '' && typeof value === 'string' && value.trim() !== '', 'MANIFEST_BAD_HEADERS', `${file}:${id} headers.${name} 必须是非空字符串`);
    }
  }
  if (type === 'mcp') {
    const transport = asset.transport ?? 'stdio';
    const runtime = asset.runtime ?? 'node';
    assertConfig(['stdio', 'http'].includes(transport), 'MANIFEST_BAD_TRANSPORT', `${file}:${id} transport 只能是 stdio 或 http`);
    const sourceOptional = transport === 'http' || runtime === 'command';
    if (!sourceOptional || asset.source !== undefined) validateSource(asset.source, id, file);
    if (transport === 'http') {
      assertConfig(typeof asset.url === 'string' && asset.url.trim() !== '', 'MANIFEST_MCP_NO_URL', `${file}:${id} http MCP 缺少 url`);
    } else {
      assertConfig(['node', 'python', 'command'].includes(runtime), 'MANIFEST_BAD_RUNTIME', `${file}:${id} runtime 只能是 node/python/command`);
      if (runtime === 'command') {
        assertConfig(typeof asset.command === 'string' && asset.command.trim() !== '', 'MANIFEST_MCP_NO_COMMAND', `${file}:${id} runtime=command 的 MCP 缺少 command`);
      } else {
        assertConfig(typeof asset.entry === 'string' && asset.entry.trim() !== '', 'MANIFEST_MCP_NO_ENTRY', `${file}:${id} stdio MCP 缺少 entry`);
      }
    }
  } else {
    validateSource(asset.source, id, file);
  }
  if (type === 'skill') {
    if (asset.source.type === 'local') {
      assertConfig(typeof asset.source.subpath === 'string' && asset.source.subpath.trim() !== '', 'MANIFEST_SKILL_NO_SUBPATH', `${file}:${id} 本地 Skill 资产必须用 source.subpath 指向具体技能目录`);
    } else if (asset.source.subpath !== undefined) {
      assertConfig(typeof asset.source.subpath === 'string' && asset.source.subpath.trim() !== '', 'MANIFEST_SKILL_NO_SUBPATH', `${file}:${id} source.subpath 不能为空`);
    }
  }
  if (type === 'rule') {
    const scope = asset.ruleScope ?? 'global';
    assertConfig(['global', 'host', 'project'].includes(scope), 'MANIFEST_RULE_SCOPE', `${file}:${id} ruleScope 只能是 global/host/project`);
    if (scope === 'host') assertConfig(typeof asset.host === 'string' && asset.host.trim() !== '', 'MANIFEST_RULE_HOST', `${file}:${id} host rule 需要 host`);
    assertConfig(typeof (asset.rulePath ?? asset.source.subpath) === 'string', 'MANIFEST_RULE_PATH', `${file}:${id} host rule 需要 rulePath/source.subpath`);
  }
  if (type === 'agent') {
    assertConfig(typeof asset.host === 'string' && asset.host.trim() !== '', 'MANIFEST_AGENT_HOST', `${file}:${id} agent 资产需要 host`);
  }
  const secrets = scanSecrets(asset, `${file}:${id}`);
  if (secrets.length > 0) throw new ConfigError('MANIFEST_SECRET_INLINE', `${file}:${id} ${secrets[0].path}: ${secrets[0].message}`);
}

export function loadManifestFile(home, type, { optional = true } = {}) {
  const file = path.join(home, 'manifest', MANIFEST_FILES[type]);
  const parsed = readJsonStrict(file, { optional });
  if (parsed === null) return { schemaVersion: 1, assets: {} };
  assertConfig(parsed && typeof parsed === 'object' && !Array.isArray(parsed), 'MANIFEST_INVALID', `${file} 顶层必须是对象`);
  if (parsed.schemaVersion !== undefined) assertConfig(parsed.schemaVersion === 1, 'MANIFEST_VERSION_UNSUPPORTED', `${file} schemaVersion 只支持 1`);
  const raw = type === 'agent' ? (parsed.agents ?? parsed.assets ?? {}) : (parsed.assets ?? {});
  assertConfig(raw && typeof raw === 'object' && !Array.isArray(raw), 'MANIFEST_INVALID', `${file} 缺少 assets 对象`);
  const assets = {};
  for (const [id, asset] of Object.entries(raw)) {
    const normalized = { ...asset, id, type };
    validateAsset(type, id, normalized, MANIFEST_FILES[type]);
    assets[id] = normalized;
  }
  return { schemaVersion: parsed.schemaVersion ?? 1, file: MANIFEST_FILES[type], assets };
}

/** 载入全部 Manifest，返回按资产类型分组的表与扁平索引；重复 id 跨类型也拒绝，避免 CLI 歧义。 */
export function loadManifests(home) {
  const manifests = { mcp: null, skill: null, rule: null, agent: null };
  const byId = new Map();
  const errors = [];
  for (const type of Object.keys(MANIFEST_FILES)) {
    try {
      manifests[type] = loadManifestFile(home, type);
      for (const [id, asset] of Object.entries(manifests[type].assets)) {
        // 不同类型允许同名（例如 MCP agent-toolkit 与 Skill agent-toolkit）；CLI 用 type:id 消除歧义。
        const composite = `${type}:${id}`;
        if (byId.has(composite)) errors.push({ code: 'MANIFEST_DUPLICATE_ID', id: composite, message: `资产键重复：${composite}` });
        else byId.set(composite, asset);
        if (!byId.has(id)) byId.set(id, asset);
      }
    } catch (error) {
      errors.push({ code: error?.code ?? 'MANIFEST_INVALID', message: String(error?.message ?? error) });
      manifests[type] = { schemaVersion: 1, file: MANIFEST_FILES[type], assets: {} };
    }
  }
  return { home, manifests, byId, errors };
}

export function assetKey(asset) {
  return `${asset.type}:${asset.id}`;
}

export function findAsset(manifests, key) {
  const text = String(key ?? '').trim();
  const colon = text.indexOf(':');
  if (colon > 0) {
    const type = normalizeType(text.slice(0, colon));
    const id = text.slice(colon + 1);
    const asset = manifests.manifests?.[type]?.assets?.[id] ?? manifests[type]?.assets?.[id];
    if (asset) return asset;
    throw new ConfigError('ASSET_UNKNOWN', `资产不存在：${text}`);
  }
  const candidates = [];
  for (const type of Object.keys(MANIFEST_FILES)) {
    const holder = manifests.manifests?.[type]?.assets ?? manifests[type]?.assets ?? {};
    if (holder[text]) candidates.push(holder[text]);
  }
  if (candidates.length === 1) return candidates[0];
  if (candidates.length === 0) throw new ConfigError('ASSET_UNKNOWN', `资产不存在：${text}`);
  throw new ConfigError('ASSET_AMBIGUOUS', `资产 id 在多种类型下存在：${text}（请用 mcp:${text} 形式）`);
}
