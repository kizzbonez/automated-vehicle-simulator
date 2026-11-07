// One simulated "world" around one autonomous vehicle (the ego). The live fleet
// runs five worlds (one per vehicle, each in its own district copy of the
// procedural town); evaluation, frame generation and RL run headless worlds.
//
// Responsibilities:
//   * ego and NPC motion along the road graph (lanes, traffic lights, IDM following)
//   * pedestrians (adult / child / elderly), pets, cyclists, local traffic, static hazards
//   * physically avoidable encounters: VRUs only step into the ego path when a
//     maximum-braking stop is still possible, so a collision means a safety failure
//   * sensor simulation (camera / LiDAR / radar) with per-class size, weak returns
//     for small objects, weather/light effects and ray-cast occlusion
//   * collision and near-miss detection

import { CLASS_PROPS, type LightCondition, type ObjectClass, type Weather } from '../../shared/constants';
import { Rng } from '../../shared/rng';
import {
  LANE_W,
  SIDEWALK_W,
  crosswalkPositions,
  edgeHalfWidth,
  edgeHeading,
  kerbLane,
  laneLat,
  lightCountdown,
  lightState,
  parkingLat,
  toWorld,
  type Town,
  type TownEdge,
} from '../../shared/town';

export const EGO_LEN = 4.5;
/** 360-degree scan resolution and the number of road users tracked for motion forecasting. */
export const SURROUND_SECTORS = 12;
export const TRACKED_SLOTS = 6;

export interface TrackedObject {
  id: number;
  kind: 'person' | 'animal' | 'twowheeler' | 'vehicle';
  /** Position and velocity in the ego frame (x forward, y left). */
  x: number;
  y: number;
  vx: number;
  vy: number;
  onRoad: boolean;
  dist: number;
  /** World position (for drawing the forecast). */
  wx: number;
  wy: number;
}
export const EGO_WID = 1.85;
/** Ego vehicle geometry for the steering model (kinematic bicycle). */
export const WHEELBASE = 2.7;
export const MAX_STEER = 0.6;
/** Road-wheel steering rate limit (rad/s), about 540 deg/s at the steering wheel. */
export const STEER_RATE = 0.65;
export const SENSOR_RANGE = 120;
export const NO_OBJECT_DIST = 150;

export interface Env {
  light: LightCondition;
  weather: Weather;
}

export function decelMax(env: Env): number {
  return env.weather === 'clear' ? 8 : 6.5;
}

/** Distance needed to stop with emergency braking, including system reaction time. */
export function stopDistance(v: number, env: Env, reaction = 0.45): number {
  return v * reaction + (v * v) / (2 * decelMax(env));
}

export type Behavior =
  | 'drive'
  | 'parked'
  | 'double_parked'
  | 'walk'
  | 'cross'
  | 'wait_hidden'
  | 'roam'
  | 'cat_wait'
  | 'static';

export interface Actor {
  id: number;
  cls: ObjectClass;
  edge: number;
  s: number;
  lat: number;
  vs: number;
  vlat: number;
  len: number;
  wid: number;
  height: number;
  behavior: Behavior;
  dir: 1 | -1;
  lane: number;
  targetSpeed: number;
  timer: number;
  data: Record<string, any>;
  // cached world pose (logical: lane line + street heading; used by sensors and physics)
  x: number;
  y: number;
  heading: number;
  // display pose (smooth arc through junctions; used by the 3D view and the map)
  viewX: number;
  viewY: number;
  viewH: number;
  // perception memory (each world has exactly one ego)
  track: number;
  prevLidar: number;
  prevRadar: number;
  // bookkeeping
  encounter: { start: number; responded: boolean; pathB: boolean; done: boolean } | null;
  nearMissLogged: boolean;
  hit: boolean;
  removeAt: number | null;
  scenario: string | null;
  stoppedFor: number;
}

export interface Ego {
  edge: number;
  dir: 1 | -1;
  s: number;
  lane: number;
  lat: number;
  targetLat: number;
  v: number;
  a: number;
  nextEdge: number;
  nextDir: 1 | -1;
  bypassId: number | null;
  bypassUntilS: number | null;
  blockedTime: number;
  /** Total time stuck behind the same blockage (not reset by bypass retries). */
  waitTotal: number;
  slowLeadTime: number;
  incidentTimer: number;
  odometer: number;
  x: number;
  y: number;
  heading: number;
  /** Display pose: follows a smooth arc through junctions instead of snapping 90 degrees. */
  viewX: number;
  viewY: number;
  viewH: number;
  /** Lane on the next street (chosen together with the next street, so the arc can aim at it). */
  nextLane: number;
  /** Lateral speed (m/s, canonical lat). */
  latVel: number;
  /** Heading relative to the lane / junction arc being followed (rad, + = left). */
  psi: number;
  /** Actual road-wheel steering angle (rad, + = left). */
  steer: number;
  /** On the kerb (lane-departure event already raised). */
  offRoad: boolean;
  /** Where we came from, to finish the junction arc after switching streets. */
  prevTurn: { edge: number; dir: 1 | -1; lat: number } | null;
}

export interface SpawnConfig {
  enabled: boolean;
  traffic: number;
  pedestrians: number;
  animals: number;
  statics: number;
  parked: number;
  randomEncounters: boolean;
  /** 0..1: encounter rate and how late VRUs dare to step out. */
  difficulty: number;
  occlusions: boolean;
}

export const DEFAULT_SPAWN: SpawnConfig = {
  enabled: true,
  traffic: 1,
  pedestrians: 1,
  animals: 1,
  statics: 1,
  parked: 1,
  randomEncounters: true,
  difficulty: 0.5,
  occlusions: true,
};

export interface WorldEvent {
  /** collision = AV hit something that was in its path >= 0.5 s; contact = other party cut in / ran into the AV; departure = the AV drove onto the kerb. */
  type: 'collision' | 'near_miss' | 'contact' | 'departure';
  actorId: number;
  cls: ObjectClass;
  speedKmh: number;
  gap: number;
}

export interface SensorConfig {
  cameraFactor: number;
  lidarOn: boolean;
  radarOn: boolean;
}

export interface Detection {
  actor: Actor | null;
  cls: ObjectClass | null;
  fwd: number;
  latRel: number;
  gap: number;
  inCorridor: boolean;
  camConf: number;
  camClass: ObjectClass | null;
  lidarPts: number;
  radar: number;
  size: number;
  closing: number;
  ttc: number | null;
  visibleFrac: number;
  persist: number;
  confirmed: boolean;
  isVehicle: boolean;
  /** In the path only because the route turns (measured along the next street). */
  viaTurn?: boolean;
}

export interface Hazard {
  actor: Actor;
  gap: number;
  closing: number;
  ttc: number | null;
  visibleFrac: number;
  /** Some sensor currently has (or recently had) evidence of it, i.e. it is knowable. */
  detected: boolean;
}

export interface Perception {
  detections: Detection[];
  clutter: Detection[];
  /** Candidate the AI reasons about (nearest tracked object in the corridor, else nearest return). */
  candidate: Detection | null;
  /** Nearest confirmed return in the corridor (class-agnostic, used by Path B). */
  pathBTarget: Detection | null;
  /** Nearest tracked vehicle in the lane (used by adaptive cruise). */
  lead: Detection | null;
  objectCount: number;
  occluderNear: boolean;
  /** Ground truth: nearest real hazard in the path (may be occluded). */
  truth: Hazard | null;
}

const MOVING_CLASSES_TRAFFIC: ObjectClass[] = ['car', 'car', 'car', 'jeepney', 'jeepney', 'tricycle', 'motorcycle', 'motorcycle', 'bus', 'cyclist'];

export interface WorldOptions {
  town: Town;
  seed: number;
  spawn?: Partial<SpawnConfig>;
  env?: Env;
  roadworks?: () => Set<number>;
  closures?: () => Set<number>;
  /** Posted speed limits that differ from the town defaults (km/h by street). */
  speedLimits?: () => Record<number, number>;
  start?: { edge: number; dir: 1 | -1; s: number; lane?: number; v?: number };
}

export class World {
  town: Town;
  rng: Rng;
  t = 0;
  env: Env;
  ego: Ego;
  actors: Actor[] = [];
  spawn: SpawnConfig;
  events: WorldEvent[] = [];
  private nextId = 1;
  private spawnTimer = 0;
  private encounterTimer = 5;
  private populated = new Map<number, number[]>();
  private roadworksPlaced = new Map<number, number[]>();
  private roadworksFn: () => Set<number>;
  private closuresFn: () => Set<number>;
  private speedLimitsFn: () => Record<number, number>;
  /** Scripted scenario hooks executed every step. */
  scripts: ((w: World, dt: number) => boolean)[] = [];
  lastClutter: Detection[] = [];
  /** Ego pose set from outside (parking session): skip lane motion and road contact checks. */
  egoExternal = false;
  /** Street the ego is trying to reach (greedy routing at junctions), e.g. a parking lot entrance. */
  goalEdge: number | null = null;
  collisions = 0;
  nearMisses = 0;
  contacts = 0;

  constructor(opts: WorldOptions) {
    this.town = opts.town;
    this.rng = new Rng(opts.seed);
    this.spawn = { ...DEFAULT_SPAWN, ...(opts.spawn ?? {}) };
    this.env = opts.env ?? { light: 'day', weather: 'clear' };
    this.roadworksFn = opts.roadworks ?? (() => new Set<number>());
    this.closuresFn = opts.closures ?? (() => new Set<number>());
    this.speedLimitsFn = opts.speedLimits ?? (() => ({}));
    const start = opts.start ?? this.randomStart();
    const e = this.town.edges[start.edge];
    const lane = Math.min(start.lane ?? 0, e.lanes - 1);
    this.ego = {
      edge: start.edge,
      dir: start.dir,
      s: start.s,
      lane,
      lat: laneLat(e, start.dir, lane),
      targetLat: laneLat(e, start.dir, lane),
      v: start.v ?? 0,
      a: 0,
      nextEdge: start.edge,
      nextDir: start.dir,
      bypassId: null,
      bypassUntilS: null,
      blockedTime: 0,
      waitTotal: 0,
      slowLeadTime: 0,
      incidentTimer: 0,
      odometer: 0,
      x: 0,
      y: 0,
      heading: 0,
      viewX: 0,
      viewY: 0,
      viewH: 0,
      nextLane: 0,
      latVel: 0,
      psi: 0,
      steer: 0,
      offRoad: false,
      prevTurn: null,
    };
    const nxt = this.chooseNextEgo(start.edge, start.dir);
    this.ego.nextEdge = nxt.edge;
    this.ego.nextDir = nxt.dir;
    this.ego.nextLane = this.pickNextLane(nxt.edge);
    this.updateEgoPose();
    if (this.spawn.enabled) {
      this.populateEdge(this.ego.edge);
      this.populateEdge(this.ego.nextEdge);
    }
  }

  private randomStart(): { edge: number; dir: 1 | -1; s: number; lane?: number; v?: number } {
    const candidates = this.town.edges.filter((e) => e.zone !== 'highway');
    const e = this.rng.pick(candidates);
    const dir = (this.rng.chance(0.5) ? 1 : -1) as 1 | -1;
    return { edge: e.id, dir, s: dir === 1 ? 25 : e.length - 25, v: 0 };
  }

  // ------------------------------------------------------------------------
  // Geometry
  // ------------------------------------------------------------------------
  get edge(): TownEdge {
    return this.town.edges[this.ego.edge];
  }

  /** Lane to use on the next street: usually keep the lane, sometimes pick another one. */
  private pickNextLane(edgeId: number): number {
    const ne = this.town.edges[edgeId];
    if (ne.lanes > 1 && this.rng.chance(0.3)) return this.rng.int(0, ne.lanes - 1);
    return Math.min(this.ego ? this.ego.lane : 0, ne.lanes - 1);
  }

  /**
   * Junction the ego is driving through: the arc from the lane it came from to the lane
   * it goes to. The car's logical position still runs to the junction centre and then
   * continues on the next street; its physical pose is measured relative to this arc.
   */
  private egoZone(): EgoZone | null {
    const ego = this.ego;
    const e = this.edge;
    const toNode = ego.dir === 1 ? e.length - ego.s : ego.s;
    const ahead = this.town.nodes[ego.dir === 1 ? e.b : e.a];
    const Rah = ahead.radius + 3;
    if (toNode < Rah && ego.nextEdge !== ego.edge) return this.zoneAt({ edge: ego.edge, dir: ego.dir, lat: ego.targetLat }, this.nextLaneRef(), Rah, Rah - toNode);
    if (ego.prevTurn) {
      const into = ego.dir === 1 ? ego.s : e.length - ego.s;
      const behind = this.town.nodes[ego.dir === 1 ? e.a : e.b];
      const Rbh = behind.radius + 3;
      if (into < Rbh) return this.zoneAt(ego.prevTurn, { edge: ego.edge, dir: ego.dir, lat: ego.targetLat }, Rbh, Rbh + into);
    }
    return null;
  }

  /** The lane the ego will follow on the next street. */
  private nextLaneRef(): LaneRef {
    const ne = this.town.edges[this.ego.nextEdge];
    return { edge: this.ego.nextEdge, dir: this.ego.nextDir, lat: laneLat(ne, this.ego.nextDir, Math.min(this.ego.nextLane, ne.lanes - 1)) };
  }

  private arcCache = new Map<string, Arc>();

  private arcFor(from: LaneRef, to: LaneRef, R: number): Arc {
    const key = `${from.edge}:${from.dir}:${from.lat.toFixed(2)}>${to.edge}:${to.dir}:${to.lat.toFixed(2)}@${R}`;
    let arc = this.arcCache.get(key);
    if (!arc) {
      arc = makeArc(junctionCurve(this.town, from, to, R), R);
      if (this.arcCache.size > 200) this.arcCache.clear();
      this.arcCache.set(key, arc);
    }
    return arc;
  }

  private zoneAt(from: LaneRef, to: LaneRef, R: number, z: number): EgoZone {
    const arc = this.arcFor(from, to, R);
    const sigma = Math.max(0, Math.min(arc.len, (z / (2 * R)) * arc.len));
    return { arc, sigma, u: arcU(arc, sigma), to };
  }

