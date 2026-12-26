// 安全文件写入与哈希工具：原子写、时间戳备份、目录/文件内容哈希，供安装与 Host 配置同步使用。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ConfigError } from '../errors.mjs';

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

export function readJson(file, fallback = undefined) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    if (fallback !== undefined && error?.code === 'ENOENT') return fallback;
    if (fallback !== undefined && error instanceof SyntaxError) return fallback;
    throw error;
  }
}

export function readJsonStrict(file, { optional = false } = {}) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch (error) {
    if (optional && error?.code === 'ENOENT') return null;
    throw new ConfigError('FILE_READ_FAILED', `读不到 ${file}：${error?.code ?? error?.message ?? error}`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new ConfigError('JSON_INVALID', `${file} 不是合法 JSON：${error.message}`);
  }
}

export function atomicWriteText(file, text) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* 忽略清理失败 */ }
    // Windows 目标被占用时退回直写；内容已完整写在临时文件，至少不丢失。
    fs.writeFileSync(file, text, 'utf8');
  }
}

export function atomicWriteJson(file, value) {
  atomicWriteText(file, `${JSON.stringify(value, null, 2)}\n`);
}

export function stampNow(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-');
}

/** 覆盖前备份到同目录 `<file>.bak-<时间戳>`；返回备份路径或空串（没有旧文件）。 */
export function backupFile(file, { backupDir = '' } = {}) {
  if (!fs.existsSync(file)) return '';
  const stamp = stampNow();
  const target = backupDir
    ? path.join(backupDir, `${path.basename(file)}.bak-${stamp}`)
    : `${file}.bak-${stamp}`;
  ensureDir(path.dirname(target));
  fs.copyFileSync(file, target);
  return target;
}

/** 写配置前先备份（如有变化）；返回 { changed, backup }。 */
export function writeConfigJson(file, next, { dryRun = false, backupDir = '' } = {}) {
  const text = `${JSON.stringify(next, null, 2)}\n`;
  let previous = null;
  try { previous = fs.readFileSync(file, 'utf8'); } catch { /* 新文件 */ }
  const changed = previous !== text;
  if (!changed || dryRun) return { changed, backup: '', written: false };
  const backup = backupFile(file, { backupDir });
  atomicWriteText(file, text);
  return { changed, backup, written: true };
}

export function hashBuffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

const SKIP_NAMES = new Set(['.git', 'node_modules', '.agent-toolkit', '.my-workshop', '.archive', '__pycache__', 'profiles', 'browser-profiles', '.wrangler']);
const SKIP_FILE_NAMES = new Set(['login_state.json']);
const SKIP_FILE_RE = /\.(?:log|pyc)$/i;

