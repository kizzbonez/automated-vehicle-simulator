// OTA deployment service.
//
// Staged rollout: 20% -> 60% -> 100% of the fleet. After each stage the
// rollout "soaks" for N seconds and only continues if the updated vehicles
// show no new safety alerts (collision, or a Path B regression compared with
// the vehicles that are not updated yet). Each vehicle verifies the package
// (SHA-256 of the received payload, Ed25519 signature, version) before
// installing; tampered or older packages are rejected and raise an alert.

import { FLEET_IDS } from '../../shared/constants';
import type { Deployment, DeploymentVehicle, DeployVehicleStatus, PackageInfo } from '../../shared/types';
import { raiseAlert } from '../alerts';
import { audit, SYSTEM, type Actor } from '../audit';
import { db, parseJson } from '../db';
import { broadcast } from '../hub';
import { getModelRow, getProduction, updateModel, versionNumber } from '../registry';
import { getSettings } from '../settings';
import { fleet } from '../sim/fleet';
import { getMap, mapVersionIndex } from '../sim/mapService';
import { sha256, signManifest, verifyManifest, type Manifest } from './crypto';

interface PackageRow {
  id: number;
  type: 'model' | 'map' | 'parking';
  version: string;
  created_at: number;
  payload: string;
  sha256: string;
  signature: string;
  manifest: string;
  status: string;
  source: string;
  description: string;
}

interface VehState {
  stage: number;
  status: DeployVehicleStatus;
  progress: number;
  message: string;
  updatedAt: number;
  downloadMs: number;
  startedAt: number;
  installAt: number;
  stallAlerted: boolean;
}

interface LiveDeployment {
  id: number;
  pkg: PackageRow;
  manifest: Manifest;
  stages: string[][];
  stageIdx: number;
  status: Deployment['status'];
  soakUntil: number | null;
  stageStartedAt: number;
  vehicles: Map<string, VehState>;
  simulation: string | null;
  delayedVehicle: string | null;
  isRollback: boolean;
  startedBy: string;
  startedAt: number;
  finishedAt: number | null;
  notes: string;
  soakSeconds: number;
  autoRollback: boolean;
  counters: Map<string, { pathB: number; collisions: number; parkingCollisions: number }>;
  rollbackOf: string | null;
  dirty: boolean;
}

export interface DeployHooks {
  onComplete?: (d: { type: string; version: string; isRollback: boolean; status: string; rollbackOf: string | null }) => void;
  onRolledBack?: (version: string, reason: string) => void;
}
export const deployHooks: DeployHooks = {};

const active = new Map<number, LiveDeployment>();
const STAGE_LABELS = ['Stage 1: 20% of fleet', 'Stage 2: 60% of fleet', 'Stage 3: 100% of fleet'];

