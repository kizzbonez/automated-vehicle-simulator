import { DEFAULT_SETTINGS, mergeSettings, type Settings } from '../shared/settings';
import { kvGet, kvSet } from './db';
import { broadcast } from './hub';

let current: Settings = mergeSettings(kvGet('settings', DEFAULT_SETTINGS));

export function getSettings(): Settings {
  return current;
}

/** Apply a partial patch; nested groups (alertRules, selfTraining, ...) merge key by key. */
export function updateSettings(patch: unknown): Settings {
  const next = structuredClone(current) as any;
  const p = (patch ?? {}) as any;
  for (const k of Object.keys(p)) {
    const isGroup = next[k] && typeof next[k] === 'object' && !Array.isArray(next[k]);
    next[k] = isGroup && p[k] && typeof p[k] === 'object' ? { ...next[k], ...p[k] } : p[k];
  }
  current = mergeSettings(next);
  kvSet('settings', current);
  broadcast('settings', current);
  return current;
}

export function replaceSettings(s: unknown): Settings {
  current = mergeSettings(s);
  kvSet('settings', current);
  broadcast('settings', current);
  return current;
}
