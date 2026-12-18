// 资产变更快照：install/update 改写锁定前，把旧锁定条目（和已安装目录）存到 state/backups/catalog/<type>/<id>/<stamp>/。
// 供 rollback 恢复；只保留最近 MAX_SNAPSHOTS 份，旧快照自动清掉（不影响 lockfile 自己的 .bak 备份）。
import fs from 'node:fs';
import path from 'node:path';
import { copyPath, ensureDir, stampNow } from '../util/fs.mjs';
import { assetKey } from '../manifests/load.mjs';

export const MAX_SNAPSHOTS = 20;

export function snapshotRoot(home, asset) {
  return path.join(home, 'state', 'backups', 'catalog', asset.type, asset.id);
}

export function listSnapshots(home, asset) {
  const root = snapshotRoot(home, asset);
  let names = [];
  try {
    names = fs.readdirSync(root, { withFileTypes: true }).filter((item) => item.isDirectory()).map((item) => item.name);
  } catch {
    return [];
  }
  return names.sort().map((name) => path.join(root, name));
}

/** 保存一份快照：entry.json 记旧锁定条目；有已安装目录时一并复制 dir/。返回快照目录或空串。 */
export function snapshotAsset(home, asset, previousEntry, { installedDir = '' } = {}) {
  if (!previousEntry) return '';
  const dir = path.join(snapshotRoot(home, asset), stampNow());
  ensureDir(dir);
  const record = { key: assetKey(asset), at: new Date().toISOString(), entry: previousEntry };
  fs.writeFileSync(path.join(dir, 'entry.json'), `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  if (installedDir && fs.existsSync(installedDir)) {
    try { copyPath(installedDir, path.join(dir, 'dir')); } catch { /* 目录复制失败时仍保留锁定条目快照 */ }
  }
  const all = listSnapshots(home, asset);
  for (const old of all.slice(0, Math.max(0, all.length - MAX_SNAPSHOTS))) {
    try { fs.rmSync(old, { recursive: true, force: true }); } catch { /* 清理旧快照失败不影响本次 */ }
  }
  return dir;
}

export function readSnapshot(snapshotDir) {
  try {
    const record = JSON.parse(fs.readFileSync(path.join(snapshotDir, 'entry.json'), 'utf8'));
    if (!record || typeof record !== 'object' || !record.entry) return null;
    return { dir: snapshotDir, at: record.at ?? '', key: record.key ?? '', entry: record.entry, hasDir: fs.existsSync(path.join(snapshotDir, 'dir')) };
  } catch {
    return null;
  }
}

export function latestSnapshot(home, asset) {
  const list = listSnapshots(home, asset);
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const snap = readSnapshot(list[index]);
    if (snap) return snap;
  }
  return null;
}
