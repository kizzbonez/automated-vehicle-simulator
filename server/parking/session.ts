// One live parking session of a fleet vehicle. The AI driver (the same network
// that drives on the road) steers, shifts and works the pedals inside the lot:
//   enter  - follow the lot route from the street into the aisle
//   park   - reverse into the reserved bay and select P
//   parked - wait
//   exit   - drive out of the bay, along the aisle and back onto the street
// The parking instructor (a fixed manoeuvre plus route following) computes what a
// careful driver would do at every step. It labels training data, and drives only
// in headless instructor runs. An ultrasonic safety stop (Path B for parking) brakes
// the car if something is closer than 0.2 m in the direction of travel, or if the next
// 0.4 s of the commanded motion would touch an obstacle - whatever the AI commands.

import { boxesOverlap, CAR, lotBays, lotWalls, parkedCarBox, worldToLot, type Bay, type Box, type TownLot } from '../../shared/parking';
import { controlFeaturize, controlForward, GEARS, PREVIEW_DISTANCES, type ControlInput, type ControlOutput, type ControlWeights, type Gear } from '../../shared/control';
import { argmax } from '../../shared/features';
import { Rng } from '../../shared/rng';
import { carBox, clearance, evaluateFinal, newMemory, policyStep, type CarState, type ParkEnv, type ParkParams, type PolicyMemory } from './sim';

export type SessionPhase = 'enter' | 'park' | 'parked' | 'exit' | 'done';

/** The instructor's parking manoeuvre (found earlier by policy search in the parking simulator). */
export const INSTRUCTOR_PARK: ParkParams = { laneY: 0.33, passDist: 3.35, revSpeed: 1.57, revSteer: 0.59, straighten: 0.08, kLat: 0.18, kHead: 0.74, stopOffset: 0.65, pullFwd: 1.55 };

export interface LotCommand {
  steer: number;
  /** Longitudinal acceleration (m/s^2, + = forward). */
  accel: number;
  gear: Gear;
}

export interface ParkingSession {
  lot: TownLot;
  bay: Bay;
  env: ParkEnv;
  phase: SessionPhase;
  car: CarState;
  gear: Gear;
  gearT: number;
  mem: PolicyMemory;
  path: { x: number; y: number }[];
  pathIdx: number;
  t: number;
  phaseT: number;
  parkedFor: number;
  ultrasonicStops: number;
  ultrasonicActive: boolean;
  result: 'parked' | 'failed' | 'collision' | null;
  /** Where to rejoin the street (lot frame), and the street direction. */
  exitTarget: { x: number; y: number } | null;
  exitDir: 1 | -1;
  lastAccel: number;
  stuckFor: number;
  exitReplans: number;
  assisted: boolean;
  roadJoin: { x: number; y: number; h: number } | null;
  /** Obstacle outline points for the 360-degree LiDAR (lot frame). */
  scanPoints: { x: number; y: number }[];
  /** Planned parking manoeuvre (rear-axle path with forward / reverse segments). */
  plan: ParkPlan | null;
  /** Time of the last re-plan (s, session clock). */
  planT: number;
}

/** A planned parking manoeuvre, like the path an automatic parking system draws. */
export interface ParkPlan {
  pts: { x: number; y: number; h: number; dir: 1 | -1 }[];
  /** Segments of constant direction: [start, end] point indices. */
  segs: { start: number; end: number; dir: 1 | -1 }[];
  seg: number;
  idx: number;
}

const wrap = (a: number) => {
  while (a > Math.PI) a -= 2 * Math.PI;
  while (a < -Math.PI) a += 2 * Math.PI;
  return a;
};
const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);

/** Sampled quadratic Bezier P0 -> C -> P2. */
function bezier(p0: { x: number; y: number }, c: { x: number; y: number }, p2: { x: number; y: number }, n = 24) {
  const out: { x: number; y: number }[] = [];
  for (let i = 0; i <= n; i++) {
    const u = i / n;
    out.push({ x: (1 - u) ** 2 * p0.x + 2 * u * (1 - u) * c.x + u * u * p2.x, y: (1 - u) ** 2 * p0.y + 2 * u * (1 - u) * c.y + u * u * p2.y });
  }
  return out;
}

