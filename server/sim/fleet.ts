// Live fleet: five simulated vehicles (V001-V005) driving in their own copy of
// the procedural town, anchored in different Metro Manila districts. Runs the
// 10 Hz control loop, emits 1-5 telemetry events per second per vehicle,
// gates/stores them, auto-collects driving logs, and streams everything to the
// dashboards over WebSocket.

import { CLASS_PROPS, FLEET, FLEET_IDS, liveEventId, type FleetVehicleDef, type LightCondition, type Weather } from '../../shared/constants';
import { Rng } from '../../shared/rng';
import type { Settings } from '../../shared/settings';
import { CAR, lotBays, lotToWorld, parkedCarBox, townLots, type TownLot } from '../../shared/parking';
import { edgeAxisVectors, edgeHeading, getTown, laneLat, lightCountdown, lightState, toWorld, ZONE_LABELS } from '../../shared/town';
import { GEARS, LANE_MOVES, LIGHT_CLASSES, SIGN_VALUES } from '../../shared/control';
import { argmax } from '../../shared/features';
import type { AiView } from '../../shared/types';
import type { SceneSnapshot, VehicleStatus } from '../../shared/types';
import { HardCaseCollector, type LogRow } from '../ai/collector';
import { raiseAlert } from '../alerts';
import { audit, SYSTEM, type Actor } from '../audit';
import { db } from '../db';
import { broadcast, sceneSubscriptions, sendScene } from '../hub';
import * as metrics from '../metrics';
import { QualityGate } from '../quality/gate';
import { persistGated } from '../quality/store';
import { activeModel, getProduction } from '../registry';
import { getSettings } from '../settings';
import { planExit, startSession, type ParkingSession } from '../parking/session';
import { NO_FAULTS, VehicleAgent, FAULT_LABELS, type MapKnowledge, type TickResult, type VehicleFaults } from './agent';
import { BASE_MAP_VERSION, getMap, latestMap, physicalRoadworks } from './mapService';
import { scenarioById } from './scenarios';
import { spawnEncounter, World } from './world';

interface VState {
  def: FleetVehicleDef;
  agent: VehicleAgent;
  lastEmitAt: number;
  interval: number;
  lastEmittedDecision: string;
  lastTickDecision: string;
  lastRecord: Record<string, any> | null;
  lastEventAt: number;
  emitTimes: number[];
  last: TickResult | null;
  installedModel: string;
  installedMap: string;
  weather: { value: Weather; until: number };
  forcedWeather: { value: Weather; until: number; reason: string } | null;
  scenario: { id: string; label: string; until: number; light?: LightCondition; weather?: Weather } | null;
  collisions: number;
  pathBCount: number;
  prevTakeover: boolean;
  prevHorn: boolean;
  lastValidation: string;
  lastCtrlLogAt: number;
  /** Parking trip: heading to the lot, then a parking session inside it. */
  parking: ParkingTrip | null;
  /** Bays taken by other (simulated) cars, per lot. */
  lotOccupancy: Map<number, Set<string>>;
  nextAutoParkAt: number;
  parkingStats: { parked: number; failed: number; collisions: number; ultrasonicStops: number };
}

interface ParkingTrip {
  lot: TownLot;
  requestedBy: string;
  requestedAt: number;
  session: ParkingSession | null;
  waitedAtEntry: number;
  waitedToExit: number;
  /** Bay key reserved by this car (removed from the lot when it leaves). */
  bayKey: string | null;
  alerted: boolean;
  counted: boolean;
}

export interface FleetHooks {
  onTick?: (vid: string, r: TickResult) => void;
  onLogs?: (rows: LogRow[]) => void;
}

const insLog = db.prepare(
  'INSERT INTO driving_logs (created_at, vehicle_id, event_id, features, label, label_source, hard_case, hard_type, object_class, occluded, night, weather, scenario_id, model_version, approved) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)',
);
const insCtrl = db.prepare('INSERT INTO control_logs (created_at, vehicle_id, model_version, x, labels, lot) VALUES (?, ?, ?, ?, ?, ?)');
const r4 = (v: number) => Math.round(v * 10000) / 10000;
const insLogs = db.transaction((rows: LogRow[], at: number) => {
  for (const r of rows) {
    insLog.run(at, r.vehicle_id, JSON.stringify(r.features.map((v) => Math.round(v * 10000) / 10000)), r.label, r.label_source, r.hard_case ? 1 : 0, r.hard_type, r.object_class, r.occluded ? 1 : 0, r.night ? 1 : 0, r.weather, r.scenario_id, r.model_version);
  }
});

class Fleet {
  states = new Map<string, VState>();
  gate = new QualityGate(new Set(FLEET_IDS));
  collector = new HardCaseCollector();
  globalFaults: VehicleFaults = { ...NO_FAULTS };
  vehicleFaults = new Map<string, Partial<VehicleFaults>>();
  hooks: FleetHooks = {};
  shadowVersion: string | null = null;
  canary: { vehicle: string; version: string } | null = null;
  private timer: NodeJS.Timeout | null = null;
  private clockStart = Date.now();
  private lastStatusAt = 0;
  private rng = new Rng(Date.now() & 0xffff);
  private worldSeed = 20261025;

