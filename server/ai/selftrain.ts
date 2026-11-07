// Autonomous self-training loop with safeguards:
//
//   Collecting -> Triggered -> Training -> Evaluating -> Shadow -> Canary
//              -> Awaiting approval -> Deploying -> Deployed
//   (or Rejected at the gate / Rolled back by the canary or a rollout stage)
//
// Triggers (configurable): N new hard cases, drift above threshold, per-class
// recall for children/pets below target, rising Path B rate, schedule.
// The loop never deploys fleet-wide on its own: a named Safety Reviewer must
// approve after reviewing the shadow and canary results.

import { CLASS_PROPS, type Action } from '../../shared/constants';
import type { CanaryStats, LoopStage, SelfTrainState, ShadowStats } from '../../shared/types';
import { raiseAlert } from '../alerts';
import { audit, SYSTEM, type Actor } from '../audit';
import { kvGet, kvSet } from '../db';
import { broadcast } from '../hub';
import * as metrics from '../metrics';
import { deployHooks, deployModel } from '../ota/deploy';
import { featureStatsOf, getModel, getProduction, updateModel } from '../registry';
import { getSettings } from '../settings';
import type { TickResult } from '../sim/agent';
import { fleet } from '../sim/fleet';
import { startTraining, trainerHooks, trainingBusy, type TrainParams } from './trainer';

const IDLE: LoopStage[] = ['collecting', 'deployed', 'rejected', 'rolled_back'];

let state: SelfTrainState;
let lastRunAt = 0;
let stageTimer: NodeJS.Timeout | null = null;
let dirty = false;
let pendingCanaryBaseline: Map<string, { pathB: number; collisions: number }> = new Map();

function defaultState(): SelfTrainState {
  return {
    enabled: getSettings().selfTraining.enabled,
    stage: 'collecting',
    stageSince: Date.now(),
    candidateVersion: null,
    productionVersion: getProduction()?.version ?? 'none',
    lastTrigger: null,
    hardCasesSinceLastRun: 0,
    totalHardCases: 0,
    hardCasesByType: {},
    liveRecall: {},
    history: [],
    shadow: null,
    canary: null,
    lastResult: null,
    nextScheduledAt: Date.now() + getSettings().selfTraining.scheduleMinutes * 60_000,
  };
}

export function getLoopState(): SelfTrainState {
  return { ...state, enabled: getSettings().selfTraining.enabled, productionVersion: getProduction()?.version ?? 'none', liveRecall: metrics.liveRecall() };
}

function save(): void {
  kvSet('selftrain_state', { ...state, shadow: state.shadow, canary: state.canary });
  dirty = true;
}

function setStage(stage: LoopStage, note: string): void {
  state.stage = stage;
  state.stageSince = Date.now();
  state.history.unshift({ stage, at: Date.now(), note });
  if (state.history.length > 60) state.history.pop();
  // Only pipeline stages belong to the candidate; "collecting"/"triggered" describe the loop itself.
  if (state.candidateVersion && stage !== 'collecting' && stage !== 'triggered') updateModel(state.candidateVersion, { stage });
  audit(SYSTEM, `selftrain.${stage}`, state.candidateVersion ? `model:${state.candidateVersion}` : 'loop', { note });
  save();
  broadcast('selftrain', getLoopState());
}