  /** Physical pose of the car: lane frame on straight streets, arc frame inside junctions. */
  updateEgoPose(): void {
    const ego = this.ego;
    const e = this.edge;
    const p = toWorld(this.town.nodes, e, ego.s, ego.lat);
    ego.x = p.x;
    ego.y = p.y;
    ego.heading = edgeHeading(e, ego.dir);
    const zone = this.egoZone();
    if (zone) {
      const q = arcPose(zone.arc, zone.u);
      const d = ego.dir * (ego.lat - ego.targetLat);
      ego.viewX = q.x - Math.sin(q.h) * d;
      ego.viewY = q.y + Math.cos(q.h) * d;
      ego.viewH = q.h + ego.psi;
    } else {
      ego.prevTurn = null;
      ego.viewX = p.x;
      ego.viewY = p.y;
      ego.viewH = ego.heading + ego.psi;
    }
  }

  /**
   * Point on the reference path - the centre of the lane being followed, through the
   * next junction - `ahead` metres in front of the car (what a navigation display shows).
   */
  refPoint(ahead: number): { x: number; y: number } {
    const ego = this.ego;
    const zone = this.egoZone();
    let rest: number;
    let after: LaneRef;
    let R: number;
    if (zone) {
      const sig = zone.sigma + ahead;
      if (sig <= zone.arc.len) return arcPose(zone.arc, arcU(zone.arc, sig));
      rest = sig - zone.arc.len;
      after = zone.to;
      R = zone.arc.R;
    } else {
      const e = this.edge;
      const toNode = ego.dir === 1 ? e.length - ego.s : ego.s;
      const Rah = this.town.nodes[ego.dir === 1 ? e.b : e.a].radius + 3;
      const toZone = toNode - Rah;
      if (ego.nextEdge === ego.edge || ahead <= toZone) return toWorld(this.town.nodes, e, ego.s + ego.dir * ahead, ego.targetLat);
      after = this.nextLaneRef();
      const arc = this.arcFor({ edge: ego.edge, dir: ego.dir, lat: ego.targetLat }, after, Rah);
      const sig = ahead - toZone;
      if (sig <= arc.len) return arcPose(arc, arcU(arc, sig));
      rest = sig - arc.len;
      R = Rah;
    }
    const ae = this.town.edges[after.edge];
    return toWorld(this.town.nodes, ae, after.dir === 1 ? R + rest : ae.length - R - rest, after.lat);
  }

  /** Lateral offsets (m, + = left) of the reference path at the given distances, in the car frame. */
  previewOffsets(dists: number[]): number[] {
    const ego = this.ego;
    const c = Math.cos(ego.viewH);
    const sn = Math.sin(ego.viewH);
    return dists.map((d) => {
      const p = this.refPoint(d);
      return -(p.x - ego.viewX) * sn + (p.y - ego.viewY) * c;
    });
  }

  /**
   * The driving instructor's steering (pure pursuit on the reference path, limited to a
   * comfortable lateral acceleration). It produces training labels for the AI driver; it
   * steers the car only when the simulation explicitly runs the instructor as the driver.
   */
  teacherSteer(): number {
    const ego = this.ego;
    const ld = Math.max(4.5, Math.min(16, 3 + 0.5 * ego.v));
    const p = this.refPoint(ld);
    const c = Math.cos(ego.viewH);
    const sn = Math.sin(ego.viewH);
    const lx = (p.x - ego.viewX) * c + (p.y - ego.viewY) * sn;
    const ly = -(p.x - ego.viewX) * sn + (p.y - ego.viewY) * c;
    const alpha = Math.atan2(ly, Math.max(0.5, lx));
    const delta = Math.atan2(2 * WHEELBASE * Math.sin(alpha), ld);
    const lim = Math.min(MAX_STEER, Math.atan((3.5 * WHEELBASE) / Math.max(1, ego.v * ego.v)));
    return Math.max(-lim, Math.min(lim, delta));
  }

  /** Display pose of other traffic through a junction (scripted NPCs follow the arc exactly). */
  private junctionPose(from: LaneRef, to: LaneRef, d: number, R: number) {
    if (from.edge === to.edge) return null;
    return bezierPose(junctionCurve(this.town, from, to, R), Math.max(0, Math.min(1, d / (2 * R))));
  }

  /** Lateral offset (m, + = left of travel) from the centre of the lane being followed. */
  laneOffset(): number {
    return this.ego.dir * (this.ego.lat - this.ego.targetLat);
  }

  private updateActorPose(a: Actor): void {
    const e = this.town.edges[a.edge];
    const p = toWorld(this.town.nodes, e, a.s, a.lat);
    a.x = p.x;
    a.y = p.y;
    if (a.behavior === 'drive' || a.behavior === 'parked' || a.behavior === 'double_parked') a.heading = edgeHeading(e, a.dir);
    else if (Math.abs(a.vs) + Math.abs(a.vlat) > 0.05) {
      const { ux, uy, lx, ly } = e.axis === 'x' ? { ux: 1, uy: 0, lx: 0, ly: 1 } : { ux: 0, uy: 1, lx: -1, ly: 0 };
      a.heading = Math.atan2(uy * a.vs + ly * a.vlat, ux * a.vs + lx * a.vlat);
    }
    let view: { x: number; y: number; h: number } | null = null;
    if (a.behavior === 'drive') {
      const toNode = a.dir === 1 ? e.length - a.s : a.s;
      const ahead = this.town.nodes[a.dir === 1 ? e.b : e.a];
      const Rah = ahead.radius + 3;
      const pn = a.data.pendingNext as { edge: number; dir: 1 | -1 } | null;
      if (pn && toNode < Rah && pn.edge !== a.edge) {
        const ne = this.town.edges[pn.edge];
        view = this.junctionPose({ edge: a.edge, dir: a.dir, lat: a.lat }, { edge: pn.edge, dir: pn.dir, lat: laneLat(ne, pn.dir, Math.min(a.lane, ne.lanes - 1)) + (a.cls === 'cyclist' ? -pn.dir * 1.0 : 0) }, Rah - toNode, Rah);
      } else if (a.data.prevTurn) {
        const into = a.dir === 1 ? a.s : e.length - a.s;
        const behind = this.town.nodes[a.dir === 1 ? e.a : e.b];
        const Rbh = behind.radius + 3;
        if (into < Rbh) view = this.junctionPose(a.data.prevTurn, { edge: a.edge, dir: a.dir, lat: a.lat }, Rbh + into, Rbh);
        else a.data.prevTurn = null;
      }
    }
    a.viewX = view?.x ?? a.x;
    a.viewY = view?.y ?? a.y;
    a.viewH = view?.h ?? a.heading;
  }

  /** Position of a world point in the ego frame (fwd along heading, latRel to the left). */
  rel(x: number, y: number): { fwd: number; latRel: number } {
    const hx = Math.cos(this.ego.heading);
    const hy = Math.sin(this.ego.heading);
    const dx = x - this.ego.x;
    const dy = y - this.ego.y;
    return { fwd: dx * hx + dy * hy, latRel: -dx * hy + dy * hx };
  }

  /** Half extents of an actor in the ego frame. */
  extents(a: Actor): { longHalf: number; latHalf: number } {
    const isPerson = CLASS_PROPS[a.cls].group === 'person' || CLASS_PROPS[a.cls].group === 'animal';
    if (isPerson) {
      const r = Math.max(a.len, a.wid) / 2;
      return { longHalf: r, latHalf: r };
    }
    const aligned = this.town.edges[a.edge].axis === this.edge.axis;
    return aligned ? { longHalf: a.len / 2, latHalf: a.wid / 2 } : { longHalf: a.wid / 2, latHalf: a.len / 2 };
  }

  /** Distance the ego's path runs straight ahead (beyond it the ego turns). */
  pathLength(): number {
    const e = this.edge;
    const remaining = this.ego.dir === 1 ? e.length - this.ego.s : this.ego.s;
    const nxt = this.town.edges[this.ego.nextEdge];
    if (nxt.axis === e.axis && this.ego.nextEdge !== this.ego.edge) return remaining + nxt.length;
    return remaining + 4;
  }

  egoSpeedLimit(edgeId = this.ego.edge): number {
    return this.town.edges[edgeId].speedLimit;
  }

  /** Move the ego to a new street (live scenarios) and clear the surroundings. */
  teleport(edgeId: number, dir: 1 | -1, s: number, v: number, lane?: number): void {
    const e = this.town.edges[edgeId];
    const ego = this.ego;
    ego.edge = edgeId;
    ego.dir = dir;
    ego.s = s;
    ego.lane = Math.min(lane ?? kerbLane(e), e.lanes - 1);
    ego.lat = laneLat(e, dir, ego.lane);
    ego.targetLat = ego.lat;
    ego.v = v;
    ego.a = 0;
    ego.bypassId = null;
    ego.bypassUntilS = null;
    ego.blockedTime = 0;
    ego.waitTotal = 0;
    ego.incidentTimer = 0;
    ego.psi = 0;
    ego.steer = 0;
    ego.offRoad = false;
    const nxt = this.chooseNextEgo(edgeId, dir);
    ego.nextEdge = nxt.edge;
    ego.nextDir = nxt.dir;
    ego.nextLane = this.pickNextLane(nxt.edge);
    ego.prevTurn = null;
    this.actors = [];
    this.populated.clear();
    this.roadworksPlaced.clear();
    this.updateEgoPose();
    if (this.spawn.enabled) {
      this.populateEdge(ego.edge);
      this.populateEdge(ego.nextEdge);
    }
    this.encounterTimer = 12;
  }

  /** Hand the ego to an outside controller (parking session); traffic no longer sees it on the street. */
  detachEgo(): void {
    this.egoExternal = true;
    this.ego.lat = 99;
    this.ego.targetLat = 99;
    this.ego.latVel = 0;
    this.ego.psi = 0;
    this.ego.steer = 0;
    this.ego.bypassId = null;
    this.ego.bypassUntilS = null;
  }

  /** World pose (car centre) of an externally controlled ego. */
  setExternalPose(x: number, y: number, h: number, v: number): void {
    const ego = this.ego;
    ego.x = ego.viewX = x;
    ego.y = ego.viewY = y;
    ego.heading = ego.viewH = h;
    ego.v = Math.abs(v);
  }

  /** Put the ego back on a street after leaving a parking lot (keeps the surrounding traffic). */
  rejoinRoad(edgeId: number, dir: 1 | -1, s: number, v: number): void {
    const e = this.town.edges[edgeId];
    const ego = this.ego;
    ego.edge = edgeId;
    ego.dir = dir;
    ego.s = Math.max(1, Math.min(e.length - 1, s));
    ego.lane = 0;
    ego.lat = laneLat(e, dir, 0);
    ego.targetLat = ego.lat;
    ego.v = v;
    ego.bypassId = null;
    ego.bypassUntilS = null;
    ego.blockedTime = 0;
    ego.waitTotal = 0;
    ego.prevTurn = null;
    ego.psi = 0;
    ego.steer = 0;
    ego.offRoad = false;
    const nxt = this.chooseNextEgo(edgeId, dir);
    ego.nextEdge = nxt.edge;
    ego.nextDir = nxt.dir;
    ego.nextLane = this.pickNextLane(nxt.edge);
    this.egoExternal = false;
    this.populateEdge(ego.edge);
    this.populateEdge(ego.nextEdge);
    this.updateEgoPose();
  }

  /** Ego route choice: random, unless it is heading for a goal street (shortest path). */
  chooseNextEgo(edgeId: number, dir: 1 | -1): { edge: number; dir: 1 | -1 } {
    if (this.goalEdge === null || this.goalEdge === edgeId) return this.chooseNext(edgeId, dir);
    const e = this.town.edges[edgeId];
    const nodeId = dir === 1 ? e.b : e.a;
    const node = this.town.nodes[nodeId];
    const closures = this.closuresFn();
    const options = node.edges.filter((id) => id !== edgeId && !closures.has(id));
    if (!options.length) return this.chooseNext(edgeId, dir);
    const dist = this.distancesTo(this.goalEdge, closures);
    let best = options[0];
    let bestD = Infinity;
    for (const id of options) {
      const oe = this.town.edges[id];
      const far = oe.a === nodeId ? oe.b : oe.a;
      const d = id === this.goalEdge ? 0 : this.edgeCost(oe) + (dist.get(far) ?? Infinity);
      if (d < bestD) {
        bestD = d;
        best = id;
      }
    }
    const ne = this.town.edges[best];
    return { edge: best, dir: ne.a === nodeId ? 1 : -1 };
  }

  /** Driving cost of a street for routing (the highway is avoided for short trips: no exits mid-way). */
  private edgeCost(e: TownEdge): number {
    return e.length + (e.zone === 'highway' ? 120 : 0);
  }

  private routeCache: { goal: number; closures: string; dist: Map<number, number> } | null = null;

  /** Dijkstra from both ends of the goal street to every junction. */
  private distancesTo(goalEdge: number, closures: Set<number>): Map<number, number> {
    const key = [...closures].sort((a, b) => a - b).join(',');
    if (this.routeCache && this.routeCache.goal === goalEdge && this.routeCache.closures === key) return this.routeCache.dist;
    const g = this.town.edges[goalEdge];
    const dist = new Map<number, number>([
      [g.a, 0],
      [g.b, 0],
    ]);
    const queue: [number, number][] = [
      [g.a, 0],
      [g.b, 0],
    ];
    while (queue.length) {
      queue.sort((a, b) => a[1] - b[1]);
      const [n, d] = queue.shift()!;
      if (d > (dist.get(n) ?? Infinity)) continue;
      for (const id of this.town.nodes[n].edges) {
        if (closures.has(id)) continue;
        const ed = this.town.edges[id];
        const m = ed.a === n ? ed.b : ed.a;
        const nd = d + this.edgeCost(ed);
        if (nd < (dist.get(m) ?? Infinity)) {
          dist.set(m, nd);
          queue.push([m, nd]);
        }
      }
    }
    this.routeCache = { goal: goalEdge, closures: key, dist };
    return dist;
  }

