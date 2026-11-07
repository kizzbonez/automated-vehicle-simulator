// Model registry: versions, weights, SHA-256 hash, evaluation results, gate
// decision, approval, deployment status and full lineage. Persisted in SQLite.

import fs from 'node:fs';
import type { ControlWeights } from '../shared/control';
import type { ModelWeights } from '../shared/features';
import type { CanaryStats, EvalReport, GateResult, ModelInfo, ModelStatus, ShadowStats } from '../shared/types';
import { db, kvGet, kvSet, parseJson } from './db';
import { broadcast } from './hub';
import type { ActiveModel } from './sim/agent';

interface ModelRow {
  id: number;
  version: string;
  created_at: number;
  status: ModelStatus;
  stage: string | null;
  training_run_id: number | null;
  parent_version: string | null;
  train_size: number;
  sha256: string;
  weights: string;
  feature_stats: string | null;
  approved_by: string | null;
  approved_at: number | null;
  deployed_at: number | null;
  eval: string | null;
  gate: string | null;
  lineage: string | null;
  shadow: string | null;
  canary: string | null;
  notes: string | null;
}

export function toInfo(r: ModelRow): ModelInfo {
  return {
    id: r.id,
    version: r.version,
    created_at: r.created_at,
    status: r.status,
    stage: r.stage,
    training_run_id: r.training_run_id,
    parent_version: r.parent_version,
    train_size: r.train_size,
    sha256: r.sha256,
    approved_by: r.approved_by,
    approved_at: r.approved_at,
    deployed_at: r.deployed_at,
    eval: parseJson<EvalReport | null>(r.eval, null),
    gate: parseJson<GateResult | null>(r.gate, null),
    lineage: parseJson<Record<string, unknown> | null>(r.lineage, null),
    shadow: parseJson<ShadowStats | null>(r.shadow, null),
    canary: parseJson<CanaryStats | null>(r.canary, null),
    notes: r.notes,
  };
}

export function listModels(): ModelInfo[] {
  return (db.prepare('SELECT * FROM models ORDER BY id DESC').all() as ModelRow[]).map(toInfo);
}

export function getModelRow(idOrVersion: number | string): ModelRow | undefined {
  return (typeof idOrVersion === 'number'
    ? db.prepare('SELECT * FROM models WHERE id = ?').get(idOrVersion)
    : db.prepare('SELECT * FROM models WHERE version = ?').get(idOrVersion)) as ModelRow | undefined;
}

export function getModel(idOrVersion: number | string): ModelInfo | null {
  const r = getModelRow(idOrVersion);
  return r ? toInfo(r) : null;
}

/** The production model: the one currently deployed fleet-wide. */
export function getProduction(): ModelInfo | null {
  const r = db.prepare("SELECT * FROM models WHERE status = 'deployed' ORDER BY deployed_at DESC, id DESC LIMIT 1").get() as ModelRow | undefined;
  return r ? toInfo(r) : null;
}

const weightCache = new Map<string, ActiveModel>();

// The base AI driver network (trained by imitation + DAgger on first start). Models
// registered before the AI driver existed carry only a perception network; they drive
// with this base driver until their next training run adds their own.
export interface BaseControlInfo {
  version: string;
  trainedAt: number;
  samples: number;
  perception?: string;
  best?: number;
  /** Per training round: who drove while collecting, and the closed-loop test results. */
  rounds: { round: number; driver: string; samples: number; road: any; lot: any; pred: any; imit: any }[];
}
let baseCache: { weights: ControlWeights; info: BaseControlInfo } | null | undefined;

export function baseControl(): ControlWeights | null {
  if (baseCache === undefined) baseCache = kvGet<{ weights: ControlWeights; info: BaseControlInfo } | null>('control_base', null);
  return baseCache?.weights ?? null;
}

export function baseControlInfo(): BaseControlInfo | null {
  baseControl();
  return baseCache?.info ?? null;
}

/** Load seed/ai-driver.json (pre-trained base AI driver) unless a newer one is already stored. */
export function loadBaseDriver(file: string): 'loaded' | 'kept' | 'missing' {
  const cur = baseControlInfo();
  if (!fs.existsSync(file)) return cur ? 'kept' : 'missing';
  const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { weights: ControlWeights; info: BaseControlInfo };
  if (cur && (raw.info?.trainedAt ?? 0) <= (cur.trainedAt ?? 0)) return 'kept';
  setBaseControl(raw.weights, raw.info);
  return 'loaded';
}

export function setBaseControl(weights: ControlWeights, info: BaseControlInfo): void {
  baseCache = { weights, info };
  kvSet('control_base', baseCache);
  weightCache.clear();
}

export function activeModel(version: string): ActiveModel | null {
  const cached = weightCache.get(version);
  if (cached) return cached;
  const r = getModelRow(version);
  if (!r) return null;
  const weights = JSON.parse(r.weights) as ModelWeights & { control?: ControlWeights };
  const m: ActiveModel = { id: r.id, version: r.version, weights, control: weights.control ?? baseControl() };
  weightCache.set(version, m);
  return m;
}

export function weightsJson(version: string): string | null {
  const r = getModelRow(version);
  return r ? r.weights : null;
}

export function featureStatsOf(version: string): any {
  const r = getModelRow(version);
  return r ? parseJson(r.feature_stats, null) : null;
}

export function nextVersion(): string {
  const r = db.prepare('SELECT COUNT(*) AS n FROM models').get() as { n: number };
  return `v${r.n + 1}`;
}

export function insertModel(m: {
  version: string;
  status: ModelStatus;
  stage: string | null;
  training_run_id: number | null;
  parent_version: string | null;
  train_size: number;
  sha256: string;
  weights: string;
  feature_stats: unknown;
  lineage: unknown;
  notes?: string;
}): ModelInfo {
  const info = db
    .prepare(
      `INSERT INTO models (version, created_at, status, stage, training_run_id, parent_version, train_size, sha256, weights, feature_stats, lineage, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(m.version, Date.now(), m.status, m.stage, m.training_run_id, m.parent_version, m.train_size, m.sha256, m.weights, JSON.stringify(m.feature_stats), JSON.stringify(m.lineage), m.notes ?? null);
  const out = getModel(Number(info.lastInsertRowid))!;
  broadcast('models', listModels());
  return out;
}

export function updateModel(version: string, patch: Partial<{ status: ModelStatus; stage: string | null; approved_by: string; approved_at: number; deployed_at: number; eval: EvalReport; gate: GateResult; shadow: ShadowStats; canary: CanaryStats; notes: string; lineage: unknown }>): void {
  const sets: string[] = [];
  const vals: unknown[] = [];
  for (const [k, v] of Object.entries(patch)) {
    sets.push(`${k} = ?`);
    vals.push(v !== null && typeof v === 'object' ? JSON.stringify(v) : v);
  }
  if (!sets.length) return;
  db.prepare(`UPDATE models SET ${sets.join(', ')} WHERE version = ?`).run(...vals, version);
  broadcast('models', listModels());
}

export function versionNumber(v: string): number {
  const m = /(\d+)/.exec(v);
  return m ? Number(m[1]) : 0;
}