export function initSelfTraining(): void {
  state = { ...defaultState(), ...kvGet<Partial<SelfTrainState>>('selftrain_state', {}) };
  // A restart interrupts training / shadow / canary: go back to collecting (awaiting approval survives).
  if (['triggered', 'training', 'evaluating', 'shadow', 'canary', 'deploying'].includes(state.stage)) {
    const interrupted = state.stage;
    state.stage = 'collecting';
    state.history.unshift({ stage: 'collecting', at: Date.now(), note: `Server restarted during "${interrupted}" - loop reset` });
  }
  if (state.stage === 'awaiting_approval' && state.candidateVersion && getModel(state.candidateVersion)?.status !== 'candidate') state.stage = 'collecting';
  fleet.hooks.onLogs = (rows) => {
    let n = 0;
    for (const r of rows) {
      if (!r.hard_case) continue;
      n++;
      state.hardCasesByType[r.hard_type ?? 'other'] = (state.hardCasesByType[r.hard_type ?? 'other'] ?? 0) + 1;
    }
    if (n) {
      state.hardCasesSinceLastRun += n;
      state.totalHardCases += n;
      dirty = true;
    }
  };
  fleet.hooks.onTick = onTick;
  trainerHooks.onStage = (stage, info) => {
    if (info.version) state.candidateVersion = info.version;
    if (state.stage === 'collecting' || IDLE.includes(state.stage)) state.lastTrigger = state.lastTrigger ?? null;
    setStage(stage, stage === 'training' ? `Training candidate ${info.version} (run #${info.runId})` : `Evaluating ${info.version} on the held-out test set and scenario suite`);
  };
  trainerHooks.onEvaluated = onEvaluated;
  trainerHooks.onFailed = (runId, error) => setStage('collecting', `Training run #${runId} failed: ${error}`);
  deployHooks.onComplete = (d) => {
    if (d.type !== 'model') return;
    if (d.isRollback && d.status === 'completed') {
      state.lastResult = `Fleet rolled back to ${d.version}`;
      if (state.stage === 'deploying' || state.stage === 'deployed') setStage('rolled_back', `Fleet rolled back to ${d.version}`);
      return;
    }
    if (state.stage === 'deploying' && d.version === state.candidateVersion) {
      if (d.status === 'completed') {
        state.lastResult = `${d.version} deployed fleet-wide`;
        setStage('deployed', `${d.version} installed on all vehicles via staged OTA`);
      } else setStage('rolled_back', `Rollout of ${d.version} ${d.status}`);
    }
  };
  deployHooks.onRolledBack = (version, reason) => {
    if (version === state.candidateVersion && (state.stage === 'deploying' || state.stage === 'deployed')) {
      state.lastResult = `${version} rolled back: ${reason}`;
      setStage('rolled_back', `${version} rolled back: ${reason}`);
    }
  };
  setInterval(loopTick, 5000).unref();
  setInterval(() => {
    if (dirty) {
      dirty = false;
      broadcast('selftrain', getLoopState());
    }
  }, 2000).unref();
}

// ---- Triggers --------------------------------------------------------------------------
function loopTick(): void {
  const s = getSettings().selfTraining;
  // Terminal states fall back to "collecting" after a short while.
  if ((state.stage === 'deployed' || state.stage === 'rejected' || state.stage === 'rolled_back') && Date.now() - state.stageSince > 20_000) {
    setStage('collecting', `Collecting new driving logs (last result: ${state.lastResult ?? state.stage})`);
  }
  if (!s.enabled || !IDLE.includes(state.stage) || trainingBusy()) return;
  if (Date.now() - lastRunAt < s.minMinutesBetweenRuns * 60_000) return;
  const minData = 300;
  let trigger: { type: string; reason: string } | null = null;
  if (state.hardCasesSinceLastRun >= s.hardCaseTrigger) trigger = { type: 'hard_cases', reason: `${state.hardCasesSinceLastRun} new hard cases collected (threshold ${s.hardCaseTrigger})` };
  if (!trigger && s.driftTrigger && state.hardCasesSinceLastRun >= minData) {
    const prod = getProduction();
    const d = metrics.computeDrift(prod ? featureStatsOf(prod.version) : null, getSettings().driftThreshold, prod?.version ?? '-');
    if (d.n >= 200 && d.score > getSettings().driftThreshold) trigger = { type: 'drift', reason: `Drift score ${d.score.toFixed(2)} above threshold ${getSettings().driftThreshold}` };
  }
  if (!trigger && s.recallTrigger && state.hardCasesSinceLastRun >= minData) {
    const rec = metrics.liveRecall();
    for (const cls of ['pedestrian_child', 'dog', 'cat']) {
      const r = rec[cls];
      if (r && r.n >= 8 && r.recall < s.recallTarget) {
        trigger = { type: 'recall', reason: `Live ${CLASS_PROPS[cls as keyof typeof CLASS_PROPS].label.toLowerCase()} recall ${(r.recall * 100).toFixed(0)}% below target ${(s.recallTarget * 100).toFixed(0)}% (${r.n} encounters)` };
        break;
      }
    }
  }
  if (!trigger && s.pathBRateTrigger && state.hardCasesSinceLastRun >= minData) {
    const recent = metrics.pathBRate(10 * 60_000);
    const before = metrics.pathBRate(10 * 60_000, 10 * 60_000);
    if (recent >= 6 && before > 0 && recent > before * 1.25) trigger = { type: 'path_b_rate', reason: `Path B interventions rising: ${recent} in the last 10 min vs ${before} before` };
  }
  if (!trigger && Date.now() >= state.nextScheduledAt && state.hardCasesSinceLastRun >= minData) trigger = { type: 'schedule', reason: `Scheduled retraining (every ${s.scheduleMinutes} min of driving)` };
  if (trigger) void runTriggered(trigger.type, trigger.reason, SYSTEM);
}