  // ------------------------------------------------------------------------
  // Route choice
  // ------------------------------------------------------------------------
  chooseNext(edgeId: number, dir: 1 | -1): { edge: number; dir: 1 | -1 } {
    const e = this.town.edges[edgeId];
    const nodeId = dir === 1 ? e.b : e.a;
    const node = this.town.nodes[nodeId];
    const closures = this.closuresFn();
    let options = node.edges.filter((id) => id !== edgeId && !closures.has(id));
    // Prefer not to spend too long on the highway: it has no pedestrians.
    if (options.length > 1 && this.rng.chance(0.6)) {
      const nonHw = options.filter((id) => this.town.edges[id].zone !== 'highway');
      if (nonHw.length) options = nonHw;
    }
    if (!options.length) return { edge: edgeId, dir: (dir === 1 ? -1 : 1) as 1 | -1 };
    const pick = this.rng.pick(options);
    const ne = this.town.edges[pick];
    return { edge: pick, dir: ne.a === nodeId ? 1 : -1 };
  }

  // ------------------------------------------------------------------------
  // Actor creation
  // ------------------------------------------------------------------------
  addActor(partial: Partial<Actor> & { cls: ObjectClass; edge: number; s: number; lat: number; behavior: Behavior }): Actor {
    const p = CLASS_PROPS[partial.cls];
    const a: Actor = {
      id: this.nextId++,
      vs: 0,
      vlat: 0,
      len: p.len,
      wid: p.wid,
      height: p.height,
      dir: 1,
      lane: 0,
      targetSpeed: p.speed,
      timer: 0,
      data: {},
      x: 0,
      y: 0,
      heading: 0,
      viewX: 0,
      viewY: 0,
      viewH: 0,
      track: 0,
      prevLidar: 0,
      prevRadar: 0,
      encounter: null,
      nearMissLogged: false,
      hit: false,
      removeAt: null,
      scenario: null,
      stoppedFor: 0,
      ...partial,
    };
    this.updateActorPose(a);
    this.actors.push(a);
    return a;
  }

  removeActor(id: number): void {
    this.actors = this.actors.filter((a) => a.id !== id);
  }

  /** Edge position `dist` metres ahead of the ego along its route, or null. */
  pointAhead(dist: number): { edge: number; s: number; dir: 1 | -1 } | null {
    const e = this.edge;
    const remaining = this.ego.dir === 1 ? e.length - this.ego.s : this.ego.s;
    const endMargin = this.town.nodes[this.ego.dir === 1 ? e.b : e.a].radius + 4;
    if (dist < remaining - endMargin) return { edge: e.id, s: this.ego.s + this.ego.dir * dist, dir: this.ego.dir };
    const ne = this.town.edges[this.ego.nextEdge];
    const startMargin = this.town.nodes[this.ego.nextDir === 1 ? ne.a : ne.b].radius + 4;
    const d2 = dist - remaining;
    if (d2 < startMargin || d2 > ne.length - 15) return null;
    return { edge: ne.id, s: this.ego.nextDir === 1 ? d2 : ne.length - d2, dir: this.ego.nextDir };
  }

  /** Forward distance from the ego front bumper to canonical position s on its current edge (negative = behind). */
  egoGapTo(edgeId: number, s: number): number | null {
    if (edgeId === this.ego.edge) return this.ego.dir * (s - this.ego.s) - EGO_LEN / 2;
    if (edgeId === this.ego.nextEdge) {
      const e = this.edge;
      const remaining = this.ego.dir === 1 ? e.length - this.ego.s : this.ego.s;
      const ne = this.town.edges[edgeId];
      const into = this.ego.nextDir === 1 ? s : ne.length - s;
      return remaining + into - EGO_LEN / 2;
    }
    return null;
  }

  /**
   * Avoidability guard. A VRU may step into the ego lane only if the ego can
   * still stop with emergency braking. The margin shrinks with difficulty, so
   * high difficulty produces late, surprising (but avoidable) encounters.
   */
  canEnterEgoPath(edgeId: number, s: number): boolean {
    const gap = this.egoGapTo(edgeId, s);
    if (gap === null) return true;
    if (gap < -(EGO_LEN + 1.5)) return true; // the ego has fully passed this point
    if (this.ego.v < 0.5 && gap > -1) return true; // a stopped car lets people cross in front of it
    if (edgeId === this.ego.nextEdge && edgeId !== this.ego.edge && this.town.edges[edgeId].axis !== this.edge.axis) {
      // Around a corner: the ego will slow down to turn; still keep a margin.
      if (gap > 25) return true;
    }
    return gap > this.requiredGap();
  }

  /** Emergency stopping distance (wet-road assumption) plus a difficulty-dependent margin. */
  requiredGap(): number {
    const margin = 6 - 4 * this.spawn.difficulty;
    return stopDistance(this.ego.v, { ...this.env, weather: this.env.weather === 'clear' ? 'rain' : this.env.weather }, 0.6) + margin;
  }

  populateEdge(edgeId: number): void {
    if (this.populated.has(edgeId) || !this.spawn.enabled) return;
    const e = this.town.edges[edgeId];
    const ids: number[] = [];
    if (e.parking && this.spawn.parked > 0) {
      const density = (e.zone === 'market' ? 0.55 : e.zone === 'school' ? 0.4 : 0.3) * this.spawn.parked;
      const rStart = this.town.nodes[e.a].radius + 8;
      const rEnd = e.length - this.town.nodes[e.b].radius - 8;
      for (const dir of [1, -1] as const) {
        for (let s = rStart; s < rEnd; s += 7.5) {
          if (!this.rng.chance(density)) continue;
          const cls: ObjectClass = this.rng.weighted({ car: 6, jeepney: 2, tricycle: 2, bus: 0.4 });
          const p = CLASS_PROPS[cls];
          if (s + p.len > rEnd) continue;
          const a = this.addActor({ cls, edge: edgeId, s: s + p.len / 2, lat: parkingLat(e, dir), behavior: 'parked', dir });
          // Occasionally a parked car sticks out into the lane.
          if (this.spawn.statics > 0 && this.rng.chance(0.06 * this.spawn.statics)) a.lat += dir * 1.1; // towards the centre line
          ids.push(a.id);
          s += p.len;
        }
      }
    }
    if (this.spawn.statics > 0) {
      if (e.zone === 'residential' && this.rng.chance(0.35 * this.spawn.statics)) {
        const dir = this.rng.chance(0.5) ? 1 : -1;
        const a = this.addActor({ cls: 'pothole', edge: edgeId, s: this.rng.range(40, e.length - 40), lat: laneLat(e, dir, kerbLane(e)) + this.rng.range(-0.6, 0.6), behavior: 'static', dir });
        ids.push(a.id);
      }
      if (e.zone === 'highway' && this.rng.chance(0.3 * this.spawn.statics)) {
        const dir = this.rng.chance(0.5) ? 1 : -1;
        const a = this.addActor({ cls: 'debris', edge: edgeId, s: this.rng.range(40, e.length - 40), lat: laneLat(e, dir, this.rng.int(0, e.lanes - 1)), behavior: 'static', dir });
        ids.push(a.id);
      }
    }
    this.populated.set(edgeId, ids);
  }

  private placeRoadworks(edgeId: number): void {
    if (this.roadworksPlaced.has(edgeId)) return;
    const e = this.town.edges[edgeId];
    const ids: number[] = [];
    const s0 = e.length * 0.35;
    const len = 36;
    for (const dir of [1, -1] as const) {
      const lane = kerbLane(e);
      const startS = dir === 1 ? s0 : e.length - s0;
      const latC = laneLat(e, dir, lane);
      const b = this.addActor({ cls: 'barrier', edge: edgeId, s: startS, lat: latC, behavior: 'static', dir, scenario: 'roadworks' });
      b.data.roadworks = true;
      ids.push(b.id);
      for (let k = 1; k <= len / 4; k++) {
        const c = this.addActor({ cls: 'cone', edge: edgeId, s: startS + dir * k * 4, lat: latC + -dir * -(0.6 - 0.3 * Math.min(1, k / 2)), behavior: 'static', dir, scenario: 'roadworks' });
        c.data.roadworks = true;
        ids.push(c.id);
      }
      if (e.lanes === 1) break; // single-lane streets: works close only one direction
    }
    this.roadworksPlaced.set(edgeId, ids);
  }

  private syncRoadworks(): void {
    const rw = this.roadworksFn();
    for (const id of [this.ego.edge, this.ego.nextEdge]) if (rw.has(id)) this.placeRoadworks(id);
    for (const [edgeId, ids] of this.roadworksPlaced) {
      if (!rw.has(edgeId)) {
        const set = new Set(ids);
        this.actors = this.actors.filter((a) => !set.has(a.id));
        this.roadworksPlaced.delete(edgeId);
      }
    }
  }

  // ------------------------------------------------------------------------
  // Spawning
  // ------------------------------------------------------------------------
  private countNear(pred: (a: Actor) => boolean, radius = 160): number {
    let n = 0;
    for (const a of this.actors) {
      if (!pred(a)) continue;
      const dx = a.x - this.ego.x;
      const dy = a.y - this.ego.y;
      if (dx * dx + dy * dy < radius * radius) n++;
    }
    return n;
  }

  private spawnTick(): void {
    if (!this.spawn.enabled) return;
    const e = this.edge;
    const night = this.env.light === 'night';
    // Moving traffic
    const trafficTarget = Math.round((e.zone === 'highway' ? 7 : e.zone === 'arterial' ? 6 : e.zone === 'market' ? 4 : 3) * this.spawn.traffic * (night ? 0.6 : 1));
    if (this.countNear((a) => a.behavior === 'drive') < trafficTarget) this.spawnTraffic();
    // Pedestrians
    if (e.sidewalks && this.spawn.pedestrians > 0) {
      const base = e.zone === 'market' ? 14 : e.zone === 'school' ? 10 : e.zone === 'arterial' ? 6 : 5;
      const pedTarget = Math.round(base * this.spawn.pedestrians * (night ? 0.4 : 1));
      if (this.countNear((a) => CLASS_PROPS[a.cls].group === 'person', 130) < pedTarget) this.spawnPedestrian();
    }
    // Animals (more strays at night)
    if (this.spawn.animals > 0 && e.zone !== 'highway') {
      const animalTarget = Math.round((e.zone === 'residential' || e.zone === 'market' ? 2 : 1) * this.spawn.animals * (night ? 2 : 1));
      if (this.countNear((a) => CLASS_PROPS[a.cls].group === 'animal', 130) < animalTarget && this.rng.chance(0.25)) this.spawnAnimal();
    }
  }

  private spawnTraffic(): void {
    const e = this.edge;
    const sameDir = this.rng.chance(0.55);
    const cls = e.zone === 'highway' ? this.rng.weighted<ObjectClass>({ car: 6, bus: 2, jeepney: 1, motorcycle: 2 }) : this.rng.pick(MOVING_CLASSES_TRAFFIC);
    const p = CLASS_PROPS[cls];
    if (sameDir) {
      // Lead traffic appears far ahead or follows from behind (out of view).
      const ahead = this.rng.chance(0.6);
      const dist = ahead ? this.rng.range(95, 140) : -this.rng.range(50, 80);
      const pt = ahead ? this.pointAhead(dist) : { edge: e.id, s: this.ego.s + this.ego.dir * dist, dir: this.ego.dir };
      if (!pt || pt.s < 5 || pt.s > this.town.edges[pt.edge].length - 5) return;
      const pe = this.town.edges[pt.edge];
      const lane = cls === 'cyclist' || cls === 'tricycle' ? kerbLane(pe) : this.rng.int(0, pe.lanes - 1);
      if (this.laneOccupied(pt.edge, pt.dir, lane, pt.s, 14)) return;
      const lat = laneLat(pe, pt.dir, lane) + (cls === 'cyclist' ? -pt.dir * 1.0 : 0);
      const limit = pe.speedLimit / 3.6;
      const speed = Math.min(p.speed * this.rng.range(0.8, 1.15), limit);
      this.addActor({ cls, edge: pt.edge, s: pt.s, lat, behavior: 'drive', dir: pt.dir, lane, vs: pt.dir * speed, targetSpeed: speed, data: { nextStop: this.rng.range(15, 60) } });
    } else {
      const dir = (-this.ego.dir) as 1 | -1;
      const pt = this.pointAhead(this.rng.range(100, 140));
      if (!pt) return;
      const pe = this.town.edges[pt.edge];
      const odir = (pt.edge === this.ego.edge ? dir : -this.ego.nextDir) as 1 | -1;
      const lane = this.rng.int(0, pe.lanes - 1);
      if (this.laneOccupied(pt.edge, odir, lane, pt.s, 14)) return;
      const speed = Math.min(p.speed * this.rng.range(0.8, 1.1), pe.speedLimit / 3.6);
      this.addActor({ cls, edge: pt.edge, s: pt.s, lat: laneLat(pe, odir, lane), behavior: 'drive', dir: odir, lane, vs: odir * speed, targetSpeed: speed, data: { nextStop: this.rng.range(15, 60) } });
    }
  }

  private laneOccupied(edgeId: number, dir: number, lane: number, s: number, clearance: number): boolean {
    const e = this.town.edges[edgeId];
    const lat = laneLat(e, dir as 1 | -1, lane);
    for (const a of this.actors) {
      if (a.edge !== edgeId) continue;
      if (Math.abs(a.lat - lat) < 2 && Math.abs(a.s - s) < clearance) return true;
    }
    if (edgeId === this.ego.edge && Math.abs(this.ego.lat - lat) < 2 && Math.abs(this.ego.s - s) < clearance + 10) return true;
    return false;
  }