  init(): void {
    const prod = getProduction();
    for (const [i, def] of FLEET.entries()) {
      const row = db.prepare('SELECT model_version, map_version FROM vehicles WHERE id = ?').get(def.id) as { model_version: string | null; map_version: string | null } | undefined;
      const installedModel = row?.model_version || prod?.version || 'none';
      const installedMap = row?.map_version && getMap(row.map_version) ? row.map_version : BASE_MAP_VERSION;
      const agent = this.makeAgent(def, this.worldSeed + i * 7919);
      const last = db.prepare("SELECT event_id FROM events WHERE source = 'live' AND source_vehicle = ? ORDER BY id DESC LIMIT 1").get(def.id) as { event_id: string } | undefined;
      agent.seq = last ? Number(last.event_id.split('-')[1]) || 0 : 0;
      this.gate.checkSequenceGap(def.id, agent.seq);
      this.states.set(def.id, {
        def,
        agent,
        lastEmitAt: 0,
        interval: 400,
        lastEmittedDecision: '',
        lastTickDecision: 'PROCEED',
        lastRecord: null,
        lastEventAt: Date.now(),
        emitTimes: [],
        last: null,
        installedModel,
        installedMap,
        weather: { value: 'clear', until: Date.now() + this.rng.range(60_000, 180_000) },
        forcedWeather: null,
        scenario: null,
        collisions: 0,
        pathBCount: 0,
        prevTakeover: false,
        prevHorn: false,
        lastValidation: 'pass',
        lastCtrlLogAt: 0,
        parking: null,
        lotOccupancy: new Map(townLots(getTown()).map((l) => [l.id, this.randomOccupancy(l)])),
        nextAutoParkAt: Date.now() + (1 + i * 1.3) * 60_000,
        parkingStats: { parked: 0, failed: 0, collisions: 0, ultrasonicStops: 0 },
      });
      this.applyMap(def.id);
      db.prepare('INSERT INTO vehicles (id, name, district, anchor_lat, anchor_lon, model_version, map_version, registered_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET model_version = excluded.model_version, map_version = excluded.map_version').run(
        def.id,
        def.name,
        def.district,
        def.anchorLat,
        def.anchorLon,
        installedModel,
        installedMap,
        Date.now(),
        'active',
      );
    }
  }

