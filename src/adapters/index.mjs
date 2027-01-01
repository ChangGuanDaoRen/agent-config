import { ConfigError } from '../errors.mjs';
import { readPi, syncPi } from './pi.mjs';
import { readToolkit, syncToolkit } from './toolkit.mjs';

const ADAPTERS = {
  pi: { read: readPi, sync: syncPi },
  toolkit: { read: readToolkit, sync: syncToolkit },
};

export function getAdapter(host) {
  const adapter = ADAPTERS[host];
  if (!adapter) throw new ConfigError('HOST_ADAPTER_UNKNOWN', `没有 Host Adapter：${host}（支持：${Object.keys(ADAPTERS).join(' / ')}）`);
  return adapter;
}

export function readHostState(home, ctx, profile) {
  return getAdapter(profile.host).read(home, ctx, profile);
}

export function syncHost(home, ctx, profile, options = {}) {
  return getAdapter(profile.host).sync(home, ctx, profile, options);
}

export const ADAPTER_NAMES = Object.keys(ADAPTERS);