  private spawnPedestrian(): void {
    const pt = this.pointAhead(this.rng.range(25, 125));
    if (!pt) return;
    const e = this.town.edges[pt.edge];
    if (!e.sidewalks) return;
    const school = e.zone === 'school' && this.env.light !== 'night';
    const cls: ObjectClass = this.rng.weighted<ObjectClass>(
      school ? { pedestrian_child: 6, pedestrian_adult: 3, pedestrian_elderly: 1 } : { pedestrian_adult: 7, pedestrian_child: 1.5, pedestrian_elderly: 1.5 },
    );
    const side = this.rng.chance(0.5) ? 1 : -1;
    const lat = side * (edgeHalfWidth(e) + this.rng.range(0.6, SIDEWALK_W - 0.6));
    const speed = CLASS_PROPS[cls].speed * this.rng.range(0.85, 1.15);
    const walkDir = this.rng.chance(0.5) ? 1 : -1;
    this.addActor({ cls, edge: pt.edge, s: pt.s, lat, behavior: 'walk', vs: walkDir * speed, targetSpeed: speed, data: { side, jayRate: this.jaywalkRate(e.zone, cls) } });
  }

  private jaywalkRate(zone: string, cls: ObjectClass): number {
    const z = zone === 'market' ? 3 : zone === 'school' ? 2.2 : 1;
    const c = cls === 'pedestrian_child' ? 1.6 : cls === 'pedestrian_elderly' ? 0.4 : 1;
    return 0.006 * z * c * (0.5 + this.spawn.difficulty);
  }

  private spawnAnimal(): void {
    const pt = this.pointAhead(this.rng.range(35, 110));
    if (!pt) return;
    const e = this.town.edges[pt.edge];
    const cls: ObjectClass = this.rng.chance(0.6) ? 'dog' : 'cat';
    const side = this.rng.chance(0.5) ? 1 : -1;
    const lat = side * (edgeHalfWidth(e) + this.rng.range(0.3, 2));
    if (cls === 'dog') this.addActor({ cls, edge: pt.edge, s: pt.s, lat, behavior: 'roam', data: { side, heading: this.rng.range(0, Math.PI * 2), speed: 1, onRoad: 0 } });
    else this.addActor({ cls, edge: pt.edge, s: pt.s, lat, behavior: 'cat_wait', timer: this.rng.range(1, 6), data: { side } });
  }

  /** Random encounters ahead of the ego (rate grows with difficulty). */
  private encounterTick(dt: number): void {
    if (!this.spawn.enabled || !this.spawn.randomEncounters) return;
    this.encounterTimer -= dt;
    if (this.encounterTimer > 0) return;
    this.encounterTimer = this.rng.range(14, 30) / (0.4 + this.spawn.difficulty);
    const e = this.edge;
    const night = this.env.light === 'night';
    const options: Partial<Record<string, number>> =
      e.zone === 'highway'
        ? { debris: 3, motorcycle_cut: 1 }
        : e.zone === 'market'
          ? { jaywalk: 3, child_occluded: 2, dog: 1.5, cat: 1, double_parked: 2, cyclist: 1 }
          : e.zone === 'school'
            ? { child_occluded: night ? 1 : 4, jaywalk: 2, dog: 1, cat: 0.5, elderly: 1 }
            : { jaywalk: 1.5, child_occluded: 1.2, dog: night ? 3 : 1.5, cat: night ? 2 : 1, elderly: 0.8, cyclist: 1, pothole: 0.5 };
    const kind = this.rng.weighted(options as Record<string, number>);
    spawnEncounter(this, kind, this.rng, null);
  }

  // ------------------------------------------------------------------------
  // Simulation step
  // ------------------------------------------------------------------------
  /**
   * Advance the world by dt. accelCmd / steerCmd are the actuator commands (longitudinal
   * acceleration, road-wheel angle). steerCmd null = the driving instructor steers
   * (headless data generation only).
   */
  step(dt: number, accelCmd: number, steerCmd: number | null = null): void {
    this.t += dt;
    this.events = [];
    this.syncRoadworks();
    for (let i = this.scripts.length - 1; i >= 0; i--) if (!this.scripts[i](this, dt)) this.scripts.splice(i, 1);
    if (!this.egoExternal) this.stepEgo(dt, accelCmd, steerCmd);
    for (const a of this.actors) this.stepActor(a, dt);
    if (!this.egoExternal) this.checkContacts();
    this.cleanup();
    this.spawnTimer -= dt;
    if (this.spawnTimer <= 0) {
      this.spawnTimer = 0.5;
      this.spawnTick();
    }
    this.encounterTick(dt);
  }

  /** Kinematic bicycle model in the lane / junction-arc frame. */
  private stepEgo(dt: number, accelCmd: number, steerCmd: number | null): void {
    const ego = this.ego;
    if (ego.incidentTimer > 0) {
      ego.incidentTimer -= dt;
      ego.v = 0;
      ego.a = 0;
      // After a kerb strike the safety operator puts the car back in its lane.
      if (ego.incidentTimer <= 0 && ego.offRoad) {
        ego.lat = ego.targetLat;
        ego.psi = 0;
        ego.steer = 0;
        ego.offRoad = false;
      }
      this.updateEgoPose();
      return;
    }
    const cmd = steerCmd ?? this.teacherSteer();
    ego.steer += Math.max(-STEER_RATE * dt, Math.min(STEER_RATE * dt, cmd - ego.steer));
    ego.steer = Math.max(-MAX_STEER, Math.min(MAX_STEER, ego.steer));
    ego.a = accelCmd;
    ego.v = Math.max(0, ego.v + accelCmd * dt);
    const yawRate = (ego.v * Math.tan(ego.steer)) / WHEELBASE;
    const zone = this.egoZone();
    let d = this.laneOffset();
    let ds: number;
    if (zone) {
      const k = arcCurvature(zone.arc, zone.u);
      const sigDot = (ego.v * Math.cos(ego.psi)) / Math.max(0.3, 1 - k * d);
      ego.psi += (yawRate - k * sigDot) * dt;
      ds = ((sigDot * dt) * 2 * zone.arc.R) / zone.arc.len;
    } else {
      ego.psi += yawRate * dt;
      ds = ego.v * Math.cos(ego.psi) * dt;
    }
    ego.psi = Math.max(-1.2, Math.min(1.2, ego.psi));
    const dd = ego.v * Math.sin(ego.psi) * dt;
    d += dd;
    ego.latVel = (ego.dir * dd) / dt;
    ego.odometer += ego.v * dt;
    ego.s += ego.dir * Math.max(0, ds);
    ego.lat = ego.targetLat + ego.dir * d;
    // Edge transition (the offset from the followed lane carries over)
    const e = this.edge;
    const over = ego.dir === 1 ? ego.s - e.length : -ego.s;
    if (over >= 0) {
      const oldEdge = ego.edge;
      ego.prevTurn = { edge: ego.edge, dir: ego.dir, lat: ego.targetLat };
      ego.edge = ego.nextEdge;
      ego.dir = ego.nextDir;
      const ne = this.town.edges[ego.edge];
      ego.s = ego.dir === 1 ? over : ne.length - over;
      ego.lane = Math.min(ego.nextLane, ne.lanes - 1);
      ego.targetLat = laneLat(ne, ego.dir, ego.lane);
      ego.lat = ego.targetLat + ego.dir * d;
      ego.bypassId = null;
      ego.bypassUntilS = null;
      const nxt = this.chooseNextEgo(ego.edge, ego.dir);
      ego.nextEdge = nxt.edge;
      ego.nextDir = nxt.dir;
      ego.nextLane = this.pickNextLane(nxt.edge);
      this.populateEdge(ego.edge);
      this.populateEdge(ego.nextEdge);
      // Forget parked cars on edges we no longer care about
      for (const [edgeId, ids] of this.populated) {
        if (edgeId !== ego.edge && edgeId !== ego.nextEdge && edgeId !== oldEdge) {
          const set = new Set(ids);
          this.actors = this.actors.filter((a) => !set.has(a.id) || a.scenario);
          this.populated.delete(edgeId);
        }
      }
    }
    // Wheels on the kerb: lane departure (outside junctions, where the arc is the reference).
    const offRoad = !this.egoZone() && Math.abs(ego.lat) + EGO_WID / 2 > edgeHalfWidth(this.edge) + 0.4;
    if (offRoad && !ego.offRoad) {
      this.events.push({ type: 'departure', actorId: -1, cls: 'barrier', speedKmh: ego.v * 3.6, gap: 0 });
      ego.incidentTimer = 3;
      ego.v = 0;
    }
    ego.offRoad = offRoad;
    this.updateEgoPose();
  }

  // ------------------------------------------------------------------------
  // Lanes: what the car measures, what a careful driver would do, and the move itself
  // ------------------------------------------------------------------------

  /** Timers the car measures itself (odometry + radar): stuck behind a blockage, behind a slow vehicle. */
  updateLaneTimers(dt: number, perception: Perception): Detection | null {
    const ego = this.ego;
    const e = this.edge;
    const blocker =
      perception.detections
        .filter((d) => d.actor && d.inCorridor && d.gap < 18 && d.fwd > 0.5)
        .filter((d) => {
          const a = d.actor!;
          const g = CLASS_PROPS[a.cls].group;
          return g === 'static' || a.behavior === 'parked' || a.behavior === 'double_parked' || (a.behavior === 'drive' && a.stoppedFor > 4);
        })
        .sort((a, b) => a.gap - b.gap)[0] ?? null;
    if (blocker && ego.v < 0.6) {
      ego.blockedTime += dt;
      ego.waitTotal += dt;
    } else if (!blocker) {
      ego.blockedTime = 0;
      ego.waitTotal = 0;
    }
    // After a long wait a parked or stopped vehicle drives away (its driver comes back);
    // static objects stay - the AI has to pass them (or remote assistance marks a passing lane).
    const a = blocker?.actor;
    if (a && ego.waitTotal > 25 && CLASS_PROPS[a.cls].group !== 'static' && !a.data.leaving) {
      a.data.leaving = true;
      a.data.nextStop = 999;
      a.data.stopping = 0;
      a.behavior = 'drive';
      a.targetSpeed = 7;
      a.vs = a.dir * 1.5;
    }
    const lead = perception.lead;
    if (lead?.actor && lead.gap < 25 && Math.abs(lead.actor.vs) < (e.speedLimit / 3.6) * 0.5 && e.lanes > 1) ego.slowLeadTime += dt;
    else ego.slowLeadTime = 0;
    return blocker;
  }

  /** Lane facts from LiDAR, radar and the map - the inputs for a lane decision. */
  laneSituation(blocker: Detection | null): LaneSituation {
    const ego = this.ego;
    const e = this.edge;
    const inOncoming = ego.dir * ego.targetLat > 0;
    const toNode = ego.dir === 1 ? e.length - ego.s : ego.s;
    const Rah = this.town.nodes[ego.dir === 1 ? e.b : e.a].radius + 3;
    const laneFree = (lane: number) => lane >= 0 && lane < e.lanes && !this.laneOccupied(e.id, ego.dir, lane, ego.s + ego.dir * 6, 24);
    const oncomingLat = laneLat(e, (-ego.dir) as 1 | -1, 0);
    let oncomingClear = e.zone === 'highway' ? 0 : 75;
    let oncomingThreat = false;
    for (const a of this.actors) {
      if (a.edge !== e.id || a.behavior !== 'drive' || Math.abs(a.lat - oncomingLat) >= 2.2) continue;
      const rel = ego.dir * (a.s - ego.s);
      if (rel > -8 && rel < 75) oncomingClear = Math.min(oncomingClear, Math.max(0, rel));
      if (rel > 0 && rel < 35) oncomingThreat = true;
    }
    const ownLat = laneLat(e, ego.dir, ego.lane);
    let ownClearNear = true;
    let ownBlockedBeside = false;
    for (const a of this.actors) {
      if (a.edge !== e.id || a.behavior === 'drive' || Math.abs(a.lat - ownLat) > 1.6 + a.wid / 2) continue;
      const rel = ego.dir * (a.s - ego.s);
      if (rel > -(EGO_LEN / 2 + a.len / 2 + 1) && rel < 14) ownClearNear = false;
      if (Math.abs(rel) < EGO_LEN / 2 + a.len / 2 + 0.5) ownBlockedBeside = true;
    }
    for (const a of this.actors) {
      if (a.edge === e.id && a.behavior === 'drive' && a.stoppedFor > 4 && Math.abs(a.lat - ownLat) < 1.6 && ego.dir * (a.s - ego.s) > -(EGO_LEN / 2 + a.len / 2 + 1) && ego.dir * (a.s - ego.s) < 14) ownClearNear = false;
    }
    const changing = !inOncoming && Math.abs(ego.lat - ego.targetLat) > 0.3;
    const targetBlocked = changing && this.actors.some((a) => a.edge === e.id && a.behavior === 'drive' && Math.abs(a.lat - ego.targetLat) < 1.8 && Math.abs(a.s - ego.s) < (a.len + EGO_LEN) / 2 + 4);
    // Length needed to pass the obstacle(s): furthest consecutive obstacle in this lane (e.g. a line of cones)
    let needLen = 0;
    if (blocker?.actor) {
      let untilS = blocker.actor.s + ego.dir * (blocker.actor.len / 2 + 8);
      for (const a of this.actors) {
        if (a.edge !== e.id || Math.abs(a.lat - blocker.actor.lat) > 1.6) continue;
        const g = ego.dir * (a.s - blocker.actor.s);
        if (g > 0 && g < 50 && (CLASS_PROPS[a.cls].group === 'static' || a.behavior !== 'drive')) untilS = a.s + ego.dir * (a.len / 2 + 8);
      }
      needLen = Math.abs(untilS - ego.s) + (ego.waitTotal > 10 ? 2 : 12);
    }
    return {
      blocker,
      blockedTime: ego.blockedTime,
      waitTotal: ego.waitTotal,
      slowLeadTime: ego.slowLeadTime,
      inOncoming,
      changing,
      targetBlocked,
      leftFree: !inOncoming && ego.lane > 0 && laneFree(ego.lane - 1),
      rightFree: !inOncoming && laneFree(ego.lane + 1),
      canLeft: !inOncoming && (ego.lane > 0 || e.zone !== 'highway'),
      canRight: inOncoming || ego.lane < e.lanes - 1,
      oncomingClear,
      oncomingThreat,
      ownClearNear,
      ownBlockedBeside,
      remaining: toNode,
      needLen,
      nearJunction: toNode < Rah + 8 || !!ego.prevTurn,
    };
  }

