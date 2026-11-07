// Live monitoring aggregates for the dashboard: time series in 10-second
// buckets (last 30 minutes), confidence distribution, decision mix, Path B
// interventions, operator takeovers, near misses, collisions, quality pass
// rate per dimension, live per-class recall and feature drift.

import { QUALITY_DIMENSIONS, type Decision } from '../shared/constants';
import type { ClassRecall } from '../shared/types';
import { kvGet, kvSet } from './db';

const BUCKET_MS = 10_000;
const MAX_BUCKETS = 180;

export interface Bucket {
  t: number;
  events: number;
  pass: number;
  corrected: number;
  failed: number;
  dims: Record<string, number>;
  decisions: Record<Decision, number>;
  confSum: number;
  confN: number;
  pathB: number;
  takeovers: number;
  nearMisses: number;
  collisions: number;
  camDegraded: number;
  hardCases: number;
}

const buckets: Bucket[] = [];
const recentConf: number[] = [];
const recentFeat: { t: number; speed: number; dist: number; camOk: number }[] = [];
const encounters: { t: number; cls: string; hit: boolean; occluded: boolean; night: boolean }[] = [];
const eventTimes: number[] = [];
const totals = { events: 0, pass: 0, pathB: 0, takeovers: 0, nearMisses: 0, collisions: 0, contacts: 0, emergencies: 0, horns: 0 };
let today = kvGet<{ date: string; pathB: number; collisions: number; nearMisses: number }>('daily_counts', { date: '', pathB: 0, collisions: 0, nearMisses: 0 });