function globToRegExp(pattern) {
  const text = String(pattern ?? '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!text || text.startsWith('/') || /^[a-z]:/i.test(text) || text.split('/').includes('..')) return null;
  let regex = '';
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '*') {
      if (text[index + 1] === '*') {
        index += 1;
        if (text[index + 1] === '/') { index += 1; regex += '(?:.*/)?'; }
        else regex += '.*';
      } else regex += '[^/]*';
    } else if (char === '?') regex += '[^/]';
    else regex += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${regex}$`);
}

function normalizeIgnorePatterns(patterns) {
  if (!Array.isArray(patterns) || patterns.length === 0) return [];
  const compiled = [];
  for (const raw of patterns) {
    const normalized = String(raw ?? '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
    const regex = globToRegExp(normalized);
    if (regex) compiled.push({ normalized, regex });
  }
  return compiled;
}

function ignoredByPatterns(rel, compiled) {
  if (compiled.length === 0) return false;
  const normalized = rel.split(path.sep).join('/');
  const dirPrefixes = normalized.split('/').map((_, index, parts) => parts.slice(0, index + 1).join('/') + '/');
  return compiled.some(({ regex }) => regex.test(normalized) || dirPrefixes.some((prefix) => regex.test(prefix)));
}

function collectFiles(target, rel = '', compiled = []) {
  const full = rel ? path.join(target, rel) : target;
  const stat = fs.lstatSync(full);
  if (stat.isSymbolicLink()) return [{ rel, type: 'symlink', target: fs.readlinkSync(full) }];
  if (stat.isFile()) return [{ rel, type: 'file', full }];
  if (!stat.isDirectory()) return [];
  const out = [];
  for (const entry of fs.readdirSync(full, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const childRel = rel ? path.join(rel, entry.name) : entry.name;
    if (ignoredByPatterns(childRel.split(path.sep).join('/'), compiled)) continue;
    if (SKIP_NAMES.has(entry.name)) continue;
    if (entry.isFile() && (SKIP_FILE_NAMES.has(entry.name) || SKIP_FILE_RE.test(entry.name))) continue;
    out.push(...collectFiles(target, childRel, compiled));
  }
  return out;
}

/** 文件或目录内容哈希（SHA-256）：路径相对化 + 内容，忽略 .git/node_modules/运行数据目录。 */
export function hashPath(target, options = {}) {
  const full = path.resolve(target);
  let stat;
  try { stat = fs.lstatSync(full); } catch {
    throw new ConfigError('PATH_MISSING', `资产路径不存在：${target}`);
  }
  const compiled = normalizeIgnorePatterns(options.ignorePatterns);
  const hash = crypto.createHash('sha256');
  if (stat.isFile()) {
    hash.update('file\0');
    hash.update(fs.readFileSync(full));
    return hash.digest('hex');
  }
  for (const item of collectFiles(full, '', compiled)) {
    hash.update(item.type === 'symlink' ? `link\0${item.rel}\0${item.target}\0` : `file\0${item.rel}\0`);
    if (item.type === 'file') hash.update(fs.readFileSync(item.full));
  }
  return hash.digest('hex');
}

/** 每个文件的 SHA-256 映射（相对路径 → 哈希；符号链接记 symlink:目标）：供更新预览做文件级 diff。 */
export function listFileHashes(target, options = {}) {
  const full = path.resolve(target);
  const compiled = normalizeIgnorePatterns(options.ignorePatterns);
  const out = {};
  let stat;
  try { stat = fs.lstatSync(full); } catch { return out; }
  if (stat.isFile()) {
    out[''] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
    return out;
  }
  for (const item of collectFiles(full, '', compiled)) {
    if (item.type === 'symlink') out[item.rel.split(path.sep).join('/')] = `symlink:${item.target}`;
    else if (item.type === 'file') out[item.rel.split(path.sep).join('/')] = crypto.createHash('sha256').update(fs.readFileSync(item.full)).digest('hex');
  }
  return out;
}

/** 复制文件/目录到目标；拒绝符号链接逃逸（只复制内容，不保留链接）。 */
export function copyPath(source, dest) {
  const src = path.resolve(source);
  const dst = path.resolve(dest);
  const stat = fs.lstatSync(src);
  if (stat.isSymbolicLink()) throw new ConfigError('SYMLINK_SOURCE', `拒绝安装符号链接资产：${source}`);
  ensureDir(path.dirname(dst));
  if (stat.isFile()) {
    fs.copyFileSync(src, dst);
    return;
  }
  if (!stat.isDirectory()) throw new ConfigError('UNSUPPORTED_SOURCE', `不支持的资产类型：${source}`);
  ensureDir(dst);
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (SKIP_NAMES.has(entry.name)) continue;
    copyPath(path.join(src, entry.name), path.join(dst, entry.name));
  }
}

/** 原子替换目录：先把源复制到临时目录，再移走旧目录到备份，最后 rename。 */
export function atomicReplaceDir(source, dest, { backupDir = '' } = {}) {
  const tmp = `${dest}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.rmSync(tmp, { recursive: true, force: true });
  copyPath(source, tmp);
  ensureDir(path.dirname(dest));
  let backup = '';
  if (fs.existsSync(dest)) {
    backup = path.join(backupDir || path.dirname(dest), `${path.basename(dest)}.bak-${stampNow()}`);
    ensureDir(path.dirname(backup));
    fs.renameSync(dest, backup);
  }
  fs.renameSync(tmp, dest);
  return { backup };
}

export function relativeToHome(home, target) {
  const rel = path.relative(path.resolve(home), path.resolve(target));
  return rel.split(path.sep).join('/');
}

export function resolveFromHome(home, relOrAbs) {
  if (!relOrAbs) return '';
  return path.isAbsolute(relOrAbs) ? relOrAbs : path.resolve(home, relOrAbs);
}