async function runTriggered(type: string, reason: string, actor: Actor, params?: Partial<TrainParams>): Promise<void> {
  const s = getSettings().selfTraining;
  state.lastTrigger = { type, reason, at: Date.now() };
  lastRunAt = Date.now();
  state.nextScheduledAt = Date.now() + s.scheduleMinutes * 60_000;
  setStage('triggered', `Trigger: ${reason}`);
  raiseAlert({ rule: 'selftrain', severity: 'info', title: 'Self-training triggered', message: reason, dedupKey: `selftrain-trigger:${Date.now()}` });
  state.hardCasesSinceLastRun = 0;
  try {
    await startTraining({ trigger: type, reason, actor, params: { epochs: s.epochs, oversampleFactor: s.oversampleFactor, fineTune: true, runShadowCanary: true, ...(params ?? {}) } });
  } catch (e: any) {
    setStage('collecting', `Training could not start: ${e?.message ?? e}`);
  }
}

/** Manual "Retrain" from the dashboard goes through the same pipeline. */
export async function manualTraining(actor: Actor, params: Partial<TrainParams>): Promise<{ version: string }> {
  if (trainingBusy() || ['training', 'evaluating', 'shadow', 'canary', 'deploying'].includes(state.stage)) throw new Error(`The pipeline is busy (stage: ${state.stage}).`);
  state.lastTrigger = { type: 'manual', reason: `Manual retraining by ${actor.name}`, at: Date.now() };
  lastRunAt = Date.now();
  state.hardCasesSinceLastRun = 0;
  setStage('triggered', `Manual retraining requested by ${actor.name}`);
  const res = startTraining({ trigger: 'manual', reason: `Manual retraining by ${actor.name}`, actor, params });
  res.catch((e) => setStage('collecting', `Training failed: ${e?.message ?? e}`));
  // Return as soon as the run is registered
  await new Promise((r) => setTimeout(r, 50));
  return { version: state.candidateVersion ?? '' };
}

function onEvaluated(version: string, gate: { pass: boolean; reasons: string[] }, params: TrainParams): void {
  state.candidateVersion = version;
  if (!gate.pass) {
    state.lastResult = `${version} rejected at the evaluation gate`;
    raiseAlert({ rule: 'selftrain', severity: 'warning', title: `Candidate ${version} auto-rejected`, message: gate.reasons.slice(0, 3).join(' | '), dedupKey: `reject:${version}` });
    setStage('rejected', `Gate FAIL: ${gate.reasons.slice(0, 2).join(' | ')}`);
    return;
  }
  if (params.runShadowCanary) startShadow(version);
  else awaitApproval(version, 'Gate passed (shadow/canary skipped for this manual run)');
}