  /**
   * What a careful driver would do with the lane right now: +1 move one lane left
   * (or into the oncoming lane to pass an obstacle), -1 move right / back, 0 keep.
   * This is the driving instructor: it labels training data for the AI driver.
   */
  laneAdvice(sit: LaneSituation, allowOncoming = true): -1 | 0 | 1 {
    const ego = this.ego;
    if (sit.inOncoming) {
      if (sit.oncomingThreat && !sit.ownBlockedBeside) return -1;
      if (sit.blocker && sit.blockedTime > 4 && !sit.ownBlockedBeside) return -1;
      return sit.ownClearNear ? -1 : 0;
    }
    if (sit.nearJunction) return 0;
    if (sit.changing && sit.targetBlocked) return this.laneOffset() > 0 ? 1 : -1;
    if (sit.slowLeadTime > 6 && sit.leftFree) return 1;
    // Pass an obstacle that will not move: start while still rolling towards it (a car can
    // only move sideways while moving forward), or after waiting 2 s behind it.
    const rolling = ego.v > 1 && !!sit.blocker && sit.blocker.gap > 4;
    if (sit.blocker && (sit.blockedTime >= 2 || rolling)) {
      if (sit.leftFree) return 1;
      if (sit.rightFree) return -1;
      if (allowOncoming && ego.lane === 0 && this.edge.zone !== 'highway' && sit.remaining >= sit.needLen && sit.oncomingClear >= 75) return 1;
    }
    return 0;
  }

  /** Change the lane being followed (the steering then has to bring the car there). */
  applyLaneMove(move: -1 | 0 | 1, sit: LaneSituation): boolean {
    if (move === 0) return false;
    const ego = this.ego;
    const e = this.edge;
    if (move === 1) {
      if (!sit.canLeft || (sit.nearJunction && !sit.inOncoming)) return false;
      if (ego.lane > 0) {
        ego.lane--;
        ego.targetLat = laneLat(e, ego.dir, ego.lane);
      } else {
        ego.targetLat = laneLat(e, (-ego.dir) as 1 | -1, 0) - ego.dir * 0.2;
        ego.bypassId = sit.blocker?.actor?.id ?? null;
        ego.bypassUntilS = ego.s;
      }
    } else {
      if (!sit.canRight) return false;
      if (sit.inOncoming) {
        ego.targetLat = laneLat(e, ego.dir, ego.lane);
        ego.bypassId = null;
        ego.bypassUntilS = null;
      } else {
        if (sit.nearJunction) return false;
        ego.lane++;
        ego.targetLat = laneLat(e, ego.dir, ego.lane);
      }
    }
    ego.blockedTime = 0;
    return true;
  }

  /**
   * The ego sounds its horn: people and animals ahead react. Pets run off the
   * road, pedestrians already crossing hurry up, pedestrians about to jaywalk
   * wait. (Hidden children cannot hear it in time - Path B still matters.)
   */
  honk(): number {
    let reacted = 0;
    for (const a of this.actors) {
      const g = CLASS_PROPS[a.cls].group;
      if (g !== 'animal' && g !== 'person') continue;
      const { fwd, latRel } = this.rel(a.x, a.y);
      if (fwd < -2 || fwd > 40 || Math.abs(latRel) > 14) continue;
      const e = this.town.edges[a.edge];
      const side = a.lat >= 0 ? 1 : -1;
      if (a.behavior === 'roam') {
        a.data.heading = side > 0 ? Math.PI / 2 : -Math.PI / 2; // straight to the nearest kerb
        a.data.speed = 3.5;
        a.timer = 2.5;
        reacted++;
      } else if (a.behavior === 'cross' && Math.abs(a.lat) < edgeHalfWidth(e) && a.vlat !== 0) {
        a.vlat = Math.sign(a.vlat) * Math.min(3, Math.abs(a.vlat) * 1.4);
        reacted++;
      } else if (a.behavior === 'walk' && a.data.jaywalkPending > 0) {
        a.data.jaywalkPending = 0;
        reacted++;
      } else if ((a.behavior === 'cat_wait' || a.behavior === 'wait_hidden') && !a.data.late) {
        a.timer = Math.max(a.timer, 0) + (a.behavior === 'cat_wait' ? 2.5 : -2.5);
        reacted++;
      }
    }
    return reacted;
  }

  /** Turn indicator for other traffic: on when approaching / inside a turn. */
  actorSignal(a: Actor): 'left' | 'right' | null {
    if (a.behavior !== 'drive') return null;
    const e = this.town.edges[a.edge];
    const side = (h1: number, h2: number) => {
      let d = h2 - h1;
      while (d > Math.PI) d -= 2 * Math.PI;
      while (d < -Math.PI) d += 2 * Math.PI;
      return d > 0.3 ? 'left' : d < -0.3 ? 'right' : null;
    };
    const pn = a.data.pendingNext as { edge: number; dir: 1 | -1 } | null;
    const toNode = a.dir === 1 ? e.length - a.s : a.s;
    if (pn && toNode < 35) return side(edgeHeading(e, a.dir), edgeHeading(this.town.edges[pn.edge], pn.dir));
    if (a.data.prevTurn) return side(edgeHeading(this.town.edges[a.data.prevTurn.edge], a.data.prevTurn.dir), edgeHeading(e, a.dir));
    return null;
  }

  /** Distance to the next intersection if the route turns there, else null. */
  turnAhead(): number | null {
    const e = this.edge;
    const ne = this.town.edges[this.ego.nextEdge];
    if (ne.axis === e.axis && this.ego.nextEdge !== this.ego.edge) return null;
    return this.ego.dir === 1 ? e.length - this.ego.s : this.ego.s;
  }

  private stepActor(a: Actor, dt: number): void {
    if (a.hit) {
      a.vs = 0;
      a.vlat = 0;
      return;
    }
    const e = this.town.edges[a.edge];
    switch (a.behavior) {
      case 'drive':
        this.stepDriver(a, e, dt);
        break;
      case 'walk': {
        a.s += a.vs * dt;
        const rA = this.town.nodes[e.a].radius + 3;
        const rB = e.length - this.town.nodes[e.b].radius - 3;
        if (a.s < rA || a.s > rB) {
          const atB = a.s > rB;
          const node = this.town.nodes[atB ? e.b : e.a];
          // Cross at the crosswalk while traffic on this street has a red light
          if (e.crosswalks && node.hasLight && lightState(node, this.t, e.axis) === 'red' && this.rng.chance(0.5)) {
            a.s = atB ? crosswalkPositions(this.town, e)[1] : crosswalkPositions(this.town, e)[0];
            this.startCrossing(a, e, a.cls === 'pedestrian_child' ? 1.5 : CLASS_PROPS[a.cls].speed, true);
          } else {
            a.vs = -a.vs;
            a.s = Math.max(rA, Math.min(rB, a.s));
          }
        } else if (this.rng.chance(a.data.jayRate * dt)) {
          a.data.jaywalkPending = 5;
        }
        if (a.data.jaywalkPending > 0) {
          a.data.jaywalkPending -= dt;
          if (this.canEnterEgoPath(a.edge, a.s)) {
            a.data.jaywalkPending = 0;
            const run = a.cls === 'pedestrian_child' && this.rng.chance(0.6);
            this.startCrossing(a, e, run ? 3.0 : CLASS_PROPS[a.cls].speed * this.rng.range(0.9, 1.2), false);
          }
        }
        break;
      }
      case 'cross': {
        // Stop at the kerb and wait (standing still) if stepping out is no longer safe.
        if (a.vlat === 0 && a.data.crossV) a.vlat = a.data.crossV;
        const wait = () => {
          a.data.crossV = a.vlat;
          a.vlat = 0;
        };
        const inRoad = Math.abs(a.lat) < edgeHalfWidth(e);
        const nextLat = a.lat + a.vlat * dt;
        const entering = !inRoad && Math.abs(nextLat) < edgeHalfWidth(e) + 0.1;
        if (entering && !a.data.crosswalk && !this.canEnterEgoPath(a.edge, a.s)) {
          wait();
          break;
        }
        if (entering && a.data.crosswalk && !this.canEnterEgoPath(a.edge, a.s) && lightState(this.town.nodes[a.s > e.length / 2 ? e.b : e.a], this.t, e.axis) !== 'red') {
          wait();
          break;
        }
        // Pedestrians look again right before stepping into the ego's lane
        // (except "late" darting children, whose timing is planned at the start).
        if (!a.data.late && this.ego.edge === a.edge) {
          const band = EGO_WID / 2 + 0.7 + Math.max(a.len, a.wid) / 2;
          const nowIn = Math.abs(a.lat - this.ego.lat) < band;
          const willIn = Math.abs(nextLat - this.ego.lat) < band;
          if (!nowIn && willIn && !this.canEnterEgoPath(a.edge, a.s)) {
            wait();
            break;
          }
        }
        a.lat = nextLat;
        if (Math.sign(a.lat) === a.data.targetSide && Math.abs(a.lat) >= Math.abs(a.data.targetLat)) {
          a.lat = a.data.targetLat;
          a.vlat = 0;
          a.behavior = a.data.after ?? 'walk';
          a.vs = (this.rng.chance(0.5) ? 1 : -1) * a.targetSpeed;
          a.data.side = a.data.targetSide;
          if (a.data.despawnAfterCross) a.removeAt = this.t + 2;
        }
        break;
      }
      case 'wait_hidden': {
        const gap = this.egoGapTo(a.edge, a.s);
        a.timer += dt;
        // "Late" actors (child behind a parked jeepney) run out just outside the
        // ego's emergency stopping distance; others go once the ego is within triggerGap.
        let go = false;
        if (gap !== null && gap > 0) {
          if (a.data.late) {
            const egoLat = this.ego.edge === a.edge ? this.ego.lat : laneLat(e, a.dir, kerbLane(e));
            const tReach = Math.max(0, Math.abs(a.lat - egoLat) - (EGO_WID / 2 + 0.5)) / (a.data.runSpeed ?? 3);
            const need = this.requiredGap() + this.ego.v * tReach;
            go = gap > need && gap < need + 2.5 + 2.5 * (1 - this.spawn.difficulty);
          } else go = gap < (a.data.triggerGap as number) && this.canEnterEgoPath(a.edge, a.s);
        }
        if (go || a.timer > 40) {
          this.startCrossing(a, e, a.data.runSpeed ?? 3.0, false);
          a.data.despawnAfterCross = true;
        }
        break;
      }
      case 'roam':
        this.stepDog(a, e, dt);
        break;
      case 'cat_wait': {
        a.timer -= dt;
        if (a.timer <= 0 && this.canEnterEgoPath(a.edge, a.s)) {
          this.startCrossing(a, e, this.rng.range(3.2, 4.5), false);
          a.data.despawnAfterCross = true;
        }
        break;
      }
      case 'double_parked': {
        a.timer -= dt;
        if (a.timer <= 0 && a.data.leaves) {
          a.behavior = 'drive';
          a.vs = a.dir * 2;
          a.targetSpeed = 8;
        }
        break;
      }
      default:
        break;
    }
    this.updateActorPose(a);
  }

  private startCrossing(a: Actor, e: TownEdge, speed: number, crosswalk: boolean): void {
    const side = a.lat >= 0 ? 1 : -1;
    a.behavior = 'cross';
    a.data.targetSide = -side;
    a.data.targetLat = -side * (edgeHalfWidth(e) + SIDEWALK_W * 0.5);
    a.data.crosswalk = crosswalk;
    a.vlat = -side * speed;
    a.vs = 0;
  }

  private stepDog(a: Actor, e: TownEdge, dt: number): void {
    a.timer -= dt;
    const hw = edgeHalfWidth(e);
    const onRoad = Math.abs(a.lat) < hw;
    a.data.onRoad = onRoad ? a.data.onRoad + dt : 0;
    if (a.timer <= 0) {
      a.timer = this.rng.range(0.8, 2.5);
      if (this.rng.chance(0.25)) a.data.speed = 0; // stops suddenly
      else {
        a.data.speed = this.rng.range(1, 3.8);
        // Bias towards crossing the road, then back to the side after a while
        const toOther = a.data.onRoad > 6 ? Math.sign(a.lat || 1) : -(a.data.side ?? 1);
        const crossBias = this.rng.chance(0.55) ? toOther * Math.PI / 2 : this.rng.range(-Math.PI, Math.PI);
        a.data.heading = crossBias + this.rng.range(-0.6, 0.6);
      }
    }
    let vs = Math.cos(a.data.heading) * a.data.speed;
    let vlat = Math.sin(a.data.heading) * a.data.speed;
    const nextLat = a.lat + vlat * dt;
    // Entering the ego's lane is only allowed when the ego can still stop.
    const egoLaneLat = this.ego.edge === a.edge ? this.ego.lat : null;
    if (egoLaneLat !== null) {
      const nowIn = Math.abs(a.lat - egoLaneLat) < 1.6;
      const willIn = Math.abs(nextLat - egoLaneLat) < 1.6;
      if (!nowIn && willIn && !this.canEnterEgoPath(a.edge, a.s)) {
        vlat = -vlat;
        a.data.heading = -a.data.heading;
      }
    }
    const maxLat = hw + SIDEWALK_W;
    a.lat = Math.max(-maxLat, Math.min(maxLat, a.lat + vlat * dt));
    a.s = Math.max(4, Math.min(e.length - 4, a.s + vs * dt));
    a.vs = vs;
    a.vlat = vlat;
    if (Math.abs(a.lat) > hw) a.data.side = Math.sign(a.lat);
  }

