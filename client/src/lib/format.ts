import { CLASS_PROPS } from '../../../shared/constants';

export const STATUS = {
  ok: '#0ca30c',
  warn: '#fab219',
  serious: '#ec835a',
  crit: '#d03b3b',
};

export const DECISION_COLOR: Record<string, string> = {
  PROCEED: STATUS.ok,
  DEGRADED: STATUS.warn,
  EMERGENCY: STATUS.crit,
};

/** Validated categorical palette, fixed order (never cycled). */
export const SERIES = ['#2a78d6', '#eb6834', '#1baf7a', '#eda100', '#e87ba4', '#008300', '#6250d6', '#e34948'];

export const CHART = {
  grid: '#e1e0d9',
  axis: '#c3c2b7',
  muted: '#898781',
  text: '#52514e',
};

export function timeAgo(ms: number, now = Date.now()): string {
  const s = Math.max(0, (now - ms) / 1000);
  if (s < 1) return 'just now';
  if (s < 60) return `${s.toFixed(0)}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return new Date(ms).toLocaleDateString();
}

export function clock(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function dateTime(ms: number | null | undefined): string {
  if (!ms) return '-';
  return new Date(ms).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function pct(v: number | null | undefined, digits = 1): string {
  if (v === null || v === undefined || Number.isNaN(v)) return '-';
  return `${(v * 100).toFixed(digits)}%`;
}

export function num(v: number | null | undefined, digits = 1): string {
  if (v === null || v === undefined || Number.isNaN(v)) return '-';
  return v.toFixed(digits);
}

export function compact(v: number): string {
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 10_000) return `${(v / 1000).toFixed(1)}K`;
  if (v >= 1000) return v.toLocaleString();
  return String(v);
}

export function classLabel(cls: string | null | undefined): string {
  if (!cls || cls === 'none') return 'none';
  return (CLASS_PROPS as any)[cls]?.label ?? cls;
}

export function shortHash(h: string | null | undefined): string {
  return h ? `${h.slice(0, 10)}...${h.slice(-4)}` : '-';
}

export const DIMENSION_LABEL: Record<string, string> = {
  completeness: 'Completeness',
  validity: 'Validity',
  consistency: 'Consistency',
  uniqueness: 'Uniqueness',
  integrity: 'Integrity',
  timeliness: 'Timeliness',
  accuracy: 'Accuracy',
};

export const STAGE_LABEL: Record<string, string> = {
  collecting: 'Collecting',
  triggered: 'Triggered',
  training: 'Training',
  evaluating: 'Evaluating',
  shadow: 'Shadow',
  canary: 'Canary',
  awaiting_approval: 'Awaiting approval',
  deploying: 'Deploying',
  deployed: 'Deployed',
  rejected: 'Rejected',
  rolled_back: 'Rolled back',
};