// ---- Shadow mode -------------------------------------------------------------------------
function startShadow(version: string): void {
  const prod = getProduction();
  state.shadow = { candidate: version, production: prod?.version ?? 'none', startedAt: Date.now(), frames: 0, disagreements: 0, candidateRight: 0, productionRight: 0, neitherRight: 0, candidateCaughtHazards: 0, productionCaughtHazards: 0, recent: [] };
  fleet.shadowVersion = version;
  setStage('shadow', `Gate passed. ${version} runs in shadow mode on all vehicles (predicts, does not control)`);
  clearStageTimer();
  stageTimer = setTimeout(() => endShadow(version), getSettings().selfTraining.shadowSeconds * 1000);
}

function endShadow(version: string): void {
  fleet.shadowVersion = null;
  if (state.shadow) updateModel(version, { shadow: state.shadow });
  startCanary(version);
}

function category(a: Action | null): number {
  return a === 'brake' ? 2 : a === 'slow' ? 1 : 0;
}

function onTick(vid: string, r: TickResult): void {
  if (state.stage === 'shadow' && state.shadow && r.shadowAction && r.aiAction) {
    const sh = state.shadow;
    sh.frames++;
    const truth: Action = r.pathBActive ? 'brake' : r.expert;
    const prod = r.aiAction;
    const cand = r.shadowAction;
    if (truth !== 'proceed') {
      if (cand !== 'proceed') sh.candidateCaughtHazards++;
      if (prod !== 'proceed') sh.productionCaughtHazards++;
    }
    if (category(prod) !== category(cand)) {
      sh.disagreements++;
      const candRight = cand === truth;
      const prodRight = prod === truth;
      let winner = 'neither';
      if (candRight && !prodRight) {
        sh.candidateRight++;
        winner = 'candidate';
      } else if (prodRight && !candRight) {
        sh.productionRight++;
        winner = 'production';
      } else sh.neitherRight++;
      sh.recent.unshift({ t: Date.now(), vehicle: vid, production: prod, candidate: cand, truth, winner, cls: r.truth?.actor.cls ?? 'none' });
      if (sh.recent.length > 15) sh.recent.pop();
    }
    dirty = true;
  }
  if (state.stage === 'canary' && state.canary && vid === state.canary.vehicle) {
    const c = state.canary;
    c.frames++;
    if (r.pathBOnset) c.pathB++;
    if (r.decision === 'EMERGENCY') c.emergencies++;
    for (const e of r.worldEvents) {
      if (e.type === 'collision') {
        c.collisions++;
        failCanary(`Collision with ${CLASS_PROPS[e.cls].label.toLowerCase()} on canary vehicle ${vid}`);
        return;
      }
    }
    dirty = true;
  }
}

// ---- Simulation canary ---------------------------------------------------------------------
function startCanary(version: string): void {
  const s = getSettings().selfTraining;
  const vehicle = s.canaryVehicle;
  pendingCanaryBaseline = new Map(['V001', 'V002', 'V003', 'V004', 'V005'].map((v) => [v, fleet.counters(v)]));
  state.canary = { vehicle, candidate: version, startedAt: Date.now(), durationS: s.canarySeconds, frames: 0, collisions: 0, pathB: 0, baselinePathBPerMin: 0, canaryPathBPerMin: 0, emergencies: 0, status: 'running', reason: null };
  fleet.canary = { vehicle, version };
  setStage('canary', `${version} controls simulated canary vehicle ${vehicle} for ${s.canarySeconds} s`);
  clearStageTimer();
  stageTimer = setTimeout(() => endCanary(version), s.canarySeconds * 1000);
}

function canaryRates(): { canary: number; baseline: number } {
  const c = state.canary!;
  const mins = Math.max(0.2, (Date.now() - c.startedAt) / 60_000);
  const others = [...pendingCanaryBaseline.keys()].filter((v) => v !== c.vehicle);
  const total = others.reduce((sum, v) => sum + (fleet.counters(v).pathB - (pendingCanaryBaseline.get(v)?.pathB ?? 0)), 0);
  return { canary: c.pathB / mins, baseline: total / Math.max(1, others.length) / mins };
}