  private makeAgent(def: FleetVehicleDef, seed: number): VehicleAgent {
    const world = new World({ town: getTown(), seed, roadworks: () => physicalRoadworks() });
    const agent = new VehicleAgent({ vid: def.id, world, live: true, anchorLat: def.anchorLat, anchorLon: def.anchorLon });
    agent.physicalRoadworks = () => physicalRoadworks();
    return agent;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      try {
        this.tick();
      } catch (e) {
        console.error('[fleet] tick error', e);
      }
    }, 100);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  // ---- Environment --------------------------------------------------------------
  /** Phase of the simulated day, 0..1 (0.25 = morning, 0.5 = noon-ish, 0.75 = night). */
  dayPhase(now = Date.now()): number {
    const L = getSettings().environment.dayLengthMinutes * 60_000;
    return ((now - this.clockStart) / L + 0.1) % 1;
  }

  simTimeOfDay(now = Date.now()): string {
    // phase 0 = 05:30 sunrise, 0.6 = 18:30 sunset
    const minutes = (5.5 * 60 + this.dayPhase(now) * 24 * 60) % (24 * 60);
    return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(Math.floor(minutes % 60)).padStart(2, '0')}`;
  }

  private lightAt(now: number, s: Settings): LightCondition {
    if (s.environment.light !== 'auto') return s.environment.light;
    const p = this.dayPhase(now);
    if (p < 0.035 || (p > 0.54 && p < 0.58)) return 'glare';
    return p < 0.54 ? 'day' : 'night';
  }

  private envFor(st: VState, light: LightCondition, now: number, s: Settings) {
    if (st.scenario && now > st.scenario.until) st.scenario = null;
    if (st.forcedWeather && now > st.forcedWeather.until) st.forcedWeather = null;
    if (now > st.weather.until) {
      st.weather = { value: this.rng.weighted<Weather>({ clear: 0.74, rain: 0.19, fog: 0.07 }), until: now + this.rng.range(120_000, 300_000) };
    }
    let weather: Weather = s.environment.weather !== 'auto' ? s.environment.weather : (st.forcedWeather?.value ?? st.weather.value);
    let l = light;
    if (st.scenario?.light) l = st.scenario.light;
    if (st.scenario?.weather) weather = st.scenario.weather;
    return { light: l, weather };
  }

  forceWeather(vid: string, weather: Weather, ms: number, reason: string): void {
    const st = this.states.get(vid);
    if (st) st.forcedWeather = { value: weather, until: Date.now() + ms, reason };
  }

  // ---- Faults --------------------------------------------------------------------
  effectiveFaults(vid: string): VehicleFaults {
    const v = this.vehicleFaults.get(vid) ?? {};
    const out = { ...NO_FAULTS } as any;
    for (const k of Object.keys(NO_FAULTS) as (keyof VehicleFaults)[]) {
      const g = this.globalFaults[k];
      const l = v[k];
      if (k === 'sensorLatencyMs') out[k] = Math.max(Number(g) || 0, Number(l) || 0);
      else out[k] = !!g || !!l;
    }
    return out as VehicleFaults;
  }

  setFaults(scope: string, patch: Partial<VehicleFaults>, actor: Actor): void {
    if (scope === 'fleet') this.globalFaults = { ...this.globalFaults, ...patch };
    else if (FLEET_IDS.includes(scope)) this.vehicleFaults.set(scope, { ...(this.vehicleFaults.get(scope) ?? {}), ...patch });
    else throw new Error(`Unknown scope ${scope}`);
    for (const vid of FLEET_IDS) this.applyMap(vid);
    const changes = Object.entries(patch).map(([k, v]) => `${FAULT_LABELS[k as keyof VehicleFaults] ?? k}: ${typeof v === 'boolean' ? (v ? 'ON' : 'off') : v}`);
    audit(actor, 'fault.set', scope === 'fleet' ? 'fleet' : `vehicle:${scope}`, { changes });
    broadcast('faults', this.getFaults());
  }

  clearFaults(actor: Actor): void {
    this.globalFaults = { ...NO_FAULTS };
    this.vehicleFaults.clear();
    for (const vid of FLEET_IDS) this.applyMap(vid);
    audit(actor, 'fault.clear_all', 'fleet', {});
    broadcast('faults', this.getFaults());
  }

  getFaults() {
    return { fleet: this.globalFaults, vehicles: Object.fromEntries(FLEET_IDS.map((id) => [id, this.vehicleFaults.get(id) ?? {}])), labels: FAULT_LABELS };
  }

  // ---- Map & model installation (called by OTA) ------------------------------------
  private knowledge(version: string): MapKnowledge {
    const m = getMap(version) ?? getMap(BASE_MAP_VERSION)!;
    return { version: m.version, roadworks: new Set(m.roadworks), speedLimits: { ...m.speedLimits } };
  }

  applyMap(vid: string): void {
    const st = this.states.get(vid);
    if (!st) return;
    const f = this.effectiveFaults(vid);
    st.agent.map = this.knowledge(f.outdatedMap ? BASE_MAP_VERSION : st.installedMap);
    st.agent.clearMapMismatch();
  }

  installMap(vid: string, version: string): void {
    const st = this.states.get(vid);
    if (!st) return;
    st.installedMap = version;
    this.applyMap(vid);
    db.prepare('UPDATE vehicles SET map_version = ? WHERE id = ?').run(version, vid);
  }

  installModel(vid: string, version: string): void {
    const st = this.states.get(vid);
    if (!st) return;
    st.installedModel = version;
    db.prepare('UPDATE vehicles SET model_version = ? WHERE id = ?').run(version, vid);
  }

  installedModel(vid: string): string {
    return this.states.get(vid)?.installedModel ?? 'none';
  }

  installedMap(vid: string): string {
    return this.states.get(vid)?.installedMap ?? BASE_MAP_VERSION;
  }

  // ---- Parking (separate skill, separate data: the driving model is not involved) -----
  private randomOccupancy(lot: TownLot): Set<string> {
    const out = new Set<string>();
    for (const b of lotBays(lot.spec)) if (this.rng.chance(0.5)) out.add(`${b.row}${b.index}`);
    return out;
  }

  /** Send a vehicle to the nearest (or a given) parking lot; it parks there with its installed parking skill. */
  requestParking(vid: string, actor: Actor, lotId?: number): string {
    const st = this.states.get(vid);
    if (!st) throw new Error('Unknown vehicle');
    if (this.effectiveFaults(vid).aiModelOff && !getSettings().driving.codeAssist) throw new Error(`${vid} has its AI model switched off: nothing can drive it.`);
    if (st.parking) throw new Error(`${vid} is already ${st.parking.session ? 'in' : 'heading to'} ${st.parking.lot.name}.`);
    if (this.effectiveFaults(vid).offline) throw new Error(`${vid} is offline.`);
    const lots = townLots(getTown());
    const w = st.agent.world;
    const town = getTown();
    const lot =
      lotId !== undefined
        ? lots.find((l) => l.id === lotId)
        : [...lots].sort((a, b) => {
            const pa = toWorld(town.nodes, town.edges[a.accessEdge], a.accessS, 0);
            const pb = toWorld(town.nodes, town.edges[b.accessEdge], b.accessS, 0);
            return Math.hypot(pa.x - w.ego.x, pa.y - w.ego.y) - Math.hypot(pb.x - w.ego.x, pb.y - w.ego.y);
          })[0];
    if (!lot) throw new Error('Unknown parking lot');
    st.parking = { lot, requestedBy: actor.name, requestedAt: Date.now(), session: null, waitedAtEntry: 0, waitedToExit: 0, bayKey: null, alerted: false, counted: false };
    w.goalEdge = lot.accessEdge;
    if (w.ego.edge !== lot.accessEdge) {
      const nxt = w.chooseNextEgo(w.ego.edge, w.ego.dir);
      w.ego.nextEdge = nxt.edge;
      w.ego.nextDir = nxt.dir;
    }
    audit(actor, 'parking.request', `vehicle:${vid}`, { lot: lot.name, model: st.installedModel });
    broadcast('parking', { type: 'fleet', vehicles: this.parkingStatus() });
    return `${vid} is heading to ${lot.name} (AI driver ${st.installedModel})`;
  }

  cancelParking(vid: string, actor: Actor): string {
    const st = this.states.get(vid);
    if (!st?.parking) throw new Error(`${vid} has no parking trip`);
    if (st.parking.session) {
      const s = st.parking.session;
      if (s.phase === 'parked') s.parkedFor = 1e9; // leave now
      else throw new Error(`${vid} is manoeuvring in the lot - wait until it is parked.`);
      audit(actor, 'parking.leave', `vehicle:${vid}`, { lot: st.parking.lot.name });
      return `${vid} is leaving ${st.parking.lot.name}`;
    }
    this.endTrip(st);
    audit(actor, 'parking.cancel', `vehicle:${vid}`, {});
    return `Parking trip of ${vid} cancelled`;
  }

  private endTrip(st: VState): void {
    const w = st.agent.world;
    if (st.parking?.bayKey) st.lotOccupancy.get(st.parking.lot.id)?.delete(st.parking.bayKey);
    st.parking = null;
    w.goalEdge = null;
    st.agent.stopTarget = null;
    st.nextAutoParkAt = Date.now() + getSettings().parking.intervalMinutes * 60_000 * (0.7 + this.rng.next() * 0.6);
    broadcast('parking', { type: 'fleet', vehicles: this.parkingStatus() });
  }

  parkingStatus() {
    return [...this.states.values()].map((st) => {
      const p = st.parking;
      const sess = p?.session ?? null;
      return {
        vehicle: st.def.id,
        model: st.agent.model?.version ?? 'none',
        lot: p?.lot.name ?? null,
        phase: !p ? 'driving' : sess ? sess.phase : 'heading',
        bay: sess ? `${sess.bay.row === 'left' ? 'L' : 'R'}${sess.bay.index + 1}` : null,
        result: sess?.result ?? null,
        parkedFor: sess ? Math.round(sess.parkedFor) : 0,
        requestedBy: p?.requestedBy ?? null,
        stats: st.parkingStats,
      };
    });
  }

  /** True when no moving car is near the lot entrance on the access street. */
  private entranceClear(w: World, lot: TownLot, range: number): boolean {
    return !w.actors.some((a) => a.edge === lot.accessEdge && a.behavior === 'drive' && Math.abs(a.s - lot.accessS) < range);
  }

  /** Before the normal driving tick: steer the trip towards the lot entrance and start the session there. */
  private parkingPrepare(st: VState, s: Settings, now: number): void {
    const trip = st.parking;
    const agent = st.agent;
    const w = agent.world;
    if (!trip || trip.session) return;
    const ego = w.ego;
    const lot = trip.lot;
    if (ego.edge !== lot.accessEdge) {
      agent.stopTarget = null;
      if (now - trip.requestedAt > 6 * 60_000) {
        raiseAlert({ rule: 'emergency', severity: 'info', vehicle: st.def.id, title: `Parking trip abandoned - ${st.def.id}`, message: `${st.def.id} could not reach ${lot.name} within 6 minutes.`, throttleMs: 60_000 });
        this.endTrip(st);
      }
      return;
    }
    const d = ego.dir * (lot.accessS - ego.s);
    if (d < 3) {
      agent.stopTarget = null; // passed the entrance: loop round the block
      return;
    }
    const clear = this.entranceClear(w, lot, 24);
    agent.stopTarget = { edge: lot.accessEdge, s: lot.accessS - ego.dir * 8, hold: !clear && trip.waitedAtEntry < 8 };
    if (d < 16 && ego.v < 0.3) trip.waitedAtEntry += 0.1;
    if (d >= 4 && d <= 16 && ego.v < 4.5 && (clear || trip.waitedAtEntry >= 8) && !st.last?.pathBActive) {
      const occ = st.lotOccupancy.get(lot.id)!;
      // Other cars came and went since the last visit.
      for (const b of lotBays(lot.spec)) if (this.rng.chance(0.15)) {
        const k = `${b.row}${b.index}`;
        if (occ.has(k)) occ.delete(k);
        else occ.add(k);
      }
      const before = new Set(occ);
      const sess = startSession(lot, occ, { x: ego.viewX, y: ego.viewY, h: ego.viewH, v: ego.v }, this.rng);
      if (!sess) {
        raiseAlert({ rule: 'emergency', severity: 'info', vehicle: st.def.id, title: `Parking lot full - ${st.def.id}`, message: `${lot.name} has no free bay; ${st.def.id} continues driving.`, throttleMs: 60_000 });
        this.endTrip(st);
        return;
      }
      trip.bayKey = [...occ].find((k) => !before.has(k)) ?? null;
      trip.session = sess;
      agent.stopTarget = null;
      w.detachEgo();
      audit(SYSTEM, 'parking.session_start', `vehicle:${st.def.id}`, { lot: lot.name, bay: trip.bayKey, model: agent.model?.version ?? 'none' });
      broadcast('parking', { type: 'fleet', vehicles: this.parkingStatus() });
    }
    void s;
  }

  /** One 10 Hz step while the parking skill drives (replaces the driving stack for this tick). */
  private parkingTick(st: VState, s: Settings, now: number): TickResult {
    const trip = st.parking!;
    const sess = trip.session!;
    const agent = st.agent;
    const w = agent.world;
    const town = getTown();
    const e = town.edges[trip.lot.accessEdge];
    // Leave after the dwell time: plan the way back onto the street.
    if (sess.phase === 'parked' && sess.parkedFor >= s.parking.dwellSeconds && !sess.exitTarget) {
      const dir = (this.rng.chance(0.5) ? 1 : -1) as 1 | -1;
      const js = trip.lot.accessS + dir * 12;
      const jp = toWorld(town.nodes, e, js, laneLat(e, dir, 0));
      planExit(sess, { x: jp.x, y: jp.y, h: edgeHeading(e, dir) }, dir);
      sess.phase = 'exit';
      sess.phaseT = 0;
    }
    // Merge only into a gap in traffic.
    let trafficClear = true;
    if (sess.phase === 'exit') {
      const last = sess.path[sess.path.length - 1];
      const remaining = Math.hypot(last.x - sess.car.x, last.y - sess.car.y);
      if (remaining < 9 && !this.entranceClear(w, trip.lot, 28) && trip.waitedToExit < 15) {
        trafficClear = false;
        trip.waitedToExit += 0.1;
      }
    }
    const { tk, frame } = agent.lotDrive(sess, 0.1, s, trafficClear);
    const c = sess.car;
    const centre = lotToWorld(trip.lot, c.x + CAR.axleToCenter * Math.cos(c.h), c.y + CAR.axleToCenter * Math.sin(c.h), c.h);
    w.setExternalPose(centre.x, centre.y, centre.h, tk.v);
    w.step(0.1, 0);
    const r = agent.parkingFrame(sess, tk, frame, s, this.gate, now);
    if (tk.collision && !trip.alerted) {
      trip.alerted = true;
      st.parkingStats.collisions++;
      raiseAlert({ rule: 'collision', severity: 'critical', vehicle: st.def.id, title: `Parking collision - ${st.def.id}`, message: `AI driver ${agent.model?.version ?? ''} touched an obstacle while parking in ${trip.lot.name} (bay ${trip.bayKey}).`, dedupKey: `parkcollision:${st.def.id}:${now}` });
      sess.phase = 'parked';
      sess.phaseT = 0;
      sess.assisted = true;
    }
    if (sess.phase === 'parked' && !trip.counted) {
      trip.counted = true;
      if (sess.result === 'parked' && !tk.collision) st.parkingStats.parked++;
      else if (sess.result === 'failed') {
        st.parkingStats.failed++;
        raiseAlert({ rule: 'emergency', severity: 'warning', vehicle: st.def.id, title: `Parking needs assistance - ${st.def.id}`, message: `AI driver ${agent.model?.version ?? ''} could not finish parking in ${trip.lot.name}; the remote operator took over.`, throttleMs: 60_000 });
      }
      broadcast('parking', { type: 'fleet', vehicles: this.parkingStatus() });
    }
    if (tk.finished) {
      st.parkingStats.ultrasonicStops += sess.ultrasonicStops;
      // Back on the street where the exit path ended.
      const { ux, uy } = edgeAxisVectors(e);
      const a = town.nodes[e.a];
      const sOnEdge = (centre.x - a.x) * ux + (centre.y - a.y) * uy;
      w.rejoinRoad(e.id, sess.exitDir, sOnEdge, Math.max(1, Math.abs(tk.v)));
      this.endTrip(st);
    }
    return r;
  }

  isOnline(vid: string): boolean {
    return !this.effectiveFaults(vid).offline;
  }

  // ---- Main loop -----------------------------------------------------------------
  private tick(): void {
    const now = Date.now();
    const s = getSettings();
    const light = this.lightAt(now, s);
    const latest = latestMap().version;
    for (const st of this.states.values()) {
      const agent = st.agent;
      const w = agent.world;
      w.env = this.envFor(st, light, now, s);
      w.spawn.difficulty = s.scenario.difficulty;
      w.spawn.randomEncounters = s.scenario.randomEncounters;
      agent.faults = this.effectiveFaults(st.def.id);
      agent.latestMapVersion = latest;
      const modelVersion = this.canary && this.canary.vehicle === st.def.id ? this.canary.version : st.installedModel;
      agent.model = activeModel(modelVersion);
      agent.shadow = this.shadowVersion ? activeModel(this.shadowVersion) : null;
      // Code assist: the rule-based driver is at the controls; otherwise the AI driver network.
      agent.driver = s.driving.codeAssist ? 'instructor' : 'model';
      if (!st.parking && s.parking.autoPark && now >= st.nextAutoParkAt && !st.scenario && !agent.faults.offline && !agent.faults.aiModelOff) {
        try {
          this.requestParking(st.def.id, { name: 'auto-park schedule', role: 'system' });
        } catch {
          st.nextAutoParkAt = now + 60_000;
        }
      }
      this.parkingPrepare(st, s, now);
      const r = st.parking?.session ? this.parkingTick(st, s, now) : agent.tick(0.1, s, this.gate, now);
      st.last = r;
      this.afterTick(st, r, now, s);
    }
    const subs = sceneSubscriptions();
    for (const vid of subs) {
      const st = this.states.get(vid);
      if (st?.last) sendScene(vid, this.scene(st));
    }
    if (now - this.lastStatusAt >= 500) {
      this.lastStatusAt = now;
      broadcast('fleet-status', { vehicles: this.status(), simTime: this.simTimeOfDay(now), eps: metrics.eventsPerSecond(), at: now });
    }
  }

  private afterTick(st: VState, r: TickResult, now: number, s: Settings): void {
    const vid = st.def.id;
    const agent = st.agent;
    const modelVersion = agent.model?.version ?? 'none';
    // ---- Outcomes and alerts -----------------------------------------------------
    if (r.pathBOnset) {
      st.pathBCount++;
      metrics.onPathB();
      const tgt = r.perception.pathBTarget;
      const cls = tgt?.actor?.cls;
      const why = r.pathBTtc !== null && r.pathBTtc < s.pathBTtcS ? `TTC ${r.pathBTtc.toFixed(1)} s` : `only ${Math.max(0, tgt?.gap ?? 0).toFixed(1)} m ahead`;
      raiseAlert({
        rule: 'pathB',
        severity: 'warning',
        vehicle: vid,
        title: `Path B emergency brake - ${vid}`,
        message: `Independent Safety Monitor braked for ${cls ? CLASS_PROPS[cls].label.toLowerCase() : 'an obstacle'} (${why}); AI said "${r.aiAction ?? 'n/a'}".`,
        throttleMs: 30_000,
      });
    }
    if (r.decision === 'EMERGENCY' && st.lastTickDecision !== 'EMERGENCY') {
      raiseAlert({ rule: 'emergency', severity: 'warning', vehicle: vid, title: `EMERGENCY decision - ${vid}`, message: r.decisionReason, throttleMs: 30_000 });
    }
    st.lastTickDecision = r.decision;
    if (r.takeover && !st.prevTakeover) metrics.onTakeover();
    st.prevTakeover = !!r.takeover;
    if (r.controls.horn && !st.prevHorn) metrics.onHorn();
    st.prevHorn = r.controls.horn;
    for (const ev of r.worldEvents) {
      if (ev.type === 'collision') {
        st.collisions++;
        metrics.onCollision();
        raiseAlert({ rule: 'collision', severity: 'critical', vehicle: vid, title: `Collision - ${vid}`, message: `Simulated collision with ${CLASS_PROPS[ev.cls].label.toLowerCase()} at ${ev.speedKmh.toFixed(0)} km/h.`, dedupKey: `collision:${vid}:${now}` });
      } else if (ev.type === 'near_miss') metrics.onNearMiss();
      else if (ev.type === 'departure') {
        raiseAlert({ rule: 'collision', severity: 'warning', vehicle: vid, title: `Lane departure - ${vid}`, message: `The AI driver put a wheel on the kerb at ${ev.speedKmh.toFixed(0)} km/h on ${agent.world.edge.name}; the safety operator steered it back into the lane.`, dedupKey: `departure:${vid}`, throttleMs: 60_000 });
      } else {
        metrics.onContact();
        raiseAlert({ rule: 'collision', severity: 'warning', vehicle: vid, title: `Other-party contact - ${vid}`, message: `A ${CLASS_PROPS[ev.cls].label.toLowerCase()} cut in / ran into ${vid} with no time to react (< 0.5 s in path). Logged separately from AV collisions.`, dedupKey: `contact:${vid}`, throttleMs: 60_000 });
      }
    }
    for (const e of r.encounters) metrics.onEncounter(e);

    // ---- Driving logs (clean frames only; parking frames are not driving-model data) ---
    const rows = st.parking?.session ? [] : this.collector.consume(vid, r, agent.world.t, modelVersion, agent.world.env);
    if (rows.length) {
      insLogs(rows, now);
      const hard = rows.filter((x) => x.hard_case).length;
      if (hard) metrics.onHardCases(hard);
      this.hooks.onLogs?.(rows);
    }
    this.hooks.onTick?.(vid, r);

    // ---- AI driver training data (DAgger): what the network saw + what the instructor would do
    const c = r.control;
    const noFaults = !Object.values(agent.faults).some((v) => (typeof v === 'number' ? v > 0 : v));
    if (c && c.out && c.driver === 'ai' && noFaults && r.validationOk && agent.world.ego.incidentTimer <= 0 && now - st.lastCtrlLogAt >= 500) {
      st.lastCtrlLogAt = now;
      const t = c.teacher;
      const labels = {
        steer: r4(t.steer),
        accel: r4(t.accel),
        gear: ['D', 'R', 'P'].indexOf(t.gear),
        move: t.move === 1 ? 0 : t.move === 0 ? 1 : 2,
        light: t.light,
        sign: t.sign,
        lane: r4(t.laneOffset),
        // Trajectory heads keep their own predictions (no future is known live).
        traj: c.out.traj.flatMap((p) => [r4(p.x / 40), r4(p.y / 10)]),
        obj: c.out.objects.flatMap((o) => o.flatMap((p) => [r4(p.x / 15), r4(p.y / 15)])),
      };
      insCtrl.run(now, vid, modelVersion, JSON.stringify(c.x.map(r4)), JSON.stringify(labels), st.parking?.session ? 1 : 0);
    }

    // ---- Telemetry emission (1-5 events per second) ---------------------------------
    const changed = r.decision !== st.lastEmittedDecision || r.pathBOnset;
    const due = now - st.lastEmitAt >= st.interval || (changed && now - st.lastEmitAt >= 200);
    if (due && r.record) {
      st.lastEmitAt = now;
      st.interval = 200 + this.rng.next() * 800;
      agent.seq++;
      if (agent.faults.offline) return; // comms loss: the event never arrives
      this.emit(st, { ...r.record, event_id: liveEventId(vid, agent.seq), features: undefined }, r, now, s);
      if (agent.faults.injectDuplicates && this.rng.chance(0.35) && st.lastRecord) this.emit(st, { ...st.lastRecord }, r, now, s, true);
    }
  }

  private emit(st: VState, rec: Record<string, any>, r: TickResult, now: number, s: Settings, duplicate = false): void {
    const vid = st.def.id;
    const outcome = this.gate.check(rec, { mode: 'live', receivedAt: now, latencyBudgetMs: s.latencyBudgetMs, clockSkewBudgetMs: s.clockSkewBudgetMs });
    if (!duplicate) {
      const seq = Number(String(rec.event_id).split('-')[1]);
      const gap = this.gate.checkSequenceGap(vid, seq);
      if (gap) outcome.failures.push(gap);
    }
    const { event, failures } = persistGated(rec, outcome, 'live', now);
    event.features = r.features;
    st.lastEmittedDecision = r.decision;
    st.lastEventAt = now;
    st.lastValidation = outcome.status;
    st.emitTimes.push(now);
    if (st.emitTimes.length > 60) st.emitTimes.shift();
    if (!duplicate) st.lastRecord = rec;
    metrics.onEvent({ ...event, features: outcome.status === 'pass' || outcome.status === 'corrected' ? r.features : null }, failures.map((f) => f.dimension));
    broadcast('events', { ...event, failures: failures.map((f) => ({ dimension: f.dimension, rule: f.rule, action: f.action, reason: f.reason })) });
    if (failures.length) broadcast('quality', { type: 'failures', failures });
    if (failures.some((f) => f.rule === 'unknown_vehicle')) {
      raiseAlert({ rule: 'unknownVehicle', severity: 'warning', vehicle: vid, title: 'Unknown vehicle ID in telemetry', message: `Records claiming to be from "${rec.vehicle_id}" (not in the fleet registry) are being investigated.`, dedupKey: 'unknownVehicle' });
    }
  }

  // ---- Snapshots for the dashboard ----------------------------------------------------
  status(): VehicleStatus[] {
    const now = Date.now();
    const s = getSettings();
    return [...this.states.values()].map((st) => {
      const a = st.agent;
      const w = a.world;
      const r = st.last;
      const { lat, lon } = a.latLon();
      const f = a.faults;
      const online = !f.offline && now - st.lastEventAt < s.offlineAfterS * 1000;
      const recent = st.emitTimes.filter((t) => now - t < 5000).length / 5;
      const activeFaults = (Object.keys(NO_FAULTS) as (keyof VehicleFaults)[]).filter((k) => (k === 'sensorLatencyMs' ? f[k] > 0 : f[k])).map((k) => (k === 'sensorLatencyMs' ? `${FAULT_LABELS[k]} +${f[k]} ms` : FAULT_LABELS[k]));
      const sensors = r?.sensors ?? { camera: 'ok', lidar: 'ok', radar: 'ok', gps: 'ok', map: 'ok' };
      return {
        id: st.def.id,
        name: st.def.name,
        district: st.def.district,
        online,
        lat,
        lon,
        heading: w.ego.viewH,
        speedKmh: Math.round(w.ego.v * 36) / 10,
        decision: r?.decision ?? 'PROCEED',
        aiAction: r?.aiAction ?? null,
        confidence: r?.confidence ?? null,
        ttc: r?.perception.candidate?.ttc ?? null,
        radarDistance: r?.perception.candidate ? Math.max(0, r.perception.candidate.gap) : null,
        pathB: !!r?.pathBActive,
        modelVersion: a.model?.version ?? 'none',
        mapVersion: f.outdatedMap ? BASE_MAP_VERSION : st.installedMap,
        zone: st.parking?.session ? 'Parking lot' : ZONE_LABELS[w.edge.zone],
        street: st.parking?.session ? st.parking.lot.name : w.edge.name,
        sensors,
        sensorDetail: r?.sensorDetail ?? { camera: '', lidar: '', radar: '', gps: '', map: '' },
        faults: activeFaults,
        lastEventAt: st.lastEventAt,
        eventsPerSec: recent,
        pipeline: r?.pipeline ?? (null as any),
        canary: this.canary?.vehicle === st.def.id,
        shadowVersion: this.shadowVersion,
        env: w.env,
        scenario: st.scenario?.label ?? null,
        collisions: st.collisions,
        pathBCount: st.pathBCount,
        parking: st.parking
          ? {
              phase: st.parking.session ? st.parking.session.phase : 'heading',
              lot: st.parking.lot.name,
              bay: st.parking.session ? `${st.parking.session.bay.row === 'left' ? 'L' : 'R'}${st.parking.session.bay.index + 1}` : '',
              maneuver: st.last?.controls.maneuver ?? '',
              goal: !st.parking.session,
            }
          : null,
      } as VehicleStatus;
    });
  }

  scene(st: VState): SceneSnapshot {
    const w = st.agent.world;
    const r = st.last!;
    const det = new Map(r.perception.detections.filter((d) => d.actor).map((d) => [d.actor!.id, d]));
    const pbId = r.perception.pathBTarget?.actor?.id;
    const aiId = r.perception.candidate?.actor?.id;
    const hx = Math.cos(w.ego.viewH);
    const hy = Math.sin(w.ego.viewH);
    const actors = w.actors
      .filter((a) => {
        const dx = a.viewX - w.ego.viewX;
        const dy = a.viewY - w.ego.viewY;
        return dx * dx + dy * dy < 140 * 140;
      })
      .map((a) => {
        const d = det.get(a.id);
        return {
          id: a.id,
          cls: a.cls,
          x: Math.round(a.viewX * 100) / 100,
          y: Math.round(a.viewY * 100) / 100,
          h: Math.round(a.viewH * 1000) / 1000,
          len: a.len,
          wid: a.wid,
          height: a.height,
          occluded: a.data.visT !== undefined && w.t - a.data.visT < 0.25 ? a.data.vis === 0 : false,
          cam: d ? Math.round(d.camConf * 100) / 100 : 0,
          lidar: d?.lidarPts ?? 0,
          radar: d ? Math.round(d.radar * 100) / 100 : 0,
          inPath: !!d?.inCorridor,
          pathBTarget: a.id === pbId,
          aiTarget: a.id === aiId,
          hit: a.hit,
          parked: a.behavior === 'parked' || a.behavior === 'double_parked',
          signal: w.actorSignal(a),
        };
      });
    const town = getTown();
    const lights = town.nodes
      .filter((n) => n.hasLight && Math.hypot(n.x - w.ego.x, n.y - w.ego.y) < 260)
      .map((n) => ({ node: n.id, x: lightState(n, w.t, 'x'), y: lightState(n, w.t, 'y'), cx: Math.ceil(lightCountdown(n, w.t, 'x')), cy: Math.ceil(lightCountdown(n, w.t, 'y')) }));
    const signs: SceneSnapshot['signs'] = [];
    for (const e of town.edges) {
      const a = town.nodes[e.a];
      const b = town.nodes[e.b];
      if (Math.hypot((a.x + b.x) / 2 - w.ego.viewX, (a.y + b.y) / 2 - w.ego.viewY) > 230) continue;
      for (const dir of [1, -1] as const) {
        const sg = w.speedSign(e.id, dir);
        const p = toWorld(town.nodes, e, sg.s, sg.lat);
        signs.push({ x: Math.round(p.x * 100) / 100, y: Math.round(p.y * 100) / 100, h: edgeHeading(e, dir) + Math.PI, value: sg.value, school: sg.school });
      }
    }
    const clutter = st.parking?.session ? [] : w.lastClutter.map((c) => ({ x: w.ego.viewX + c.fwd * hx - c.latRel * hy, y: w.ego.viewY + c.fwd * hy + c.latRel * hx }));
    const lotCars: { x: number; y: number; h: number }[] = [];
    for (const lot of townLots(town)) {
      if (Math.hypot(lot.ox - w.ego.viewX, lot.oy - w.ego.viewY) > 220) continue;
      const occ = st.lotOccupancy.get(lot.id);
      for (const b of lotBays(lot.spec)) {
        const k = `${b.row}${b.index}`;
        if (!occ?.has(k) || (st.parking?.lot.id === lot.id && st.parking.bayKey === k)) continue;
        const bx = parkedCarBox(lot.spec, b);
        const p = lotToWorld(lot, bx.cx, bx.cy, bx.h);
        lotCars.push({ x: Math.round(p.x * 100) / 100, y: Math.round(p.y * 100) / 100, h: Math.round(p.h * 1000) / 1000 });
      }
    }
    const sess = st.parking?.session;
    const parkingTarget = sess && (sess.phase === 'enter' || sess.phase === 'park') ? lotToWorld(sess.lot, sess.env.target.x, sess.env.target.y, sess.env.target.h) : null;
    return {
      vid: st.def.id,
      t: w.t,
      ego: { x: w.ego.viewX, y: w.ego.viewY, h: w.ego.viewH, v: w.ego.v, decision: r.decision, pathB: r.pathBActive, aiAction: r.aiAction, conf: r.confidence, brake: r.braking, controls: r.controls },
      actors,
      lights,
      clutter,
      env: w.env,
      roadworks: [...physicalRoadworks()],
      knownRoadworks: [...st.agent.map.roadworks],
      zone: sess ? 'Parking lot' : ZONE_LABELS[w.edge.zone],
      street: sess ? sess.lot.name : w.edge.name,
      speedLimit: sess ? 10 : st.agent.knownSpeedLimit(w.ego.edge),
      scenario: st.scenario?.label ?? null,
      lotCars,
      parkingTarget,
      signs,
      ai: this.aiView(st),
    };
  }

  /** What the AI driver sees and predicts, converted to world coordinates for the 3D view. */
  private aiView(st: VState): AiView | null {
    const c = st.last?.control;
    if (!c) return null;
    const ego = st.agent.world.ego;
    const cs = Math.cos(ego.viewH);
    const sn = Math.sin(ego.viewH);
    const toWorldPt = (p: { x: number; y: number }, ox = ego.viewX, oy = ego.viewY) => ({ x: Math.round((ox + p.x * cs - p.y * sn) * 100) / 100, y: Math.round((oy + p.x * sn + p.y * cs) * 100) / 100 });
    const o = c.out;
    const lk = o ? argmax(o.light) : 0;
    const sk = o ? argmax(o.sign) : 0;
    const mk = o ? argmax(o.move) : 1;
    return {
      driver: c.driver,
      traj: o ? [toWorldPt({ x: 0, y: 0 }), ...o.traj.map((p) => toWorldPt(p))] : [],
      objects: o ? c.tracked.map((t, k) => ({ id: t.id, kind: t.kind, x: t.wx, y: t.wy, pts: o.objects[k].map((p) => toWorldPt(p, t.wx, t.wy)) })) : [],
      lidar: c.lidar360.dist.map((d) => Math.round(d * 10) / 10),
      light: o && lk > 0 ? { state: LIGHT_CLASSES[lk], p: Math.round(o.light[lk] * 100) / 100 } : null,
      sign: o && sk > 0 ? { value: SIGN_VALUES[sk - 1], p: Math.round(o.sign[sk] * 100) / 100 } : null,
      laneOffset: o && !st.parking?.session ? Math.round(o.laneOffset * 100) / 100 : null,
      rememberedLimit: st.agent.rememberedLimit !== null ? Math.round(st.agent.rememberedLimit * 3.6) : null,
      gear: o ? GEARS[argmax(o.gear)] : 'P',
      laneDecision: o && mk !== 1 ? { move: LANE_MOVES[mk], p: Math.round(o.move[mk] * 100) / 100 } : null,
    };
  }

  counters(vid: string): { pathB: number; collisions: number; parkingCollisions: number } {
    const st = this.states.get(vid);
    return { pathB: st?.pathBCount ?? 0, collisions: st?.collisions ?? 0, parkingCollisions: st?.parkingStats.collisions ?? 0 };
  }

  lastTick(vid: string): TickResult | null {
    return this.states.get(vid)?.last ?? null;
  }

  // ---- Scenarios ----------------------------------------------------------------
  startScenario(id: string, vid: string, opts: { seed?: number | null }, actor: Actor, onRoadworks?: (edgeId: number) => void): string {
    const def = scenarioById(id);
    const st = this.states.get(vid);
    if (!def || !st) throw new Error('Unknown scenario or vehicle');
    const seed = opts.seed ?? getSettings().scenario.fixedSeed ?? Math.floor(Math.random() * 1e6);
    if (seed >= 900000 && seed < 1000000) throw new Error('Seeds 900000-999999 are reserved for the held-out test suite.');
    const rng = new Rng(seed);
    const town = getTown();
    const edges = town.edges.filter((e) => e.zone === def.zone);
    const e = edges[seed % edges.length];
    const w = st.agent.world;
    const limit = e.speedLimit / 3.6;
    w.teleport(e.id, 1, town.nodes[e.a].radius + 8, limit * 0.85);
    st.scenario = { id: def.id, label: def.label, until: Date.now() + 45_000, light: def.light, weather: def.weather };
    w.env = { light: def.light ?? w.env.light, weather: def.weather ?? w.env.weather };
    const scenarioId = `live:${def.id}:${seed}`;
    if (def.roadworks) onRoadworks?.(e.id);
    else spawnEncounter(w, def.encounter, rng, scenarioId, { distance: def.distance ?? 60 });
    audit(actor, 'scenario.start', `vehicle:${vid}`, { scenario: def.label, seed, street: e.name });
    broadcast('scenario', { vehicle: vid, scenario: def.label, seed, street: e.name });
    return `${def.label} started on ${vid} (${e.name}, seed ${seed})`;
  }

  randomEncounter(vid: string, actor: Actor): string {
    const st = this.states.get(vid);
    if (!st) throw new Error('Unknown vehicle');
    const kinds = ['jaywalk', 'child_occluded', 'dog', 'cat', 'debris', 'double_parked', 'cyclist', 'elderly', 'pothole'];
    const kind = this.rng.pick(kinds);
    const ok = spawnEncounter(st.agent.world, kind, this.rng, `live:random:${kind}`);
    audit(actor, 'scenario.random', `vehicle:${vid}`, { kind, spawned: ok });
    return ok ? `Spawned "${kind}" ahead of ${vid}` : `No room ahead of ${vid} right now - try again`;
  }

  /** Recreate all worlds from a fixed seed (repeatable runs). */
  reseed(seed: number, actor: Actor): void {
    this.worldSeed = seed;
    for (const [i, st] of [...this.states.values()].entries()) {
      const seq = st.agent.seq;
      if (st.parking) this.endTrip(st);
      st.agent = this.makeAgent(st.def, seed + i * 7919);
      st.agent.seq = seq;
      st.scenario = null;
      this.applyMap(st.def.id);
    }
    audit(actor, 'scenario.reseed', 'fleet', { seed });
  }
}

export const fleet = new Fleet();