  private stepDriver(a: Actor, e: TownEdge, dt: number): void {
    const limit = e.speedLimit / 3.6;
    let v0 = Math.min(a.targetSpeed, limit);
    // Jeepneys stop suddenly to pick up passengers (very Metro Manila)
    if (a.cls === 'jeepney' && e.zone !== 'highway') {
      a.data.nextStop -= dt;
      if (a.data.nextStop <= 0 && !a.data.stopping) {
        a.data.stopping = this.rng.range(4, 8);
      }
      if (a.data.stopping) {
        v0 = 0;
        a.data.stopping -= Math.abs(a.vs) < 0.3 ? dt : 0;
        if (a.data.stopping <= 0) {
          a.data.stopping = 0;
          a.data.nextStop = this.rng.range(25, 70);
        }
      }
    }
    // Leader in the same lane (any actor or the ego)
    let gap = Infinity;
    let leadV = 0;
    const halfW = a.wid / 2;
    for (const b of this.actors) {
      if (b === a || b.edge !== a.edge) continue;
      const ds = a.dir * (b.s - a.s);
      if (ds <= 0 || ds > 80) continue;
      const bHalf = (CLASS_PROPS[b.cls].group === 'person' || CLASS_PROPS[b.cls].group === 'animal' ? Math.max(b.len, b.wid) : b.wid) / 2;
      if (Math.abs(b.lat - a.lat) > halfW + bHalf + 0.3) continue;
      const g = ds - (a.len + b.len) / 2;
      if (g < gap) {
        gap = g;
        leadV = a.dir * b.vs;
      }
    }
    if (this.ego.edge === a.edge && Math.abs(this.ego.lat - a.lat) < halfW + EGO_WID / 2 + 0.3) {
      const ds = a.dir * (this.ego.s - a.s);
      const sameDir = this.ego.dir === a.dir;
      if (ds > 0 && ds < 80) {
        const g = ds - (a.len + EGO_LEN) / 2;
        if (g < gap) {
          gap = g;
          leadV = sameDir ? this.ego.v : -this.ego.v;
        }
      }
    }
    // Traffic light at the end of the edge
    const nodeAhead = this.town.nodes[a.dir === 1 ? e.b : e.a];
    const stopS = a.dir === 1 ? e.length - nodeAhead.radius - 5.5 : nodeAhead.radius + 5.5;
    const toStop = a.dir * (stopS - a.s) - a.len / 2;
    if (nodeAhead.hasLight && toStop > -0.5) {
      const st = lightState(nodeAhead, this.t, e.axis);
      const v = Math.abs(a.vs);
      if (st === 'red' || (st === 'yellow' && toStop > (v * v) / 6 + 2)) {
        if (toStop < gap) {
          gap = Math.max(0.01, toStop);
          leadV = 0;
        }
      }
    }
    // Choose the next street early, and yield at the stop line when the ego is about to
    // cross this junction or occupies the entry of our lane on the next street.
    const distToNode = a.dir * ((a.dir === 1 ? e.length : 0) - a.s);
    if (distToNode < 45 && !a.data.pendingNext) a.data.pendingNext = this.chooseNext(a.edge, a.dir);
    // Follow the ego across the junction if it is just ahead on our next street.
    const pn = a.data.pendingNext as { edge: number; dir: 1 | -1 } | null;
    if (pn && pn.edge === this.ego.edge && pn.dir === this.ego.dir && distToNode < 45) {
      const ne = this.town.edges[pn.edge];
      const egoFromEntry = pn.dir === 1 ? this.ego.s : ne.length - this.ego.s;
      const g = distToNode + egoFromEntry - (a.len + EGO_LEN) / 2;
      if (g < gap) {
        gap = Math.max(0.01, g);
        leadV = this.ego.v;
      }
    }
    if (toStop > -0.5 && distToNode < 45) {
      const egoNode = this.ego.dir === 1 ? this.edge.b : this.edge.a;
      const egoRem = this.ego.dir === 1 ? this.edge.length - this.ego.s : this.ego.s;
      const egoComing = egoNode === nodeAhead.id && this.ego.edge !== a.edge && egoRem < 32 && (this.ego.v > 0.5 || egoRem < 12);
      let entryBusy = false;
      const nxt = a.data.pendingNext as { edge: number; dir: 1 | -1 } | null;
      if (nxt && this.ego.edge === nxt.edge) {
        const ne = this.town.edges[nxt.edge];
        const entryS = nxt.dir === 1 ? 0 : ne.length;
        const entryLat = laneLat(ne, nxt.dir, Math.min(a.lane, ne.lanes - 1));
        entryBusy = Math.abs(this.ego.lat - entryLat) < 2.5 && Math.abs(this.ego.s - entryS) < 16;
      }
      if ((egoComing || entryBusy) && toStop < gap) {
        gap = Math.max(0.01, toStop);
        leadV = 0;
      }
    }
    const v = Math.abs(a.vs);
    const acc = idm(v, v0, gap, leadV);
    const nv = Math.max(0, v + Math.max(-8, Math.min(2, acc)) * dt);
    a.stoppedFor = nv < 0.2 ? a.stoppedFor + dt : 0;
    a.vs = a.dir * nv;
    a.s += a.vs * dt;
    // Stuck for a long time (e.g. behind cones): give up and disappear quietly
    if (a.stoppedFor > 25 && !a.data.stopping) a.removeAt = this.t;
    // Edge transition
    const over = a.dir === 1 ? a.s - e.length : -a.s;
    if (over >= 0) {
      const nxt = a.data.pendingNext ?? this.chooseNext(a.edge, a.dir);
      const ne = this.town.edges[nxt.edge];
      a.data.pendingNext = null;
      a.data.prevTurn = { edge: a.edge, dir: a.dir, lat: a.lat };
      a.edge = nxt.edge;
      a.dir = nxt.dir;
      a.s = a.dir === 1 ? over : ne.length - over;
      a.lane = Math.min(a.lane, ne.lanes - 1);
      a.lat = laneLat(ne, a.dir, a.lane) + (a.cls === 'cyclist' ? -a.dir * 1.0 : 0);
      a.vs = a.dir * nv;
    }
  }

  private checkContacts(): void {
    if (this.ego.incidentTimer > 0) return;
    for (const a of this.actors) {
      if (a.hit) continue;
      const dx = a.x - this.ego.x;
      const dy = a.y - this.ego.y;
      if (dx * dx + dy * dy > 400) continue;
      const { fwd, latRel } = this.rel(a.x, a.y);
      const { longHalf, latHalf } = this.extents(a);
      const longGap = Math.abs(fwd) - (EGO_LEN / 2 + longHalf);
      const latGap = Math.abs(latRel) - (EGO_WID / 2 + latHalf);
      if (longGap < 0 && latGap < 0) {
        // Cross traffic inside intersections is not modelled precisely: ignore it.
        if (a.behavior === 'drive' && a.edge !== this.ego.edge) continue;
        // Only the ego's front hitting something counts (not side swipes or being rear-ended).
        if (fwd > EGO_LEN * 0.25 && this.ego.v > 0.3) {
          a.hit = true;
          a.removeAt = this.t + 3;
          // Did the AV have a chance? Only objects in its path for >= 0.5 s count as AV collisions.
          const since = a.data.inPathSince as number | undefined;
          const avoidable = since !== undefined && this.t - since >= 0.5;
          if (avoidable) this.collisions++;
          else this.contacts++;
          this.events.push({ type: avoidable ? 'collision' : 'contact', actorId: a.id, cls: a.cls, speedKmh: this.ego.v * 3.6, gap: 0 });
          this.ego.incidentTimer = 3;
          this.ego.v = 0;
        }
        continue;
      }
      const g = CLASS_PROPS[a.cls].group;
      if (a.nearMissLogged || a.behavior === 'parked' || a.behavior === 'drive' || (g !== 'person' && g !== 'animal' && g !== 'static')) continue;
      const clearance = Math.hypot(Math.max(0, longGap), Math.max(0, latGap));
      if (clearance < 1.0 && this.ego.v > 2 && fwd > 0) {
        a.nearMissLogged = true;
        this.nearMisses++;
        this.events.push({ type: 'near_miss', actorId: a.id, cls: a.cls, speedKmh: this.ego.v * 3.6, gap: clearance });
      }
    }
  }

  private cleanup(): void {
    const keepEdges = new Set([this.ego.edge, this.ego.nextEdge]);
    this.actors = this.actors.filter((a) => {
      if (a.removeAt !== null && this.t >= a.removeAt) return false;
      if ((a.behavior === 'parked' && !a.scenario) || a.data.roadworks) return true;
      const dx = a.x - this.ego.x;
      const dy = a.y - this.ego.y;
      const d2 = dx * dx + dy * dy;
      if (d2 > 230 * 230) return false;
      if (!keepEdges.has(a.edge) && d2 > 120 * 120) return false;
      // Behind the ego and moving away
      if (a.edge === this.ego.edge && this.ego.dir * (a.s - this.ego.s) < -70 && a.behavior !== 'drive') return false;
      return true;
    });
  }

  // ------------------------------------------------------------------------
  // Sensors and fusion
  // ------------------------------------------------------------------------
  /** Fraction of three rays (centre, both sides) from the ego sensor to the target that are not blocked. */
  visibleFraction(target: Actor, fwd: number, latRel: number, occluders: { a: Actor; fwd: number; latRel: number; lh: number; wh: number }[]): number {
    const { latHalf } = this.extents(target);
    const sx = EGO_LEN / 2;
    let visible = 0;
    for (const off of [0, -latHalf * 0.9, latHalf * 0.9]) {
      const tx = fwd;
      const ty = latRel + off;
      let blocked = false;
      for (const o of occluders) {
        if (o.a === target || o.fwd >= fwd || o.fwd < 0) continue;
        if (o.a.height < target.height * 0.8) continue;
        if (segmentHitsBox(sx, 0, tx, ty, o.fwd - o.lh, o.latRel - o.wh, o.fwd + o.lh, o.latRel + o.wh)) {
          blocked = true;
          break;
        }
      }
      if (!blocked) visible++;
    }
    return visible / 3;
  }