/** Intersection of two lines given by point + heading (falls back to the midpoint). */
function corner(p: { x: number; y: number }, hp: number, q: { x: number; y: number }, hq: number) {
  const d1 = { x: Math.cos(hp), y: Math.sin(hp) };
  const d2 = { x: Math.cos(hq), y: Math.sin(hq) };
  const den = d1.x * d2.y - d1.y * d2.x;
  if (Math.abs(den) < 1e-3) return { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 };
  const t = ((q.x - p.x) * d2.y - (q.y - p.y) * d2.x) / den;
  return { x: p.x + d1.x * t, y: p.y + d1.y * t };
}

/** Route points at most `step` metres apart (route following never latches onto a point behind the car). */
function densify(path: { x: number; y: number }[], step = 1): { x: number; y: number }[] {
  const out = [path[0]];
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1];
    const b = path[i];
    const n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / step));
    for (let k = 1; k <= n; k++) out.push({ x: a.x + ((b.x - a.x) * k) / n, y: a.y + ((b.y - a.y) * k) / n });
  }
  return out;
}

export function buildLotObstacles(lot: TownLot, occupied: Set<string>): Box[] {
  const obstacles: Box[] = [...lotWalls(lot.spec)];
  for (const b of lotBays(lot.spec)) if (occupied.has(`${b.row}${b.index}`)) obstacles.push(parkedCarBox(lot.spec, b));
  return obstacles;
}

/** Outline points of the obstacles, about every metre (what the roof LiDAR returns). */
export function scanPointsOf(obstacles: Box[]): { x: number; y: number }[] {
  const pts: { x: number; y: number }[] = [];
  for (const o of obstacles) {
    const c = Math.cos(o.h);
    const s = Math.sin(o.h);
    const nl = Math.max(1, Math.ceil(o.len));
    const nw = Math.max(1, Math.ceil(o.wid));
    const edges: [number, number, number, number, number][] = [
      [-o.len / 2, -o.wid / 2, o.len / 2, -o.wid / 2, nl],
      [-o.len / 2, o.wid / 2, o.len / 2, o.wid / 2, nl],
      [-o.len / 2, -o.wid / 2, -o.len / 2, o.wid / 2, nw],
      [o.len / 2, -o.wid / 2, o.len / 2, o.wid / 2, nw],
    ];
    for (const [u0, v0, u1, v1, n] of edges) {
      for (let i = 0; i <= n; i++) {
        const u = u0 + ((u1 - u0) * i) / n;
        const v = v0 + ((v1 - v0) * i) / n;
        pts.push({ x: o.cx + u * c - v * s, y: o.cy + u * s + v * c });
      }
    }
  }
  return pts;
}

function makeSession(lot: TownLot, bay: Bay, obstacles: Box[], car: CarState, path: { x: number; y: number }[]): ParkingSession {
  const side: 1 | -1 = bay.row === 'left' ? 1 : -1;
  const env: ParkEnv = { spec: lot.spec, bay, obstacles, target: { x: bay.cx, y: bay.cy, h: side === 1 ? -Math.PI / 2 : Math.PI / 2 }, side };
  return { lot, bay, env, phase: 'enter', car, gear: 'D', gearT: 0, mem: newMemory(), path, pathIdx: 0, t: 0, phaseT: 0, parkedFor: 0, ultrasonicStops: 0, ultrasonicActive: false, result: null, exitTarget: null, exitDir: 1, lastAccel: 0, stuckFor: 0, exitReplans: 0, assisted: false, roadJoin: null, scanPoints: scanPointsOf(obstacles), plan: null, planT: 0 };
}

/** Entry route from the car's pose to the aisle, ending a little into the lot. */
function entryPath(car: CarState, aisleY: number) {
  const end = { x: 3, y: aisleY };
  const path = bezier({ x: car.x, y: car.y }, corner({ x: car.x, y: car.y }, car.h, end, 0), end);
  path.push({ x: 6, y: aisleY });
  return densify(path);
}