function failCanary(reason: string): void {
  if (!state.canary || state.canary.status !== 'running') return;
  clearStageTimer();
  const version = state.canary.candidate;
  state.canary.status = 'failed';
  state.canary.reason = reason;
  fleet.canary = null;
  updateModel(version, { canary: state.canary, status: 'rolled_back', notes: `Canary failed: ${reason}` });
  raiseAlert({ rule: 'canary', severity: 'critical', vehicle: state.canary.vehicle, title: `Canary failed - ${version} rolled back`, message: reason, dedupKey: `canary:${version}` });
  state.lastResult = `${version} rolled back by the canary`;
  setStage('rolled_back', `Automatic rollback: ${reason}`);
}

function endCanary(version: string): void {
  const c = state.canary;
  if (!c || c.status !== 'running') return;
  const rates = canaryRates();
  c.canaryPathBPerMin = rates.canary;
  c.baselinePathBPerMin = rates.baseline;
  if (c.pathB >= 3 && rates.canary > rates.baseline + 2) {
    failCanary(`Path B interventions on canary ${rates.canary.toFixed(1)}/min vs fleet ${rates.baseline.toFixed(1)}/min`);
    return;
  }
  c.status = 'passed';
  fleet.canary = null;
  updateModel(version, { canary: c });
  awaitApproval(version, `Canary passed on ${c.vehicle}: ${c.collisions} collisions, ${c.pathB} Path B interventions`);
}

function awaitApproval(version: string, note: string): void {
  setStage('awaiting_approval', `${note}. Awaiting approval by a named Safety Reviewer.`);
  raiseAlert({ rule: 'selftrain', severity: 'info', title: `Candidate ${version} awaiting approval`, message: 'Review the evaluation, shadow and canary results, then approve with your name to start the staged OTA rollout.', dedupKey: `await:${version}` });
}

function clearStageTimer(): void {
  if (stageTimer) clearTimeout(stageTimer);
  stageTimer = null;
}

// ---- Human approval -------------------------------------------------------------------------
export function approveModel(version: string, reviewer: string, actor: Actor, deployNow: boolean): { deploymentId: number | null } {
  const m = getModel(version);
  if (!m) throw new Error('Model not found');
  if (!reviewer || reviewer.trim().length < 2) throw new Error('A named Safety Reviewer is required to approve.');
  if (m.status !== 'candidate') throw new Error(`Only candidates can be approved (status is "${m.status}").`);
  if (!m.gate?.pass) throw new Error('This candidate did not pass the evaluation gate and cannot be approved.');
  if (state.candidateVersion === version && (state.stage === 'shadow' || state.stage === 'canary')) throw new Error(`Wait for the ${state.stage} phase to finish before approving.`);
  updateModel(version, { status: 'approved', approved_by: reviewer.trim(), approved_at: Date.now(), lineage: { ...(m.lineage ?? {}), approvedBy: reviewer.trim(), approvedAt: Date.now() } });
  audit(actor, 'model.approve', `model:${version}`, { reviewer: reviewer.trim(), deployNow });
  let deploymentId: number | null = null;
  if (deployNow) {
    const d = deployModel(version, actor);
    deploymentId = d.id;
    state.candidateVersion = version;
    setStage('deploying', `Approved by ${reviewer.trim()}. Staged OTA rollout 20% -> 60% -> 100%`);
  } else if (state.candidateVersion === version) {
    setStage('collecting', `Approved by ${reviewer.trim()}; deploy it from the OTA page`);
  }
  return { deploymentId };
}

/** Called when an approved model is deployed from the OTA page. */
export function noteDeploymentStarted(version: string): void {
  state.candidateVersion = version;
  setStage('deploying', `Staged OTA rollout of ${version} started`);
}

export function forceTrigger(actor: Actor): void {
  if (!IDLE.includes(state.stage) || trainingBusy()) throw new Error(`The loop is busy (stage: ${state.stage}).`);
  void runTriggered('manual_trigger', `Trigger fired manually by ${actor.name}`, actor);
}

export function shadowStats(): ShadowStats | null {
  return state.shadow;
}

export function canaryStats(): CanaryStats | null {
  return state.canary;
}