// ---- Packages ---------------------------------------------------------------------
function insertPackage(type: 'model' | 'map' | 'parking', version: string, payload: string, description: string, source: string, rollback = false): PackageRow {
  const manifest: Manifest = { type, version, sha256: sha256(payload), size: payload.length, created_at: Date.now(), rollback, description };
  const signature = signManifest(manifest);
  const info = db
    .prepare('INSERT INTO packages (type, version, created_at, payload, sha256, signature, manifest, status, source, description) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(type, version, manifest.created_at, payload, manifest.sha256, signature, JSON.stringify(manifest), 'signed', source, description);
  const row = db.prepare('SELECT * FROM packages WHERE id = ?').get(Number(info.lastInsertRowid)) as PackageRow;
  broadcast('packages', listPackages());
  return row;
}

export function createModelPackage(version: string, rollback = false): PackageRow {
  const m = getModelRow(version);
  if (!m) throw new Error(`Model ${version} not found`);
  return insertPackage('model', version, m.weights, rollback ? `Authorised rollback to model ${version}` : `AI model ${version} (perception + AI driver network)`, 'model-registry', rollback);
}

export function createMapPackage(version: string, description: string): PackageRow {
  const m = getMap(version);
  if (!m) throw new Error(`Map ${version} not found`);
  return insertPackage('map', version, JSON.stringify(m), description, 'cloud-map-service');
}

export function listPackages(): PackageInfo[] {
  return (db.prepare('SELECT id, type, version, created_at, sha256, signature, status, source, description FROM packages ORDER BY id DESC LIMIT 100').all() as PackageInfo[]).map((p) => ({ ...p, signature: p.signature.slice(0, 24) + '...' }));
}

function latestPackageFor(type: 'model' | 'map' | 'parking', version: string): PackageRow | undefined {
  return db.prepare("SELECT * FROM packages WHERE type = ? AND version = ? AND manifest NOT LIKE '%\"rollback\":true%' ORDER BY id DESC LIMIT 1").get(type, version) as PackageRow | undefined;
}

// ---- Deployments ----------------------------------------------------------------------
function stageOrder(): string[] {
  const canary = getSettings().selfTraining.canaryVehicle;
  return [canary, ...FLEET_IDS.filter((v) => v !== canary)].filter((v) => FLEET_IDS.includes(v));
}

function defaultStages(): string[][] {
  const order = stageOrder();
  const n = order.length;
  const s1 = Math.max(1, Math.round(n * 0.2));
  const s2 = Math.max(s1 + 1, Math.round(n * 0.6));
  return [order.slice(0, s1), order.slice(s1, s2), order.slice(s2)].filter((s) => s.length);
}

export interface StartOptions {
  simulation?: 'tampered' | 'downgrade' | 'delayed' | null;
  delayedVehicle?: string;
  singleStage?: boolean;
  soakSeconds?: number;
  isRollback?: boolean;
  rollbackOf?: string | null;
  notes?: string;
}

export function startDeployment(pkgId: number, actor: Actor, opts: StartOptions = {}): Deployment {
  const pkg = db.prepare('SELECT * FROM packages WHERE id = ?').get(pkgId) as PackageRow | undefined;
  if (!pkg) throw new Error('Package not found');
  if (pkg.type === 'model' && !opts.simulation && !opts.isRollback) {
    const m = getModelRow(pkg.version);
    if (!m) throw new Error('Model not found');
    if (m.status === 'rejected' || (m.status === 'candidate' && !m.approved_by)) throw new Error(`Model ${pkg.version} is "${m.status}". Only models that passed the evaluation gate and were approved by a named Safety Reviewer can be deployed.`);
    const gate = parseJson<{ pass: boolean } | null>(m.gate, null);
    if (gate && !gate.pass) throw new Error(`Model ${pkg.version} failed the evaluation gate and cannot be deployed.`);
  }
  if (pkg.type === 'parking') throw new Error('Parking is part of the AI driver model now: deploy a model version instead.');
  if (pkg.type === 'model' && [...active.values()].some((d) => d.pkg.type === 'model' && (d.status === 'in_progress' || d.status === 'soaking') && !d.simulation)) {
    if (!opts.simulation && !opts.isRollback) throw new Error('Another model rollout is in progress. Wait for it to finish or roll back.');
  }
  const stages = opts.singleStage ? [stageOrder()] : defaultStages();
  const now = Date.now();
  const info = db
    .prepare('INSERT INTO deployments (package_id, package_type, package_version, package_hash, status, stage, started_by, started_at, is_rollback, simulation, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(pkg.id, pkg.type, pkg.version, pkg.sha256, 'in_progress', 0, actor.name, now, opts.isRollback ? 1 : 0, opts.simulation ?? null, opts.notes ?? null);
  const id = Number(info.lastInsertRowid);
  const vehicles = new Map<string, VehState>();
  stages.forEach((vids, si) => {
    for (const vid of vids) {
      vehicles.set(vid, { stage: si, status: 'pending', progress: 0, message: si === 0 ? 'Queued' : `Waiting for stage ${si + 1}`, updatedAt: now, downloadMs: 0, startedAt: 0, installAt: 0, stallAlerted: false });
      db.prepare('INSERT INTO deployment_status (deployment_id, vehicle_id, stage, status, progress, message, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, vid, si, 'pending', 0, 'Queued', now);
    }
  });
  const live: LiveDeployment = {
    id,
    pkg,
    manifest: JSON.parse(pkg.manifest),
    stages,
    stageIdx: 0,
    status: 'in_progress',
    soakUntil: null,
    stageStartedAt: now,
    vehicles,
    simulation: opts.simulation ?? null,
    delayedVehicle: opts.delayedVehicle ?? null,
    isRollback: !!opts.isRollback,
    startedBy: actor.name,
    startedAt: now,
    finishedAt: null,
    notes: opts.notes ?? '',
    soakSeconds: opts.soakSeconds ?? getSettings().otaSoakSeconds,
    autoRollback: getSettings().otaAutoRollback,
    counters: new Map(),
    rollbackOf: opts.rollbackOf ?? null,
    dirty: true,
  };
  active.set(id, live);
  audit(actor, opts.isRollback ? 'ota.rollback_start' : opts.simulation ? `ota.simulate_${opts.simulation}` : 'ota.deploy_start', `${pkg.type}:${pkg.version}`, { deployment: id, stages: stages.map((s) => s.join(',')), sha256: pkg.sha256.slice(0, 16) });
  publish(live);
  return toDeployment(live);
}

function isNewer(type: 'model' | 'map' | 'parking', candidate: string, installed: string): boolean {
  if (type === 'map') return mapVersionIndex(candidate) > mapVersionIndex(installed);
  return installed === 'none' || versionNumber(candidate) > versionNumber(installed);
}

function setV(live: LiveDeployment, vid: string, patch: Partial<VehState>): void {
  const v = live.vehicles.get(vid)!;
  Object.assign(v, patch, { updatedAt: Date.now() });
  live.dirty = true;
  db.prepare('UPDATE deployment_status SET status = ?, progress = ?, message = ?, updated_at = ? WHERE deployment_id = ? AND vehicle_id = ?').run(v.status, v.progress, v.message, v.updatedAt, live.id, vid);
}

function stepVehicle(live: LiveDeployment, vid: string, now: number): void {
  const v = live.vehicles.get(vid)!;
  const type = live.pkg.type;
  const faults = fleet.effectiveFaults(vid);
  if (v.status === 'pending') {
    if (faults.offline) {
      if (v.message !== 'Waiting: vehicle offline') setV(live, vid, { message: 'Waiting: vehicle offline' });
      return;
    }
    const ms = type === 'model' ? 2200 + Math.random() * 2200 : 1200 + Math.random() * 1200;
    setV(live, vid, { status: 'downloading', progress: 0, downloadMs: ms, startedAt: now, message: 'Downloading package' });
    return;
  }
  if (v.status === 'downloading') {
    const delayed = type === 'map' && ((live.simulation === 'delayed' && live.delayedVehicle === vid) || faults.delayedMapUpdate);
    let p = Math.min(1, (now - v.startedAt) / v.downloadMs);
    if (delayed) {
      p = Math.min(p, 0.35);
      const stalledFor = now - v.startedAt;
      if (stalledFor > 10_000 && !v.stallAlerted) {
        v.stallAlerted = true;
        raiseAlert({ rule: 'mapDelayed', severity: 'warning', vehicle: vid, title: `Map update delayed - ${vid}`, message: `${vid} has not received HD map ${live.pkg.version} (download stalled at 35%). It is driving on ${fleet.installedMap(vid)}.`, dedupKey: `mapDelayed:${vid}:${live.id}` });
      }
      if (stalledFor > 90_000) {
        setV(live, vid, { status: 'failed', progress: p, message: 'Failed: map download timed out (delayed update)' });
        raiseAlert({ rule: 'otaFailure', severity: 'warning', vehicle: vid, title: `OTA install failure - ${vid}`, message: `Map ${live.pkg.version} download timed out on ${vid}.`, dedupKey: `otaFailure:${vid}:${live.id}` });
        return;
      }
      if (Math.abs(p - v.progress) > 0.01 || v.message !== 'Download stalled (delayed map update)') setV(live, vid, { progress: p, message: 'Download stalled (delayed map update)' });
      return;
    }
    if (p < 1) {
      if (p - v.progress > 0.08) setV(live, vid, { progress: p });
      return;
    }
    // ---- On-vehicle verification ------------------------------------------------
    let payload = live.pkg.payload;
    const tampered = live.simulation === 'tampered' || faults.tamperedUpdate;
    if (tampered) payload = payload.replace(/(\d)(\d)(,)/, (_m, a, b, c) => `${b}${a}${c}`) + ' ';
    const hashOk = sha256(payload) === live.manifest.sha256;
    const sigOk = verifyManifest(live.manifest, live.pkg.signature);
    const installed = type === 'model' ? fleet.installedModel(vid) : fleet.installedMap(vid);
    if (!hashOk) {
      setV(live, vid, { status: 'rejected', progress: 1, message: `Rejected: SHA-256 mismatch (got ${sha256(payload).slice(0, 10)}..., expected ${live.manifest.sha256.slice(0, 10)}...) - package tampered` });
      raiseAlert({ rule: 'tamperedPackage', severity: 'critical', vehicle: null, title: 'Tampered OTA package rejected', message: `Package ${type} ${live.pkg.version} failed hash verification on ${vid}${live.simulation === 'tampered' ? ' (simulated tampering)' : ''}. Not installed.`, dedupKey: `tampered:${live.id}`, throttleMs: 600_000 });
      return;
    }
    if (!sigOk) {
      setV(live, vid, { status: 'rejected', progress: 1, message: 'Rejected: invalid signature' });
      raiseAlert({ rule: 'tamperedPackage', severity: 'critical', title: 'Package with invalid signature', message: `Package ${live.pkg.version} has an invalid signature (${vid}).`, dedupKey: `sig:${live.id}`, throttleMs: 600_000 });
      return;
    }
    if (installed === live.pkg.version && !live.isRollback) {
      setV(live, vid, { status: 'installed', progress: 1, message: `Already running ${installed}` });
      return;
    }
    if (!live.manifest.rollback && installed !== live.pkg.version && !isNewer(type, live.pkg.version, installed)) {
      setV(live, vid, { status: 'rejected', progress: 1, message: `Rejected: version ${live.pkg.version} is older than installed ${installed} (downgrade blocked)` });
      raiseAlert({ rule: 'tamperedPackage', severity: 'critical', vehicle: null, title: 'Downgrade attempt blocked', message: `Package ${type} ${live.pkg.version} is older than the installed version and is not a signed rollback - rejected by ${vid}.`, dedupKey: `downgrade:${live.id}`, throttleMs: 600_000 });
      return;
    }
    setV(live, vid, { status: 'verified', progress: 1, installAt: now + 700, message: 'Signature + SHA-256 verified' });
    return;
  }
  if (v.status === 'verified' && now >= v.installAt) {
    if (type === 'model') fleet.installModel(vid, live.pkg.version);
    else if (type === 'map') fleet.installMap(vid, live.pkg.version);
    setV(live, vid, { status: 'installed', message: `Installed ${live.pkg.version}` });
  }
}

function snapshotCounters(live: LiveDeployment): void {
  live.counters.clear();
  for (const vid of FLEET_IDS) live.counters.set(vid, fleet.counters(vid));
}

function soakCheck(live: LiveDeployment): string | null {
  const updated = live.stages.slice(0, live.stageIdx + 1).flat();
  const others = FLEET_IDS.filter((v) => !updated.includes(v));
  const delta = (vid: string) => {
    const now = fleet.counters(vid);
    const was = live.counters.get(vid) ?? now;
    return { pathB: now.pathB - was.pathB, collisions: now.collisions - was.collisions, parking: now.parkingCollisions - was.parkingCollisions };
  };
  for (const vid of updated) if (delta(vid).collisions > 0) return `Collision on updated vehicle ${vid}`;
  if (live.pkg.type === 'parking') for (const vid of updated) if (delta(vid).parking > 0) return `Parking collision on updated vehicle ${vid}`;
  if (live.pkg.type !== 'model' || !others.length) return null;
  const mins = Math.max(0.25, (Date.now() - live.stageStartedAt) / 60_000);
  const upRate = updated.reduce((s, v) => s + delta(v).pathB, 0) / updated.length / mins;
  const otherRate = others.reduce((s, v) => s + delta(v).pathB, 0) / others.length / mins;
  const upTotal = updated.reduce((s, v) => s + delta(v).pathB, 0);
  if (upTotal >= 3 && upRate > otherRate + 2) return `Path B interventions on updated vehicles ${upRate.toFixed(1)}/min vs ${otherRate.toFixed(1)}/min on others`;
  return null;
}

function finish(live: LiveDeployment, status: Deployment['status'], note: string): void {
  live.status = status;
  live.finishedAt = Date.now();
  live.notes = note;
  live.dirty = true;
  db.prepare('UPDATE deployments SET status = ?, finished_at = ?, notes = ? WHERE id = ?').run(status, live.finishedAt, note, live.id);
  publish(live);
  active.delete(live.id);
}

function complete(live: LiveDeployment): void {
  const v = live.pkg.version;
  if (live.pkg.type === 'model' && !live.simulation) {
    const prod = getProduction();
    if (live.isRollback) {
      if (live.rollbackOf) updateModel(live.rollbackOf, { status: 'rolled_back', stage: 'rolled_back' });
      updateModel(v, { status: 'deployed', deployed_at: Date.now(), stage: 'deployed' });
    } else {
      if (prod && prod.version !== v) updateModel(prod.version, { status: 'superseded', stage: 'superseded' });
      updateModel(v, { status: 'deployed', deployed_at: Date.now(), stage: 'deployed' });
    }
  }
  audit(SYSTEM, live.isRollback ? 'ota.rollback_complete' : 'ota.deploy_complete', `${live.pkg.type}:${v}`, { deployment: live.id });
  finish(live, 'completed', live.isRollback ? `Rolled back fleet to ${v}` : `${live.pkg.type === 'model' ? 'Model' : live.pkg.type === 'map' ? 'Map' : 'Parking skill'} ${v} installed on all vehicles`);
  deployHooks.onComplete?.({ type: live.pkg.type, version: v, isRollback: live.isRollback, status: 'completed', rollbackOf: live.rollbackOf });
}

export function tickDeployments(): void {
  const now = Date.now();
  for (const live of [...active.values()]) {
    if (live.status === 'in_progress') {
      const vids = live.stages[live.stageIdx];
      for (const vid of vids) stepVehicle(live, vid, now);
      const states = vids.map((vid) => live.vehicles.get(vid)!.status);
      if (states.every((s) => s === 'installed' || s === 'failed' || s === 'rejected')) {
        const bad = vids.filter((vid) => ['failed', 'rejected'].includes(live.vehicles.get(vid)!.status));
        if (bad.length) {
          if (!live.simulation) raiseAlert({ rule: 'otaFailure', severity: 'warning', title: `OTA rollout halted (${live.pkg.type} ${live.pkg.version})`, message: `${bad.length} vehicle(s) failed to install: ${bad.join(', ')}. Rollout halted.`, dedupKey: `otahalt:${live.id}` });
          const rejected = bad.filter((vid) => live.vehicles.get(vid)!.status === 'rejected').length;
          finish(live, 'failed', rejected === vids.length && vids.length === FLEET_IDS.length ? `Package rejected by every vehicle (${bad.length}/${FLEET_IDS.length})` : `Halted: ${bad.join(', ')} failed`);
          deployHooks.onComplete?.({ type: live.pkg.type, version: live.pkg.version, isRollback: live.isRollback, status: 'failed', rollbackOf: live.rollbackOf });
          continue;
        }
        if (live.stageIdx < live.stages.length - 1) {
          live.status = 'soaking';
          live.soakUntil = now + live.soakSeconds * 1000;
          live.stageStartedAt = now;
          snapshotCounters(live);
          db.prepare('UPDATE deployments SET status = ?, soak_until = ? WHERE id = ?').run('soaking', live.soakUntil, live.id);
          live.dirty = true;
        } else complete(live);
      }
    } else if (live.status === 'soaking') {
      const problem = soakCheck(live);
      if (problem) {
        raiseAlert({ rule: 'canary', severity: 'critical', title: `Rollout halted: ${live.pkg.type} ${live.pkg.version}`, message: `${problem} during soak of ${STAGE_LABELS[live.stageIdx] ?? 'stage'}.${live.autoRollback ? ' Automatic rollback started.' : ''}`, dedupKey: `soak:${live.id}` });
        finish(live, 'halted', `Halted: ${problem}`);
        if (live.autoRollback && live.pkg.type === 'model') {
          try {
            rollback(SYSTEM, `Automatic rollback: ${problem}`);
          } catch (e) {
            console.warn('[ota] auto rollback failed', e);
          }
        }
        continue;
      }
      if (now >= (live.soakUntil ?? 0)) {
        live.stageIdx++;
        live.status = 'in_progress';
        live.soakUntil = null;
        live.stageStartedAt = now;
        for (const vid of live.stages[live.stageIdx]) setV(live, vid, { message: 'Queued' });
        db.prepare('UPDATE deployments SET status = ?, stage = ?, soak_until = NULL WHERE id = ?').run('in_progress', live.stageIdx, live.id);
        live.dirty = true;
      }
    }
    if (live.dirty && active.has(live.id)) publish(live);
  }
}

function toDeployment(live: LiveDeployment): Deployment {
  const vehicles: DeploymentVehicle[] = [...live.vehicles.entries()].map(([vehicle_id, v]) => ({ vehicle_id, stage: v.stage, status: v.status, progress: v.progress, message: v.message, updated_at: v.updatedAt }));
  return {
    id: live.id,
    package_type: live.pkg.type,
    package_version: live.pkg.version,
    package_hash: live.pkg.sha256,
    status: live.status,
    stage: live.stageIdx,
    stage_label: live.stages.length === 1 ? 'Single stage: all vehicles' : STAGE_LABELS[live.stageIdx] ?? '',
    started_by: live.startedBy,
    started_at: live.startedAt,
    finished_at: live.finishedAt,
    is_rollback: live.isRollback,
    simulation: live.simulation,
    notes: live.notes,
    soak_until: live.soakUntil,
    vehicles,
  };
}

function publish(live: LiveDeployment): void {
  live.dirty = false;
  broadcast('deployment-status', toDeployment(live));
}

export function listDeployments(limit = 30): Deployment[] {
  const rows = db.prepare('SELECT * FROM deployments ORDER BY id DESC LIMIT ?').all(limit) as any[];
  return rows.map((r) => {
    const live = active.get(r.id);
    if (live) return toDeployment(live);
    const vehicles = db.prepare('SELECT vehicle_id, stage, status, progress, message, updated_at FROM deployment_status WHERE deployment_id = ? ORDER BY stage, vehicle_id').all(r.id) as DeploymentVehicle[];
    return {
      id: r.id,
      package_type: r.package_type,
      package_version: r.package_version,
      package_hash: r.package_hash,
      status: r.status === 'in_progress' || r.status === 'soaking' ? 'halted' : r.status,
      stage: r.stage,
      stage_label: STAGE_LABELS[r.stage] ?? '',
      started_by: r.started_by,
      started_at: r.started_at,
      finished_at: r.finished_at,
      is_rollback: !!r.is_rollback,
      simulation: r.simulation,
      notes: r.notes,
      soak_until: r.soak_until,
      vehicles,
    } as Deployment;
  });
}

export function activeModelRollout(): boolean {
  return [...active.values()].some((d) => d.pkg.type === 'model' && !d.simulation && (d.status === 'in_progress' || d.status === 'soaking'));
}

/** Deploy an approved model (staged). */
export function deployModel(version: string, actor: Actor): Deployment {
  const pkg = latestPackageFor('model', version) ?? createModelPackage(version);
  return startDeployment(pkg.id, actor);
}

/** One-click rollback to the previous production model. */
export function rollback(actor: Actor, reason = 'Manual rollback'): Deployment {
  // Halt an in-progress rollout first: vehicles go back to the current production model.
  const running = [...active.values()].find((d) => d.pkg.type === 'model' && !d.simulation && (d.status === 'in_progress' || d.status === 'soaking'));
  const prod = getProduction();
  let target: string;
  let rolledBack: string;
  if (running) {
    finish(running, 'rolled_back', `Rolled back: ${reason}`);
    if (!prod) throw new Error('No production model to roll back to');
    target = prod.version;
    rolledBack = running.pkg.version;
  } else {
    if (!prod) throw new Error('No production model');
    const prev = db.prepare("SELECT version FROM models WHERE status = 'superseded' ORDER BY deployed_at DESC, id DESC LIMIT 1").get() as { version: string } | undefined;
    if (!prev) throw new Error('There is no previous model version to roll back to.');
    target = prev.version;
    rolledBack = prod.version;
  }
  updateModel(rolledBack, { status: 'rolled_back', stage: 'rolled_back', notes: reason });
  deployHooks.onRolledBack?.(rolledBack, reason);
  const pkg = createModelPackage(target, true);
  audit(actor, 'ota.rollback', `model:${rolledBack}`, { to: target, reason });
  return startDeployment(pkg.id, actor, { isRollback: true, singleStage: true, rollbackOf: running ? null : rolledBack, notes: reason });
}

export function simulateTampered(actor: Actor): Deployment {
  const prod = getProduction();
  if (!prod) throw new Error('No model to tamper with');
  const pkg = latestPackageFor('model', prod.version) ?? createModelPackage(prod.version);
  return startDeployment(pkg.id, actor, { simulation: 'tampered', singleStage: true, notes: 'Simulated attack: payload modified after signing' });
}

export function simulateDowngrade(actor: Actor): Deployment {
  const prod = getProduction();
  const older = prod ? (db.prepare("SELECT version FROM models WHERE id < (SELECT id FROM models WHERE version = ?) AND status != 'rejected' ORDER BY id DESC LIMIT 1").get(prod.version) as { version: string } | undefined) : undefined;
  if (!older) throw new Error('Need an older model version to simulate a downgrade (deploy a second model first).');
  const pkg = latestPackageFor('model', older.version) ?? createModelPackage(older.version);
  return startDeployment(pkg.id, actor, { simulation: 'downgrade', singleStage: true, notes: 'Simulated downgrade attack: validly signed but older package without rollback authorisation' });
}

export function startMapDeployment(version: string, description: string, actor: Actor, opts: { delayedVehicle?: string | null; fast?: boolean } = {}): Deployment {
  const pkg = createMapPackage(version, description);
  return startDeployment(pkg.id, actor, { simulation: opts.delayedVehicle ? 'delayed' : null, delayedVehicle: opts.delayedVehicle ?? undefined, soakSeconds: opts.fast ? 2 : undefined, notes: description });
}