/** Start a session when the car (world pose of its centre) reaches the lot entrance. */
export function startSession(lot: TownLot, occupied: Set<string>, world: { x: number; y: number; h: number; v: number }, rng: Rng): ParkingSession | null {
  const free = lotBays(lot.spec).filter((b) => b.index >= 2 && !occupied.has(`${b.row}${b.index}`));
  if (!free.length) return null;
  // Prefer bays near the entrance, a little randomness for variety.
  free.sort((a, b) => a.index - b.index + (rng.next() - 0.5) * 3);
  const bay = free[0];
  occupied.add(`${bay.row}${bay.index}`); // reserve it
  const obstacles = buildLotObstacles(lot, new Set([...occupied].filter((k) => k !== `${bay.row}${bay.index}`)));
  const p = worldToLot(lot, world.x, world.y, world.h);
  const car: CarState = { x: p.x - CAR.axleToCenter * Math.cos(p.h), y: p.y - CAR.axleToCenter * Math.sin(p.h), h: wrap(p.h), v: world.v, steer: 0 };
  return makeSession(lot, bay, obstacles, car, entryPath(car, -lot.spec.aisle / 2));
}

/** A headless practice session (training data and parking tests). */
export function practiceSession(lot: TownLot, bay: Bay, obstacles: Box[], start: CarState): ParkingSession {
  return makeSession(lot, bay, obstacles, { ...start }, entryPath(start, -lot.spec.aisle / 2));
}