function dayKey(): string {
  const d = new Date();
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

function bucket(now = Date.now()): Bucket {
  const t = Math.floor(now / BUCKET_MS) * BUCKET_MS;
  let b = buckets[buckets.length - 1];
  if (!b || b.t !== t) {
    b = {
      t,
      events: 0,
      pass: 0,
      corrected: 0,
      failed: 0,
      dims: Object.fromEntries(QUALITY_DIMENSIONS.map((d) => [d, 0])),
      decisions: { PROCEED: 0, DEGRADED: 0, EMERGENCY: 0 },
      confSum: 0,
      confN: 0,
      pathB: 0,
      takeovers: 0,
      nearMisses: 0,
      collisions: 0,
      camDegraded: 0,
      hardCases: 0,
    };
    buckets.push(b);
    if (buckets.length > MAX_BUCKETS) buckets.shift();
  }
  return b;
}

function bumpDaily(k: 'pathB' | 'collisions' | 'nearMisses') {
  const key = dayKey();
  if (today.date !== key) today = { date: key, pathB: 0, collisions: 0, nearMisses: 0 };
  today[k]++;
}

let dailyDirty = false;
setInterval(() => {
  if (dailyDirty) {
    kvSet('daily_counts', today);
    dailyDirty = false;
  }
}, 5000).unref();

export function onEvent(ev: { quality_status: string; decision?: string | null; ai_confidence?: number | null; camera_status?: string | null; features?: number[] | null }, failedDims: string[]): void {
  const now = Date.now();
  const b = bucket(now);
  b.events++;
  totals.events++;
  eventTimes.push(now);
  if (eventTimes.length > 4000) eventTimes.splice(0, eventTimes.length - 4000);
  if (ev.quality_status === 'pass' || ev.quality_status === 'corrected') {
    b.pass++;
    totals.pass++;
    if (ev.quality_status === 'corrected') b.corrected++;
  } else b.failed++;
  for (const d of new Set(failedDims)) b.dims[d] = (b.dims[d] ?? 0) + 1;
  if (ev.decision && ev.decision in b.decisions) b.decisions[ev.decision as Decision]++;
  if (typeof ev.ai_confidence === 'number') {
    b.confSum += ev.ai_confidence;
    b.confN++;
    recentConf.push(ev.ai_confidence);
    if (recentConf.length > 3000) recentConf.shift();
  }
  if (ev.camera_status === 'Degraded') b.camDegraded++;
  if (ev.features && (ev.quality_status === 'pass' || ev.quality_status === 'corrected')) {
    recentFeat.push({ t: now, speed: ev.features[0], dist: ev.features[1], camOk: ev.features[6] });
    if (recentFeat.length > 4000) recentFeat.shift();
  }
}

export function onPathB(): void {
  bucket().pathB++;
  totals.pathB++;
  bumpDaily('pathB');
  dailyDirty = true;
}
export function onTakeover(): void {
  bucket().takeovers++;
  totals.takeovers++;
}
export function onNearMiss(): void {
  bucket().nearMisses++;
  totals.nearMisses++;
  bumpDaily('nearMisses');
  dailyDirty = true;
}
export function onCollision(): void {
  bucket().collisions++;
  totals.collisions++;
  bumpDaily('collisions');
  dailyDirty = true;
}
export function onHorn(): void {
  totals.horns++;
}
export function onContact(): void {
  totals.contacts++;
}
export function onHardCases(n: number): void {
  bucket().hardCases += n;
}
export function onEncounter(e: { cls: string; responded: boolean; occluded: boolean; night: boolean }): void {
  encounters.push({ t: Date.now(), cls: e.cls, hit: e.responded, occluded: e.occluded, night: e.night });
  if (encounters.length > 1500) encounters.shift();
}

export function eventsPerSecond(windowMs = 5000): number {
  const now = Date.now();
  let n = 0;
  for (let i = eventTimes.length - 1; i >= 0 && now - eventTimes[i] < windowMs; i--) n++;
  return n / (windowMs / 1000);
}

/** Share of live events passing the gate in the last `windowMs`. */
export function passRate(windowMs = 60_000): { rate: number; n: number } {
  const since = Date.now() - windowMs;
  let pass = 0;
  let n = 0;
  for (const b of buckets) {
    if (b.t + BUCKET_MS < since) continue;
    pass += b.pass;
    n += b.events;
  }
  return { rate: n ? (pass / n) * 100 : 100, n };
}

export function cameraDegradedPct(windowMs = 60_000): { pct: number; n: number } {
  const since = Date.now() - windowMs;
  let deg = 0;
  let n = 0;
  for (const b of buckets) {
    if (b.t + BUCKET_MS < since) continue;
    deg += b.camDegraded;
    n += b.events;
  }
  return { pct: n ? (deg / n) * 100 : 0, n };
}

export function avgConfidence(windowMs = 60_000): number | null {
  const since = Date.now() - windowMs;
  let s = 0;
  let n = 0;
  for (const b of buckets) {
    if (b.t + BUCKET_MS < since) continue;
    s += b.confSum;
    n += b.confN;
  }
  return n ? s / n : null;
}

export function liveRecall(windowMs = 30 * 60_000): Record<string, ClassRecall> {
  const since = Date.now() - windowMs;
  const m: Record<string, { hit: number; n: number }> = {};
  for (const e of encounters) {
    if (e.t < since) continue;
    const c = (m[e.cls] ??= { hit: 0, n: 0 });
    c.n++;
    if (e.hit) c.hit++;
  }
  return Object.fromEntries(Object.entries(m).map(([k, v]) => [k, { recall: v.n ? v.hit / v.n : 0, n: v.n }]));
}

/** Path B interventions per vehicle-hour over a window ending `endAgoMs` ago. */
export function pathBRate(windowMs: number, endAgoMs = 0): number {
  const end = Date.now() - endAgoMs;
  const start = end - windowMs;
  let n = 0;
  for (const b of buckets) if (b.t >= start && b.t < end) n += b.pathB;
  return n;
}

// ---- Drift: Population Stability Index against the training distribution ---------
/** PSI with light smoothing so that empty bins in a short window do not explode the score. */
function psi(expected: number[], actual: number[]): number {
  const eps = 0.01;
  let s = 0;
  for (let i = 0; i < expected.length; i++) {
    const e = expected[i] + eps;
    const a = actual[i] + eps;
    s += (a - e) * Math.log(a / e);
  }
  return s;
}

export interface DriftReport {
  score: number;
  threshold: number;
  n: number;
  features: { name: string; psi: number; training: number[]; current: number[] }[];
  camDegraded: { training: number; current: number; psi: number };
  reference: string;
}

export function computeDrift(ref: { speed: number[]; dist: number[]; camDegraded: number } | null, threshold: number, reference: string, windowMs = 5 * 60_000): DriftReport {
  const since = Date.now() - windowMs;
  const rows = recentFeat.filter((r) => r.t >= since);
  const speed = new Array(10).fill(0);
  const dist = new Array(10).fill(0);
  let cam = 0;
  for (const r of rows) {
    speed[Math.min(9, Math.floor(r.speed * 10))]++;
    dist[Math.min(9, Math.floor(r.dist * 10))]++;
    if (r.camOk === 0) cam++;
  }
  const n = Math.max(1, rows.length);
  const cur = { speed: speed.map((c) => c / n), dist: dist.map((c) => c / n), camDegraded: cam / n };
  if (!ref || rows.length < 30) {
    return { score: 0, threshold, n: rows.length, features: [], camDegraded: { training: ref?.camDegraded ?? 0, current: cur.camDegraded, psi: 0 }, reference };
  }
  const pSpeed = psi(ref.speed, cur.speed);
  const pDist = psi(ref.dist, cur.dist);
  // Only MORE camera degradation than in the training data counts as drift.
  const pCam = cur.camDegraded > ref.camDegraded ? psi([1 - ref.camDegraded, ref.camDegraded], [1 - cur.camDegraded, cur.camDegraded]) : 0;
  return {
    score: Math.max(pSpeed, pDist, pCam),
    threshold,
    n: rows.length,
    features: [
      { name: 'Speed (km/h)', psi: pSpeed, training: ref.speed, current: cur.speed },
      { name: 'Radar distance (m)', psi: pDist, training: ref.dist, current: cur.dist },
    ],
    camDegraded: { training: ref.camDegraded, current: cur.camDegraded, psi: pCam },
    reference,
  };
}

export function series() {
  return buckets.map((b) => ({
    t: b.t,
    events: b.events,
    passRate: b.events ? Math.round((b.pass / b.events) * 1000) / 10 : null,
    failed: b.failed,
    dims: b.dims,
    PROCEED: b.decisions.PROCEED,
    DEGRADED: b.decisions.DEGRADED,
    EMERGENCY: b.decisions.EMERGENCY,
    avgConf: b.confN ? Math.round((b.confSum / b.confN) * 1000) / 1000 : null,
    pathB: b.pathB,
    takeovers: b.takeovers,
    nearMisses: b.nearMisses,
    collisions: b.collisions,
    hardCases: b.hardCases,
    camDegradedPct: b.events ? Math.round((b.camDegraded / b.events) * 1000) / 10 : 0,
  }));
}

export function confidenceHistogram(): { bin: string; count: number }[] {
  const bins = new Array(10).fill(0);
  for (const c of recentConf) bins[Math.min(9, Math.floor(c * 10))]++;
  return bins.map((count, i) => ({ bin: `${(i / 10).toFixed(1)}-${((i + 1) / 10).toFixed(1)}`, count }));
}

export function dimensionTotals(windowMs = 30 * 60_000): Record<string, number> {
  const since = Date.now() - windowMs;
  const out: Record<string, number> = Object.fromEntries(QUALITY_DIMENSIONS.map((d) => [d, 0]));
  for (const b of buckets) {
    if (b.t + BUCKET_MS < since) continue;
    for (const [k, v] of Object.entries(b.dims)) out[k] = (out[k] ?? 0) + v;
  }
  return out;
}

export function getTotals() {
  const key = dayKey();
  if (today.date !== key) today = { date: key, pathB: 0, collisions: 0, nearMisses: 0 };
  return { ...totals, today };
}