  sense(cfg: SensorConfig, corridorExtra = 0.3): Perception {
    const env = this.env;
    const pathLen = this.pathLength();
    const turnRem = this.turnAhead();
    const corridorHalf = EGO_WID / 2 + corridorExtra;
    // While changing lanes the corridor covers both the current and the target position.
    const tgtRel = this.ego.dir * (this.ego.targetLat - this.ego.lat);
    const lo = Math.min(0, tgtRel) - corridorHalf;
    const hi = Math.max(0, tgtRel) + corridorHalf;
    const inLat = (lr: number, half: number) => lr + half > lo && lr - half < hi;
    const weatherCam = env.weather === 'clear' ? 1 : env.weather === 'rain' ? 0.7 : 0.45;
    const rangeCam = env.weather === 'fog' ? 0.6 : 1;
    const weatherLidar = env.weather === 'clear' ? 1 : env.weather === 'rain' ? 0.55 : 0.4;
    const occluders: { a: Actor; fwd: number; latRel: number; lh: number; wh: number }[] = [];
    const near: { a: Actor; fwd: number; latRel: number; dist: number }[] = [];
    for (const a of this.actors) {
      const dx = a.x - this.ego.x;
      const dy = a.y - this.ego.y;
      if (dx * dx + dy * dy > SENSOR_RANGE * SENSOR_RANGE) continue;
      const { fwd, latRel } = this.rel(a.x, a.y);
      if (fwd < -3) continue;
      const dist = Math.hypot(fwd, latRel);
      near.push({ a, fwd, latRel, dist });
      if (a.height >= 1.3 && !a.hit) {
        const ex = this.extents(a);
        occluders.push({ a, fwd, latRel, lh: ex.longHalf, wh: ex.latHalf });
      }
    }

    const detections: Detection[] = [];
    let truth: Hazard | null = null;
    let occluderNear = false;
    for (const { a, fwd, latRel, dist } of near) {
      const props = CLASS_PROPS[a.cls];
      const ex = this.extents(a);
      const vis = this.visibleFraction(a, fwd, latRel, occluders);
      a.data.vis = vis;
      a.data.visT = this.t;
      // Velocity of the object along the ego heading (closing speed)
      const e = this.town.edges[a.edge];
      const { ux, uy, lx, ly } = e.axis === 'x' ? { ux: 1, uy: 0, lx: 0, ly: 1 } : { ux: 0, uy: 1, lx: -1, ly: 0 };
      const wvx = ux * a.vs + lx * a.vlat;
      const wvy = uy * a.vs + ly * a.vlat;
      const hx = Math.cos(this.ego.heading);
      const hy = Math.sin(this.ego.heading);
      const vAlong = wvx * hx + wvy * hy;
      const vLatRel = -wvx * hy + wvy * hx;
      const closing = this.ego.v - vAlong;
      const gap = fwd - EGO_LEN / 2 - ex.longHalf;
      // In the driving corridor now, or predicted to be within 1.2 s (crossing objects)
      let latNow = Math.abs(latRel) - ex.latHalf;
      const tPred = Math.min(1.2, gap > 0 && closing > 0.5 ? gap / closing : 1.2);
      let inCorridor = fwd > 0 && fwd < pathLen + ex.longHalf && (inLat(latRel, ex.latHalf) || (inLat(latRel + vLatRel * tPred, ex.latHalf) && Math.abs(vLatRel) > 0.3));
      let gapP = gap;
      let closingP = closing;
      // Around a turn: measure objects near the junction along the next street, using the
      // real geometry (whatever street they are on - e.g. a dog standing on the corner).
      let viaTurn = false;
      if (turnRem !== null && turnRem < 50) {
        const ne = this.town.edges[this.ego.nextEdge];
        const node = this.town.nodes[this.ego.dir === 1 ? this.edge.b : this.edge.a];
        const nv = ne.axis === 'x' ? { ux: 1, uy: 0, lx: 0, ly: 1 } : { ux: 0, uy: 1, lx: -1, ly: 0 };
        const nd = this.ego.nextDir;
        const dx = a.x - node.x;
        const dy = a.y - node.y;
        const into = nd * (dx * nv.ux + dy * nv.uy);
        if (into > -2 && into < 45) {
          const isPerson = props.group === 'person' || props.group === 'animal';
          const aligned = this.town.edges[a.edge].axis === ne.axis;
          const lh = isPerson ? Math.max(a.len, a.wid) / 2 : aligned ? a.len / 2 : a.wid / 2;
          const wh = isPerson ? lh : aligned ? a.wid / 2 : a.len / 2;
          const canonLat = dx * nv.lx + dy * nv.ly;
          const plat = nd * (canonLat - laneLat(ne, nd, Math.min(this.ego.lane, ne.lanes - 1)));
          if (Math.abs(plat) - wh < corridorHalf) {
            inCorridor = true;
            viaTurn = true;
            gapP = turnRem + into - EGO_LEN / 2 - lh;
            const wvxN = (ne.axis === this.town.edges[a.edge].axis ? 1 : 0) * a.vs;
            closingP = this.ego.v - nd * wvxN;
          }
        }
      }
      const ttc = gapP > 0 && closingP > 0.3 ? gapP / closingP : null;
      if (inCorridor) a.data.inPathSince ??= this.t;
      else delete a.data.inPathSince;

      // Large parked vehicles right next to the path can hide pedestrians
      if ((a.behavior === 'parked' || a.behavior === 'double_parked' || (a.behavior === 'drive' && a.stoppedFor > 1)) && a.height >= 1.4 && fwd > 2 && fwd < 40 && latNow > corridorHalf - 0.2 && latNow < corridorHalf + 4) occluderNear = true;

      // ---- Ground truth hazard (for labels and evaluation only) ---------------
      if (inCorridor && !a.hit && (fwd > 0.5 || viaTurn) && gapP < 80 && !(a.behavior === 'drive' && closingP < 0.5 && Math.abs(a.vs) > 1)) {
        if (!truth || gapP < truth.gap) truth = { actor: a, gap: gapP, closing: closingP, ttc, visibleFrac: vis, detected: false };
      }

      // ---- Camera --------------------------------------------------------------
      let lightF = 1;
      if (env.light === 'night') lightF = props.group === 'vehicle' ? 0.9 : dist < 25 && inCorridor ? 0.7 : 0.38;
      else if (env.light === 'glare') lightF = 0.55;
      const distF = Math.max(0, 1 - (dist / (props.camRange * rangeCam)) ** 2);
      const pCam = props.camBase * distF * lightF * weatherCam * cfg.cameraFactor;
      const camDetected = vis > 0 && this.rng.next() < pCam * Math.sqrt(vis);
      const camConf = camDetected ? Math.min(0.99, Math.max(0.05, pCam * (0.7 + 0.3 * this.rng.next()))) : 0;
      let camClass: ObjectClass | null = null;
      if (camDetected) camClass = this.rng.next() < 0.55 + 0.45 * pCam ? a.cls : confuse(a.cls, this.rng);

      // ---- LiDAR ---------------------------------------------------------------
      let lidarPts = 0;
      if (cfg.lidarOn && vis > 0) {
        const n = (80000 * props.lidarArea * weatherLidar * vis) / Math.max(2, dist) ** 2;
        lidarPts = Math.min(500, Math.round(n * (0.75 + 0.5 * this.rng.next())));
      }

      // ---- Radar (narrow forward beam, weak returns from small objects) ---------
      let radar = 0;
      if (cfg.radarOn && fwd > 0 && Math.abs(Math.atan2(latRel, fwd)) < 0.45) {
        radar = props.rcs * (30 / Math.max(3, dist)) ** 2 * (vis > 0 ? 1 : 0.3) * (env.weather === 'clear' ? 1 : 0.95) * (0.8 + 0.4 * this.rng.next());
        radar = Math.min(1, radar);
        if (radar < 0.02) radar = 0;
      }

      const evidence = camConf > 0 || lidarPts >= 2 || radar >= 0.08;
      a.track = evidence ? Math.min(20, a.track + 1) : Math.max(0, a.track - 2);
      const confirmed = (lidarPts >= 3 && a.prevLidar >= 3) || (radar >= 0.1 && a.prevRadar >= 0.1);
      a.prevLidar = lidarPts;
      a.prevRadar = radar;
      if (!evidence) continue;
      const size = lidarPts >= 3 ? Math.max(a.len, a.wid, a.height) * (0.85 + 0.3 * this.rng.next()) : camClass ? Math.max(CLASS_PROPS[camClass].len, CLASS_PROPS[camClass].height) : 0.3;
      detections.push({
        actor: a,
        cls: a.cls,
        fwd,
        latRel,
        gap: gapP,
        inCorridor,
        camConf,
        camClass,
        lidarPts,
        radar,
        size,
        closing: closingP,
        ttc,
        visibleFrac: vis,
        persist: a.track,
        confirmed,
        isVehicle: props.group === 'vehicle' || a.cls === 'motorcycle' || a.cls === 'cyclist',
        viaTurn,
      });
    }

    // ---- Clutter: spurious returns from rain, fog spray and glare ghosts --------
    const clutter: Detection[] = [];
    const lambda = env.weather === 'rain' ? 1.3 : env.weather === 'fog' ? 0.9 : env.light === 'glare' ? 0.5 : 0.15;
    const nClutter = poisson(lambda, this.rng);
    for (let k = 0; k < nClutter; k++) {
      const fwd = this.rng.range(4, 60);
      const latRel = this.rng.range(-3, 3);
      const inCorridor = Math.abs(latRel) < corridorHalf && fwd < pathLen;
      const camConf = env.light === 'glare' && this.rng.chance(0.35) ? this.rng.range(0.2, 0.45) : 0;
      const lidarPts = cfg.lidarOn ? this.rng.int(1, env.weather === 'clear' ? 2 : 4) : 0;
      const gap = fwd - EGO_LEN / 2;
      clutter.push({
        actor: null,
        cls: null,
        fwd,
        latRel,
        gap,
        inCorridor,
        camConf,
        camClass: camConf > 0 ? 'pedestrian_adult' : null,
        lidarPts,
        radar: this.rng.chance(0.2) ? this.rng.range(0.02, 0.06) : 0,
        size: this.rng.range(0.2, 0.6),
        closing: this.ego.v,
        ttc: this.ego.v > 0.3 ? gap / this.ego.v : null,
        visibleFrac: 1,
        persist: this.rng.int(0, 1),
        confirmed: false,
        isVehicle: false,
      });
    }
    this.lastClutter = clutter;

    if (truth) truth.detected = truth.visibleFrac > 0 && truth.actor.track > 0;
    // Objects right at the bumper stay in the corridor (fwd > 0.5 m from the ego centre).
    const corridor = detections.filter((d) => d.inCorridor && (d.fwd > 0.5 || d.viaTurn));
    const tracked = corridor.filter((d) => d.persist >= 2).sort((a, b) => a.gap - b.gap);
    const allCand = [...corridor, ...clutter.filter((c) => c.inCorridor)].sort((a, b) => a.gap - b.gap);
    const candidate = tracked[0] ?? allCand[0] ?? null;
    const pathBTarget = corridor.filter((d) => d.confirmed).sort((a, b) => a.gap - b.gap)[0] ?? null;
    const lead =
      corridor
        .filter((d) => d.isVehicle && d.radar >= 0.1 && d.latRel > Math.min(0, tgtRel) - (EGO_WID / 2 + 0.6) && d.latRel < Math.max(0, tgtRel) + (EGO_WID / 2 + 0.6))
        .sort((a, b) => a.gap - b.gap)[0] ?? null;
    const objectCount = detections.filter((d) => d.persist >= 2 && d.fwd < 80).length;
    return { detections, clutter, candidate, pathBTarget, lead, objectCount, occluderNear, truth };
  }

  /** World velocity of an actor (m/s). */
  actorVelocity(a: Actor): { vx: number; vy: number } {
    const e = this.town.edges[a.edge];
    const { ux, uy, lx, ly } = e.axis === 'x' ? { ux: 1, uy: 0, lx: 0, ly: 1 } : { ux: 0, uy: 1, lx: -1, ly: 0 };
    return { vx: ux * a.vs + lx * a.vlat, vy: uy * a.vs + ly * a.vlat };
  }

  /**
   * 360-degree scan from the spinning roof LiDAR: for 12 sectors of 30 degrees around the
   * car (sector 0 straight ahead, counter-clockwise), the free distance to the nearest object
   * and how fast it is closing. With a LiDAR dropout only the forward radar remains (front
   * sector, vehicles and large objects); fog shortens the range.
   */
  surround(cfg: SensorConfig, ignoreVru = false): { dist: number[]; closing: number[] } {
    const ego = this.ego;
    const range = this.env.weather === 'fog' ? 25 : 40;
    const dist = new Array(SURROUND_SECTORS).fill(range);
    const closing = new Array(SURROUND_SECTORS).fill(0);
    const c = Math.cos(ego.viewH);
    const sn = Math.sin(ego.viewH);
    const evx = c * ego.v;
    const evy = sn * ego.v;
    for (const a of this.actors) {
      if (a.hit) continue;
      const dx = a.viewX - ego.viewX;
      const dy = a.viewY - ego.viewY;
      const d2 = dx * dx + dy * dy;
      if (d2 > (range + 5) * (range + 5)) continue;
      const g = CLASS_PROPS[a.cls].group;
      const small = g === 'person' || g === 'animal' || a.cls === 'debris' || a.cls === 'pothole';
      if (a.cls === 'pothole' || (ignoreVru && small)) continue;
      const fx = dx * c + dy * sn;
      const fy = -dx * sn + dy * c;
      const ang = Math.atan2(fy, fx);
      // Without LiDAR: forward radar only (narrow beam, weak returns from small objects).
      if (!cfg.lidarOn && (small || !cfg.radarOn || fx <= 0 || Math.abs(ang) > 0.45)) continue;
      const k = ((Math.round(ang / ((2 * Math.PI) / SURROUND_SECTORS)) % SURROUND_SECTORS) + SURROUND_SECTORS) % SURROUND_SECTORS;
      const centre = Math.sqrt(d2);
      const ca = Math.abs(Math.cos(ang));
      const sa = Math.abs(Math.sin(ang));
      const rEgo = Math.min(ca > 1e-3 ? EGO_LEN / 2 / ca : 99, sa > 1e-3 ? EGO_WID / 2 / sa : 99);
      const rObj = small ? Math.max(a.len, a.wid) / 2 : (a.len + a.wid) / 4;
      const free = Math.max(0, centre - rEgo - rObj);
      if (free < dist[k]) {
        dist[k] = free;
        const v = this.actorVelocity(a);
        closing[k] = centre > 0.1 ? -((v.vx - evx) * dx + (v.vy - evy) * dy) / centre : 0;
      }
    }
    return { dist, closing };
  }

  /**
   * Road users the car tracks for motion forecasting: the nearest people, animals,
   * two-wheelers and moving vehicles within 40 m (ego frame, with tracked velocity).
   */
  trackedObjects(cfg: SensorConfig, perception: Perception): TrackedObject[] {
    const ego = this.ego;
    const c = Math.cos(ego.viewH);
    const sn = Math.sin(ego.viewH);
    const seen = new Map<number, Detection>();
    for (const d of perception.detections) if (d.actor) seen.set(d.actor.id, d);
    const out: TrackedObject[] = [];
    for (const a of this.actors) {
      if (a.hit) continue;
      const g = CLASS_PROPS[a.cls].group;
      const moving = Math.abs(a.vs) + Math.abs(a.vlat) > 0.3;
      const kind: TrackedObject['kind'] | null = g === 'person' ? 'person' : g === 'animal' ? 'animal' : g === 'twowheeler' ? 'twowheeler' : g === 'vehicle' && moving ? 'vehicle' : null;
      if (!kind) continue;
      const dx = a.viewX - ego.viewX;
      const dy = a.viewY - ego.viewY;
      const dist = Math.hypot(dx, dy);
      if (dist > 40) continue;
      const fx = dx * c + dy * sn;
      const fy = -dx * sn + dy * c;
      // In front: needs a sensor track (camera / LiDAR / radar). Behind and beside: the 360-degree LiDAR.
      const det = seen.get(a.id);
      if (fx > 2 && (!det || det.persist < 2)) continue;
      if (fx <= 2 && !cfg.lidarOn && kind !== 'vehicle') continue;
      const v = this.actorVelocity(a);
      const e = this.town.edges[a.edge];
      out.push({ id: a.id, kind, x: fx, y: fy, vx: v.vx * c + v.vy * sn, vy: -v.vx * sn + v.vy * c, onRoad: Math.abs(a.lat) < edgeHalfWidth(e), dist, wx: a.viewX, wy: a.viewY });
    }
    return out.sort((p, q) => p.dist - q.dist).slice(0, TRACKED_SLOTS);
  }

  /** Posted speed limit (km/h): what the signs show (roadworks: 20). */
  postedLimit(edgeId: number): number {
    const p = this.speedLimitsFn()[edgeId] ?? this.town.edges[edgeId].speedLimit;
    return this.roadworksFn().has(edgeId) ? Math.min(p, 20) : p;
  }

  /** Speed-limit sign for traffic in direction dir: 14 m after the junction, right-hand side. */
  speedSign(edgeId: number, dir: 1 | -1): { s: number; lat: number; value: number; school: boolean } {
    const e = this.town.edges[edgeId];
    const s = dir === 1 ? this.town.nodes[e.a].radius + 14 : e.length - this.town.nodes[e.b].radius - 14;
    return { s, lat: -dir * (edgeHalfWidth(e) + 0.9), value: this.postedLimit(edgeId), school: e.zone === 'school' };
  }

  /** The speed-limit sign ahead on this street, if within camera range. */
  signAhead(range = 45): { dist: number; value: number; lat: number } | null {
    const ego = this.ego;
    const sg = this.speedSign(ego.edge, ego.dir);
    const d = ego.dir * (sg.s - ego.s) - EGO_LEN / 2;
    if (d < 0 || d > range) return null;
    return { dist: d, value: sg.value, lat: Math.abs(sg.lat - ego.lat) };
  }