/** Pure pursuit along the session path (forward only). */
function pursue(s: ParkingSession, speed: number): { steer: number; v: number; remaining: number } {
  const c = s.car;
  let best = s.pathIdx;
  let bestD = Infinity;
  for (let i = s.pathIdx; i < Math.min(s.path.length, s.pathIdx + 40); i++) {
    const d = Math.hypot(s.path[i].x - c.x, s.path[i].y - c.y);
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  s.pathIdx = best;
  const ld = 2.6;
  let target = s.path[s.path.length - 1];
  for (let i = best; i < s.path.length; i++) {
    if (Math.hypot(s.path[i].x - c.x, s.path[i].y - c.y) >= ld) {
      target = s.path[i];
      break;
    }
  }
  const alpha = wrap(Math.atan2(target.y - c.y, target.x - c.x) - c.h);
  const steer = clamp(Math.atan2(2 * CAR.wheelbase * Math.sin(alpha), ld), -CAR.maxSteer, CAR.maxSteer);
  const last = s.path[s.path.length - 1];
  const remaining = Math.hypot(last.x - c.x, last.y - c.y);
  return { steer, v: Math.min(speed, 0.6 + remaining * 0.5), remaining };
}

export function planExit(s: ParkingSession, roadJoin: { x: number; y: number; h: number }, dir: 1 | -1, extra = 0): void {
  const c = s.car;
  const aisleY = -s.lot.spec.aisle / 2;
  const fwd = { x: Math.cos(c.h), y: Math.sin(c.h) };
  // Drive straight out until the rear is clear of the bay, then turn towards the exit.
  const outDist = Math.max(0.5, Math.abs(aisleY - c.y) - 0.3) + extra;
  const out = { x: c.x + fwd.x * outDist, y: c.y + fwd.y * outDist };
  const aislePt = { x: Math.max(2, s.bay.cx - 6), y: aisleY };
  const join = worldToLot(s.lot, roadJoin.x, roadJoin.y, roadJoin.h);
  const path = [{ x: c.x, y: c.y }, out];
  path.push(...bezier(out, corner(out, c.h, aislePt, Math.PI), aislePt, 16).slice(1));
  const entry = { x: 0, y: aisleY };
  path.push(entry);
  path.push(...bezier(entry, corner(entry, Math.PI, join, join.h), join, 20).slice(1));
  s.path = densify(path);
  s.pathIdx = 0;
  s.exitTarget = join;
  s.exitDir = dir;
  s.roadJoin = roadJoin;
}

/** Point on the session route `dist` metres ahead of the car (extended straight past its end). */
function routeAhead(s: ParkingSession, dist: number): { x: number; y: number } {
  const c = s.car;
  let acc = 0;
  let prev = { x: c.x, y: c.y };
  for (let i = Math.max(1, s.pathIdx); i < s.path.length; i++) {
    const p = s.path[i];
    const seg = Math.hypot(p.x - prev.x, p.y - prev.y);
    if (acc + seg >= dist) {
      const f = (dist - acc) / Math.max(1e-6, seg);
      return { x: prev.x + (p.x - prev.x) * f, y: prev.y + (p.y - prev.y) * f };
    }
    acc += seg;
    prev = p;
  }
  const n = s.path.length;
  const a = s.path[Math.max(0, n - 2)];
  const b = s.path[n - 1];
  const L = Math.max(1e-6, Math.hypot(b.x - a.x, b.y - a.y));
  return { x: b.x + ((b.x - a.x) / L) * (dist - acc), y: b.y + ((b.y - a.y) / L) * (dist - acc) };
}

/**
 * Parking planner: simulate the parking manoeuvre from the car's current pose and record the
 * rear-axle path with its forward / reverse segments (null if the manoeuvre would not work).
 */
export function planPark(s: ParkingSession, startPhase: PolicyMemory['phase'] = 'approach'): ParkPlan | null {
  const ghost: CarState = { ...s.car, steer: s.car.steer };
  const mem = newMemory();
  mem.phase = startPhase;
  let gear: Gear = s.gear === 'R' ? 'R' : 'D';
  const raw: { x: number; y: number; h: number; dir: 1 | -1 }[] = [];
  let lastDir: 1 | -1 = 1;
  for (let i = 0; i < 1200; i++) {
    const c = policyStep(INSTRUCTOR_PARK, s.env, ghost, mem, 0.1);
    if (c.v > 0.01) gear = 'D';
    else if (c.v < -0.01) gear = 'R';
    lotPhysics(ghost, { steer: c.steer, accel: clamp(2.5 * (c.v - ghost.v), -3, 1.5), gear }, 0.1);
    if (s.env.obstacles.some((o) => boxesOverlap(carBox(ghost), o))) return null;
    if (Math.abs(ghost.v) > 0.02) lastDir = ghost.v > 0 ? 1 : -1;
    const prev = raw[raw.length - 1];
    if (!prev || Math.hypot(ghost.x - prev.x, ghost.y - prev.y) >= 0.12 || prev.dir !== lastDir) raw.push({ x: ghost.x, y: ghost.y, h: ghost.h, dir: lastDir });
    if (mem.phase === 'done' && Math.abs(ghost.v) < 0.05) break;
  }
  if (mem.phase !== 'done') return null;
  const segs: ParkPlan['segs'] = [];
  raw.forEach((p, i) => {
    const last = segs[segs.length - 1];
    if (!last || last.dir !== p.dir) segs.push({ start: i, end: i, dir: p.dir });
    else last.end = i;
  });
  const usable = segs.filter((g) => g.end > g.start);
  return usable.length ? { pts: raw, segs: usable, seg: 0, idx: 0 } : null;
}

/** Re-plan from wherever the car is now (the manoeuvre may start with a forward or a reverse move). */
export function replanPark(s: ParkingSession): ParkPlan | null {
  // Reversing already (or nearly in the bay): plan the reversing part first.
  const order = s.gear === 'R' || s.car.v < -0.05 ? (['reverse', 'align', 'approach'] as const) : (['approach', 'reverse', 'align'] as const);
  for (const phase of order) {
    const p = planPark(s, phase);
    if (p) return p;
  }
  return null;
}

/** Where the car is on the planned manoeuvre: nearest point, distance to the segment end, target point. */
function planState(s: ParkingSession, plan: ParkPlan, lookahead: number) {
  const c = s.car;
  const seg = plan.segs[Math.min(plan.seg, plan.segs.length - 1)];
  let best = Math.max(plan.idx, seg.start);
  let bestD = Infinity;
  for (let i = best; i <= Math.min(seg.end, best + 40); i++) {
    const d = Math.hypot(plan.pts[i].x - c.x, plan.pts[i].y - c.y);
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  plan.idx = best;
  let remaining = 0;
  for (let i = best; i < seg.end; i++) remaining += Math.hypot(plan.pts[i + 1].x - plan.pts[i].x, plan.pts[i + 1].y - plan.pts[i].y);
  const along = (d: number) => {
    let acc = 0;
    for (let i = best; i < seg.end; i++) {
      const a = plan.pts[i];
      const b = plan.pts[i + 1];
      const l = Math.hypot(b.x - a.x, b.y - a.y);
      if (acc + l >= d) {
        const f = (d - acc) / Math.max(1e-6, l);
        return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f };
      }
      acc += l;
    }
    // Past the end: continue along the final direction of travel.
    const e = plan.pts[seg.end];
    const hd = e.h + (seg.dir < 0 ? Math.PI : 0);
    return { x: e.x + Math.cos(hd) * (d - acc), y: e.y + Math.sin(hd) * (d - acc) };
  };
  return { seg, nearest: plan.pts[best], dist: bestD, remaining, along, last: plan.seg >= plan.segs.length - 1 };
}

/** Pure pursuit for the rear axle, forwards or in reverse. */
function pursuePoint(c: CarState, t: { x: number; y: number }, dir: 1 | -1): number {
  const ld = Math.max(0.5, Math.hypot(t.x - c.x, t.y - c.y));
  const alpha = wrap(Math.atan2(t.y - c.y, t.x - c.x) - (c.h + (dir < 0 ? Math.PI : 0)));
  const steer = Math.atan2(2 * CAR.wheelbase * Math.sin(alpha), ld) * dir;
  return clamp(steer, -CAR.maxSteer, CAR.maxSteer);
}

/** 360-degree LiDAR in the lot: free distance per 30-degree sector from the obstacle outlines. */
export function lotLidar(s: ParkingSession): { dist: number[]; closing: number[] } {
  const box = carBox(s.car);
  const c = Math.cos(box.h);
  const sn = Math.sin(box.h);
  const dist = new Array(12).fill(40);
  for (const p of s.scanPoints) {
    const dx = p.x - box.cx;
    const dy = p.y - box.cy;
    if (Math.abs(dx) > 41 || Math.abs(dy) > 41) continue;
    const fx = dx * c + dy * sn;
    const fy = -dx * sn + dy * c;
    const ang = Math.atan2(fy, fx);
    const k = ((Math.round(ang / (Math.PI / 6)) % 12) + 12) % 12;
    const ca = Math.abs(Math.cos(ang));
    const sa = Math.abs(Math.sin(ang));
    const rEgo = Math.min(ca > 1e-3 ? CAR.len / 2 / ca : 99, sa > 1e-3 ? CAR.wid / 2 / sa : 99);
    dist[k] = Math.min(dist[k], Math.max(0, Math.hypot(fx, fy) - rEgo));
  }
  return { dist, closing: new Array(12).fill(0) };
}

/** Ultrasonic parking sensors: distance to the nearest obstacle ahead / behind (m, up to 1.5). */
function ultrasonic(s: ParkingSession, dir: 1 | -1): number {
  const d = clearance(s.env, s.car, dir);
  return d >= 9 ? 1.5 : d;
}

/** AI driver inputs inside the lot (same network and feature vector as on the road). */
export function lotControlInput(s: ParkingSession, o: { sensorsOk: boolean; lidarOn: boolean }): ControlInput {
  const box = carBox(s.car);
  const c = Math.cos(box.h);
  const sn = Math.sin(box.h);
  const following = s.phase === 'enter' || s.phase === 'exit';
  let preview = PREVIEW_DISTANCES.map((d) => {
    if (!following) return 0;
    const p = routeAhead(s, d);
    return -(p.x - box.cx) * sn + (p.y - box.cy) * c;
  });
  let pathDir = following ? 1 : 0;
  let pathStopGap = 0;
  let pathHeadingError = 0;
  if (following) {
    const last = s.path[s.path.length - 1];
    pathStopGap = Math.hypot(last.x - s.car.x, last.y - s.car.y);
    const a = routeAhead(s, 1);
    pathHeadingError = wrap(Math.atan2(a.y - s.car.y, a.x - s.car.x) - s.car.h);
  } else if (s.phase === 'park' && s.plan && s.plan.segs.length) {
    // The planned manoeuvre: preview points along the direction of travel (rear-axle frame).
    const ps = planState(s, s.plan, 0);
    const ca = Math.cos(s.car.h);
    const sa = Math.sin(s.car.h);
    preview = [1, 2, 3.5, 5.5].map((d) => {
      const p = ps.along(d);
      return -(p.x - s.car.x) * sa + (p.y - s.car.y) * ca;
    });
    pathDir = ps.seg.dir;
    pathStopGap = ps.remaining;
    pathHeadingError = wrap(ps.nearest.h - s.car.h);
  }
  const tx = s.env.target.x - box.cx;
  const ty = s.env.target.y - box.cy;
  const lidar = o.lidarOn ? lotLidar(s) : { dist: new Array(12).fill(40), closing: new Array(12).fill(0) };
  return {
    speed: Math.abs(s.car.v),
    mapSpeedLimit: 10 / 3.6,
    rememberedLimit: 10 / 3.6,
    night: false,
    visibilityLoss: 0,
    sensorsOk: o.sensorsOk,
    perceptionValid: true,
    hazardProbs: [1, 0, 0],
    hazardConfidence: 1,
    hazardGap: null,
    hazardTtc: null,
    hazardClosing: 0,
    hazardTracked: false,
    leadGap: null,
    leadClosing: 0,
    light: null,
    sign: null,
    stopGap: null,
    stopHold: false,
    turnAhead: null,
    preview,
    lane: null,
    targetLaneDelta: 0,
    steering: s.car.steer,
    blockedTime: 0,
    waitTime: 0,
    slowLeadTime: 0,
    leftLaneFree: false,
    rightLaneFree: false,
    canLeft: false,
    canRight: false,
    oncomingClear: 0,
    oncomingClose: false,
    inOncoming: false,
    ownLaneClear: true,
    ownBlockedBeside: false,
    blockerAhead: false,
    roomToPass: 0,
    nearJunction: false,
    laneChangeBlocked: false,
    lidarDist: lidar.dist,
    lidarClosing: lidar.closing,
    parking: {
      goalExit: s.phase === 'exit' || s.phase === 'done',
      bayX: tx * c + ty * sn,
      bayY: -tx * sn + ty * c,
      bayHeading: wrap(s.env.target.h - s.car.h),
      gear: s.gear,
      timeInGear: s.gearT,
      speedSigned: s.car.v,
      ultrasonicFront: ultrasonic(s, 1),
      ultrasonicRear: ultrasonic(s, -1),
      pathDir,
      pathStopGap,
      pathHeadingError,
    },
    objects: [],
  };
}

/** Kinematic bicycle model with gear and acceleration limits (rear axle, lot frame). */
export function lotPhysics(s: CarState, cmd: LotCommand, dt: number): number {
  const steerRate = 1.4;
  s.steer += clamp(cmd.steer - s.steer, -steerRate * dt, steerRate * dt);
  s.steer = clamp(s.steer, -CAR.maxSteer, CAR.maxSteer);
  let a = clamp(cmd.accel, -3, 1.5);
  // The transmission: P holds the car; D cannot roll backwards, R cannot roll forwards.
  if (cmd.gear === 'P') a = clamp(-s.v / dt, -3, 3);
  else if (cmd.gear === 'D' && s.v < 0) a = Math.min(3, -s.v / dt);
  else if (cmd.gear === 'R' && s.v > 0) a = Math.max(-3, -s.v / dt);
  s.v += a * dt;
  if (cmd.gear === 'D') s.v = Math.max(0, s.v);
  if (cmd.gear === 'R') s.v = Math.min(0, s.v);
  // Drivetrain speed limiters in the lot (like a real car's reverse limiter): 11 km/h forward, 5.4 km/h in reverse.
  s.v = clamp(s.v, -1.5, 3.0);
  s.x += s.v * Math.cos(s.h) * dt;
  s.y += s.v * Math.sin(s.h) * dt;
  s.h = wrap(s.h + (s.v / CAR.wheelbase) * Math.tan(s.steer) * dt);
  return a;
}

export interface SessionTick {
  steer: number;
  v: number;
  accel: number;
  gear: Gear;
  maneuver: string;
  ultrasonic: boolean;
  collision: boolean;
  finished: boolean;
  /** What the parking instructor would have done (training label). */
  instructor: LotCommand;
}

/** Pose good enough to count as parked (same test as the parking simulator). */
export function parkedWell(s: ParkingSession): boolean {
  const f = evaluateFinal(s.env, s.car);
  return f.lat < 0.35 && f.headErr < 0.12 && f.depthErr < 0.6;
}

/** The parking instructor: steering, acceleration and gear for this moment. */
function instructor(s: ParkingSession, dt: number, trafficClear: boolean): { cmd: LotCommand; maneuver: string; done: boolean } {
  const bayName = `${s.bay.row === 'left' ? 'L' : 'R'}${s.bay.index + 1}`;
  let steer = s.car.steer;
  let vT = 0;
  let maneuver = '';
  let gear: Gear = s.gear;
  let done = false;
  if (s.phase === 'enter') {
    const p = pursue(s, 3);
    steer = p.steer;
    vT = p.v;
    maneuver = `Entering ${s.lot.name}`;
  } else if (s.phase === 'park' && s.plan && s.plan.segs.length) {
    // Follow the planned manoeuvre: pure pursuit on the current segment, stop at its end,
    // change gear, and select P at the end of the last segment.
    let plan = s.plan;
    let ps = planState(s, plan, 0);
    // Off the planned path (or turned away from it): the planner draws a new path from here.
    if ((ps.dist > 0.6 || Math.abs(wrap(ps.nearest.h - s.car.h)) > 0.35) && s.t - s.planT > 1) {
      s.planT = s.t;
      const np = replanPark(s);
      if (np) {
        s.plan = plan = np;
        ps = planState(s, plan, 0);
      }
    }
    // Next segment: stopped near the switch point, or already shifted into its gear there.
    const next = plan.segs[plan.seg + 1];
    const stopped = Math.abs(s.car.v) < 0.05;
    if (next && ((ps.remaining < 0.15 && stopped) || (ps.remaining < 1.0 && (stopped || (next.dir < 0 ? s.gear === 'R' : s.gear === 'D'))))) {
      plan.seg++;
      plan.idx = plan.segs[plan.seg].start;
      ps = planState(s, plan, 0);
    }
    const dir = ps.seg.dir;
    done = ps.last && ps.remaining < 0.25 && stopped;
    steer = pursuePoint(s.car, ps.along(1.6), dir);
    const vmax = dir > 0 ? 1.4 : 1.1;
    // Smooth speed profile: slow down gradually into the stop point.
    vT = ps.remaining < 0.1 ? 0 : dir * Math.min(vmax, 0.1 + 0.9 * Math.sqrt(ps.remaining));
    maneuver = done ? `Stopping (bay ${bayName})` : dir < 0 ? `Reversing into bay ${bayName}` : plan.seg === 0 ? `Approaching bay ${bayName}` : 'Pulling forward (multi-point turn)';
    gear = done ? 'P' : dir < 0 ? 'R' : 'D';
    return { cmd: { steer, accel: clamp(2.5 * (vT - s.car.v), -3, 1.5), gear }, maneuver, done };
  } else if (s.phase === 'park') {
    const c = policyStep(INSTRUCTOR_PARK, s.env, s.car, s.mem, dt);
    steer = c.steer;
    vT = c.v;
    const ph = s.mem.phase;
    done = ph === 'done';
    maneuver = ph === 'approach' ? `Approaching bay ${bayName}` : ph === 'reverse' ? `Reversing into bay ${bayName}` : ph === 'align' ? `Aligning in bay ${bayName}` : ph === 'pull' ? 'Pulling forward (multi-point turn)' : `Stopping (bay ${bayName})`;
  } else if (s.phase === 'parked') {
    steer = 0;
    maneuver = s.result === 'failed' ? 'Parking failed - operator assistance' : `Parked in bay ${bayName}`;
  } else if (s.phase === 'exit') {
    const p = pursue(s, 2.4);
    steer = p.steer;
    vT = trafficClear ? p.v : 0;
    maneuver = trafficClear ? 'Leaving the parking lot' : 'Waiting for a gap in traffic';
  }
  if (s.phase === 'parked' || done) gear = 'P';
  else gear = vT < -0.01 ? 'R' : vT > 0.01 ? 'D' : s.gear === 'P' ? 'D' : s.gear;
  // Smooth speed control (a learnable function of the speed error, not bang-bang).
  void dt;
  return { cmd: { steer, accel: clamp(2.5 * (vT - s.car.v), -3, 1.5), gear }, maneuver, done };
}

export function stepSession(s: ParkingSession, dt: number, opts: { ultrasonic: boolean; dwell: number; trafficClear?: boolean; command?: LotCommand | null; noise?: { steer: number; accel: number }; blend?: number }): SessionTick {
  s.t += dt;
  s.phaseT += dt;
  const ins = instructor(s, dt, opts.trafficClear !== false);
  let cmd: LotCommand = opts.command ? { ...opts.command } : { ...ins.cmd };
  // Training-data runs: perturb the instructor's command (the label stays the clean command).
  if (!opts.command && opts.noise) cmd = { ...cmd, steer: cmd.steer + opts.noise.steer, accel: cmd.accel + opts.noise.accel };
  // DAgger warm-up: blend the instructor into the AI's command.
  const bl = opts.blend ?? 0;
  if (opts.command && bl > 0) cmd = { steer: cmd.steer + bl * (ins.cmd.steer - cmd.steer), accel: cmd.accel + bl * (ins.cmd.accel - cmd.accel), gear: bl >= 0.5 ? ins.cmd.gear : cmd.gear };
  if (s.phase === 'parked') cmd = { steer: 0, accel: 0, gear: 'P' };
  // Ultrasonic safety stop (Path B for parking): brake-only, whatever the driver commands.
  let ultrasonicStop = false;
  const moving = cmd.gear !== 'P' && (Math.abs(s.car.v) > 0.01 || Math.abs(cmd.accel) > 0.05);
  if (opts.ultrasonic && moving && s.car.x > -1) {
    const probe: CarState = { ...s.car };
    for (let k = 0; k < 4; k++) lotPhysics(probe, cmd, 0.1);
    const dir: 1 | -1 = cmd.gear === 'R' || s.car.v < -0.01 ? -1 : 1;
    const predicted = s.env.obstacles.some((o) => boxesOverlap(carBox(probe), o, 0.05));
    if (clearance(s.env, s.car, dir) < 0.2 || predicted) {
      ultrasonicStop = true;
      cmd = { steer: cmd.steer, accel: clamp(-s.car.v / dt, -3, 3), gear: cmd.gear };
      if (!s.ultrasonicActive) s.ultrasonicStops++;
    }
  }
  s.ultrasonicActive = ultrasonicStop;
  s.stuckFor = ultrasonicStop ? s.stuckFor + dt : 0;
  // Leaving: if the safety stop keeps blocking the planned route, re-plan a wider exit.
  if (s.phase === 'exit' && s.stuckFor > 2.5 && s.roadJoin) {
    if (s.exitReplans < 3) {
      s.exitReplans++;
      planExit(s, s.roadJoin, s.exitDir, -0.6 * s.exitReplans);
    }
    s.stuckFor = 0;
  }
  const prevGear = s.gear;
  const accel = lotPhysics(s.car, cmd, dt);
  s.lastAccel = accel;
  s.gear = cmd.gear;
  s.gearT = s.gear === prevGear ? s.gearT + dt : 0;
  const collision = s.env.obstacles.some((o) => boxesOverlap(carBox(s.car), o));
  if (collision) s.result = 'collision';
  // Mission progress (where the car is asked to go - not how it drives there).
  if (s.phase === 'enter') {
    const last = s.path[s.path.length - 1];
    if (Math.hypot(last.x - s.car.x, last.y - s.car.y) < 2.5) {
      s.phase = 'park';
      s.phaseT = 0;
      s.mem = newMemory();
      s.plan = planPark(s);
    }
  } else if (s.phase === 'park') {
    const stoppedInP = s.gear === 'P' && Math.abs(s.car.v) < 0.05;
    if (stoppedInP) {
      s.phase = 'parked';
      s.phaseT = 0;
      s.result = parkedWell(s) ? 'parked' : 'failed';
      if (s.result === 'failed') s.assisted = true;
    } else if (s.phaseT > 90 || s.stuckFor > 10) {
      s.phase = 'parked';
      s.phaseT = 0;
      s.result = 'failed';
      s.assisted = true;
    }
  } else if (s.phase === 'parked') {
    s.parkedFor += dt;
  } else if (s.phase === 'exit') {
    const last = s.path[s.path.length - 1];
    if (Math.hypot(last.x - s.car.x, last.y - s.car.y) < 1.2 || s.phaseT > 60) s.phase = 'done';
  }
  return { steer: s.car.steer, v: s.car.v, accel, gear: s.gear, maneuver: ins.maneuver, ultrasonic: ultrasonicStop, collision, finished: s.phase === 'done', instructor: ins.cmd };
}

/** The AI driver network's command inside the lot (the same network as on the road). */
export function aiLotCommand(net: ControlWeights, s: ParkingSession, o: { sensorsOk: boolean; lidarOn: boolean }): { x: number[]; out: ControlOutput; cmd: LotCommand } {
  const x = controlFeaturize(lotControlInput(s, o));
  const out = controlForward(net, x);
  const gear = GEARS[argmax(out.gear)];
  // The pedal output is relative to the gear: in R, "accelerate" means speed up backwards.
  return { x, out, cmd: { steer: out.steer, accel: gear === 'R' ? -out.accel : out.accel, gear } };
}