  /** The traffic light the ego is driving towards: distance to the stop line, state, countdown. */
  lightAhead(range = 90): { dist: number; state: 'green' | 'yellow' | 'red'; countdown: number } | null {
    const e = this.edge;
    const node = this.town.nodes[this.ego.dir === 1 ? e.b : e.a];
    if (!node.hasLight) return null;
    const stopS = this.ego.dir === 1 ? e.length - node.radius - 5.5 : node.radius + 5.5;
    const dist = this.ego.dir * (stopS - this.ego.s) - EGO_LEN / 2;
    if (dist < -2 || dist > range) return null;
    return { dist: Math.max(0, dist), state: lightState(node, this.t, e.axis), countdown: lightCountdown(node, this.t, e.axis) };
  }

  /** Stop-line gap if the ego must stop for a red/yellow light, else null. */
  redLightGap(): number | null {
    const e = this.edge;
    const node = this.town.nodes[this.ego.dir === 1 ? e.b : e.a];
    if (!node.hasLight) return null;
    const stopS = this.ego.dir === 1 ? e.length - node.radius - 5.5 : node.radius + 5.5;
    const gap = this.ego.dir * (stopS - this.ego.s) - EGO_LEN / 2;
    if (gap < -0.5 || gap > 70) return null;
    const st = lightState(node, this.t, e.axis);
    if (st === 'green') return null;
    if (st === 'yellow' && (this.ego.v * this.ego.v) / 6 + 1 > gap) return null;
    return Math.max(0.01, gap);
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface LaneRef {
  edge: number;
  dir: 1 | -1;
  lat: number;
}

/** Junction arc with an arc-length table (for steering physics and the route preview). */
interface Arc {
  P0: { x: number; y: number };
  C: { x: number; y: number };
  P2: { x: number; y: number };
  R: number;
  len: number;
  cum: number[];
}

interface EgoZone {
  arc: Arc;
  /** Distance along the arc (m) and the matching Bezier parameter. */
  sigma: number;
  u: number;
  /** The lane the arc leads into. */
  to: LaneRef;
}

export interface LaneSituation {
  blocker: Detection | null;
  blockedTime: number;
  waitTotal: number;
  slowLeadTime: number;
  inOncoming: boolean;
  changing: boolean;
  targetBlocked: boolean;
  leftFree: boolean;
  rightFree: boolean;
  canLeft: boolean;
  canRight: boolean;
  /** Free distance in the oncoming lane ahead (m, capped at 75). */
  oncomingClear: number;
  oncomingThreat: boolean;
  ownClearNear: boolean;
  ownBlockedBeside: boolean;
  remaining: number;
  needLen: number;
  nearJunction: boolean;
}

const ARC_N = 24;

function makeArc(c: { P0: { x: number; y: number }; C: { x: number; y: number }; P2: { x: number; y: number } }, R: number): Arc {
  const cum = [0];
  let prev = bezierPose(c, 0);
  for (let i = 1; i <= ARC_N; i++) {
    const q = bezierPose(c, i / ARC_N);
    cum.push(cum[i - 1] + Math.hypot(q.x - prev.x, q.y - prev.y));
    prev = q;
  }
  return { ...c, R, len: Math.max(0.1, cum[ARC_N]), cum };
}

function arcU(a: Arc, sigma: number): number {
  if (sigma <= 0) return 0;
  if (sigma >= a.len) return 1;
  let i = 1;
  while (i < ARC_N && a.cum[i] < sigma) i++;
  const f = (sigma - a.cum[i - 1]) / Math.max(1e-6, a.cum[i] - a.cum[i - 1]);
  return (i - 1 + f) / ARC_N;
}

function arcPose(a: Arc, u: number) {
  return bezierPose(a, u);
}

/** Signed curvature of the arc (1/m, + = turning left). */
function arcCurvature(a: Arc, u: number): number {
  const dx = 2 * (1 - u) * (a.C.x - a.P0.x) + 2 * u * (a.P2.x - a.C.x);
  const dy = 2 * (1 - u) * (a.C.y - a.P0.y) + 2 * u * (a.P2.y - a.C.y);
  const ddx = 2 * (a.P2.x - 2 * a.C.x + a.P0.x);
  const ddy = 2 * (a.P2.y - 2 * a.C.y + a.P0.y);
  const n = Math.pow(dx * dx + dy * dy, 1.5);
  return n < 1e-6 ? 0 : (dx * ddy - dy * ddx) / n;
}

/**
 * Arc through a junction from a lane on one street to a lane on the next:
 * quadratic Bezier whose control point is where the two lane lines cross
 * (for straight-on it is the midpoint, which smooths lane-count changes).
 */
function junctionCurve(town: Town, from: { edge: number; dir: 1 | -1; lat: number }, to: { edge: number; dir: 1 | -1; lat: number }, R: number) {
  const e1 = town.edges[from.edge];
  const e2 = town.edges[to.edge];
  const node = town.nodes[from.dir === 1 ? e1.b : e1.a];
  const P0 = toWorld(town.nodes, e1, from.dir === 1 ? e1.length - R : R, from.lat);
  const P2 = toWorld(town.nodes, e2, to.dir === 1 ? R : e2.length - R, to.lat);
  let C: { x: number; y: number };
  if (e1.axis === e2.axis) C = { x: (P0.x + P2.x) / 2, y: (P0.y + P2.y) / 2 };
  else {
    const v1 = e1.axis === 'x' ? { lx: 0, ly: 1 } : { lx: -1, ly: 0 };
    const v2 = e2.axis === 'x' ? { lx: 0, ly: 1 } : { lx: -1, ly: 0 };
    C = { x: node.x + from.lat * v1.lx + to.lat * v2.lx, y: node.y + from.lat * v1.ly + to.lat * v2.ly };
  }
  return { P0, C, P2 };
}

function bezierPose(c: { P0: { x: number; y: number }; C: { x: number; y: number }; P2: { x: number; y: number } }, u: number) {
  const a = (1 - u) * (1 - u);
  const b = 2 * u * (1 - u);
  const d = u * u;
  const tx = 2 * (1 - u) * (c.C.x - c.P0.x) + 2 * u * (c.P2.x - c.C.x);
  const ty = 2 * (1 - u) * (c.C.y - c.P0.y) + 2 * u * (c.P2.y - c.C.y);
  return { x: a * c.P0.x + b * c.C.x + d * c.P2.x, y: a * c.P0.y + b * c.C.y + d * c.P2.y, h: Math.atan2(ty, tx) };
}

/** Intelligent Driver Model acceleration. */
export function idm(v: number, v0: number, gap: number, leadV: number, T = 1.4, aMax = 1.6, b = 2.5, s0 = 3): number {
  const free = 1 - Math.pow(v / Math.max(0.1, v0), 4);
  if (!Number.isFinite(gap)) return aMax * free;
  const dv = v - leadV;
  const sStar = s0 + Math.max(0, v * T + (v * dv) / (2 * Math.sqrt(aMax * b)));
  return aMax * (free - Math.pow(sStar / Math.max(0.1, gap), 2));
}

function poisson(lambda: number, rng: Rng): number {
  const L = Math.exp(-lambda);
  let k = 0;
  let p = 1;
  do {
    k++;
    p *= rng.next();
  } while (p > L && k < 10);
  return k - 1;
}

const CONFUSIONS: Partial<Record<ObjectClass, ObjectClass[]>> = {
  pedestrian_child: ['pedestrian_adult', 'dog'],
  pedestrian_adult: ['pedestrian_elderly', 'cyclist'],
  pedestrian_elderly: ['pedestrian_adult'],
  dog: ['cat', 'debris', 'pedestrian_child'],
  cat: ['debris', 'dog'],
  debris: ['pothole', 'cone'],
  pothole: ['debris'],
  cone: ['barrier', 'debris'],
  cyclist: ['motorcycle', 'pedestrian_adult'],
  motorcycle: ['cyclist'],
  tricycle: ['car', 'motorcycle'],
  jeepney: ['bus', 'car'],
  bus: ['jeepney'],
  car: ['jeepney', 'tricycle'],
  barrier: ['cone'],
};

function confuse(cls: ObjectClass, rng: Rng): ObjectClass {
  const opts = CONFUSIONS[cls];
  return opts ? rng.pick(opts) : cls;
}

/** 2D segment vs axis-aligned box (slab test). */
function segmentHitsBox(x0: number, y0: number, x1: number, y1: number, bx0: number, by0: number, bx1: number, by1: number): boolean {
  let tmin = 0;
  let tmax = 1;
  const dx = x1 - x0;
  const dy = y1 - y0;
  for (const [p, d, lo, hi] of [
    [x0, dx, bx0, bx1],
    [y0, dy, by0, by1],
  ] as const) {
    if (Math.abs(d) < 1e-9) {
      if (p < lo || p > hi) return false;
    } else {
      let t1 = (lo - p) / d;
      let t2 = (hi - p) / d;
      if (t1 > t2) [t1, t2] = [t2, t1];
      tmin = Math.max(tmin, t1);
      tmax = Math.min(tmax, t2);
      if (tmin > tmax) return false;
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// Encounters (random and scripted). Each places actors ahead of the ego.
// ---------------------------------------------------------------------------
export function spawnEncounter(w: World, kind: string, rng: Rng, scenarioId: string | null, opts: { distance?: number } = {}): boolean {
  const ego = w.ego;
  const dist = opts.distance ?? rng.range(55, 85);
  const pt = w.pointAhead(dist);
  if (!pt) return false;
  const e = w.town.edges[pt.edge];
  const dir = pt.dir;
  const egoLaneLat = pt.edge === ego.edge ? ego.lat : laneLat(e, dir, 0);
  const tag = (a: Actor) => {
    a.scenario = scenarioId ?? `random:${kind}`;
    return a;
  };
  switch (kind) {
    case 'child_occluded':
    case 'child_behind_jeepney':
    case 'child_behind_car': {
      // A large vehicle parked at the kerb, a child hidden right in front of it.
      const occCls: ObjectClass = kind === 'child_behind_car' ? 'car' : 'jeepney';
      const occ = CLASS_PROPS[occCls];
      const occLat = -dir * (e.lanes * LANE_W + occ.wid / 2 + 0.15);
      tag(w.addActor({ cls: occCls, edge: pt.edge, s: pt.s, lat: occLat, behavior: 'parked', dir }));
      const childS = pt.s + dir * (occ.len / 2 + 0.6);
      const child = tag(
        w.addActor({
          cls: 'pedestrian_child',
          edge: pt.edge,
          s: childS,
          lat: occLat + dir * 0.0,
          behavior: 'wait_hidden',
          dir,
          data: { late: true, runSpeed: rng.range(2.6, 3.4) },
        }),
      );
      // The child is completely hidden behind the jeepney (shorter than it) until it runs out.
      child.lat = -dir * (e.lanes * LANE_W + 0.9);
      return true;
    }
    case 'jaywalk':
    case 'elderly': {
      const cls: ObjectClass = kind === 'elderly' ? 'pedestrian_elderly' : rng.chance(0.25) ? 'pedestrian_child' : 'pedestrian_adult';
      const side = rng.chance(0.5) ? 1 : -1;
      const a = tag(w.addActor({ cls, edge: pt.edge, s: pt.s, lat: side * (edgeHalfWidth(e) + 0.8), behavior: 'cat_wait', timer: rng.range(0, 1.5) }));
      // reuse the "wait then cross" behaviour with walking speed
      a.behavior = 'wait_hidden';
      a.data.triggerGap = 45;
      a.data.runSpeed = CLASS_PROPS[cls].speed * rng.range(0.9, 1.1);
      return true;
    }
    case 'dog':
    case 'dog_crossing': {
      const side = rng.chance(0.5) ? 1 : -1;
      const a = tag(w.addActor({ cls: 'dog', edge: pt.edge, s: pt.s, lat: side * (edgeHalfWidth(e) + 0.5), behavior: 'wait_hidden', dir }));
      a.data.triggerGap = 40;
      a.data.runSpeed = rng.range(2.2, 3.5);
      return true;
    }
    case 'cat': {
      const side = rng.chance(0.5) ? 1 : -1;
      const a = tag(w.addActor({ cls: 'cat', edge: pt.edge, s: pt.s, lat: side * (edgeHalfWidth(e) + 0.4), behavior: 'wait_hidden', dir }));
      a.data.triggerGap = 30;
      a.data.runSpeed = rng.range(3.2, 4.4);
      return true;
    }
    case 'debris': {
      tag(w.addActor({ cls: 'debris', edge: pt.edge, s: pt.s, lat: egoLaneLat + rng.range(-0.4, 0.4), behavior: 'static', dir }));
      return true;
    }
    case 'pothole': {
      tag(w.addActor({ cls: 'pothole', edge: pt.edge, s: pt.s, lat: egoLaneLat + rng.range(-0.4, 0.4), behavior: 'static', dir }));
      return true;
    }
    case 'cones': {
      for (let k = 0; k < 6; k++) tag(w.addActor({ cls: 'cone', edge: pt.edge, s: pt.s + dir * k * 3.5, lat: egoLaneLat, behavior: 'static', dir }));
      tag(w.addActor({ cls: 'barrier', edge: pt.edge, s: pt.s - dir * 2, lat: egoLaneLat, behavior: 'static', dir }));
      return true;
    }
    case 'double_parked': {
      const a = tag(w.addActor({ cls: 'jeepney', edge: pt.edge, s: pt.s, lat: laneLat(e, dir, kerbLane(e)), behavior: 'double_parked', dir, lane: kerbLane(e), timer: rng.range(20, 40) }));
      a.data.leaves = true;
      return true;
    }
    case 'cyclist': {
      tag(w.addActor({ cls: 'cyclist', edge: pt.edge, s: pt.s, lat: laneLat(e, dir, kerbLane(e)) - dir * 1.0, behavior: 'drive', dir, lane: kerbLane(e), vs: dir * 4, targetSpeed: 4.2, data: { nextStop: 999 } }));
      return true;
    }
    case 'motorcycle_cut': {
      tag(w.addActor({ cls: 'motorcycle', edge: pt.edge, s: pt.s, lat: egoLaneLat, behavior: 'drive', dir, lane: ego.lane, vs: dir * 6, targetSpeed: 7, data: { nextStop: 999 } }));
      return true;
    }
    default:
      return false;
  }
}
