// Parking-lot helpers and the parking instructor's manoeuvre.
//
// The instructor's manoeuvre is a small controller with phases:
//   approach  - drive along the aisle at a chosen lateral position until the
//               rear axle is `passDist` past the target bay
//   reverse   - reverse with steering `revSteer` until the heading is within
//               `straighten` of the bay direction
//   align     - reverse into the bay with feedback steering (gains kLat, kHead)
//               until the car is deep enough (`stopOffset`)
//   pull fwd  - if the rear is about to touch something while turning, drive
//               forward for `pullFwd` s with opposite steering (multi-point turn)
// Its parameters were found by policy search in this simulator. It only labels
// training data for the AI driver network (and drives in headless instructor runs).

import { boxCorners, boxesOverlap, CAR, type Bay, type Box, type LotSpec } from '../../shared/parking';

export const PARAM_NAMES = ['laneY', 'passDist', 'revSpeed', 'revSteer', 'straighten', 'kLat', 'kHead', 'stopOffset', 'pullFwd'] as const;
export type ParamName = (typeof PARAM_NAMES)[number];
export type ParkParams = Record<ParamName, number>;

export interface ParkEnv {
  spec: LotSpec;
  bay: Bay;
  obstacles: Box[];
  /** Car centre target. */
  target: { x: number; y: number; h: number };
  /** +1: bay on the left of the aisle; -1: right (policy runs in a mirrored frame). */
  side: 1 | -1;
}

export interface CarState {
  /** Rear-axle pose in the lot frame. */
  x: number;
  y: number;
  h: number;
  v: number;
  steer: number;
}

export function carBox(s: CarState): Box {
  return { cx: s.x + CAR.axleToCenter * Math.cos(s.h), cy: s.y + CAR.axleToCenter * Math.sin(s.h), len: CAR.len, wid: CAR.wid, h: s.h };
}

export interface PolicyMemory {
  phase: 'approach' | 'stop' | 'reverse' | 'align' | 'pull' | 'done';
  phaseT: number;
  pulls: number;
  gearChanges: number;
  lastDir: number;
}

export function newMemory(): PolicyMemory {
  return { phase: 'approach', phaseT: 0, pulls: 0, gearChanges: 0, lastDir: 0 };
}

const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);
const wrap = (a: number) => {
  while (a > Math.PI) a -= 2 * Math.PI;
  while (a < -Math.PI) a += 2 * Math.PI;
  return a;
};

/** Distance from the car outline to the nearest obstacle, behind (dir -1) or ahead (dir +1). */
export function clearance(env: ParkEnv, s: CarState, dir: 1 | -1): number {
  // Probe boxes stepping out from the bumper.
  for (const d of [0.15, 0.3, 0.5, 0.8]) {
    const c = carBox(s);
    const probe: Box = { cx: c.cx + dir * (CAR.len / 2 + d / 2) * Math.cos(s.h), cy: c.cy + dir * (CAR.len / 2 + d / 2) * Math.sin(s.h), len: d, wid: CAR.wid, h: s.h };
    if (env.obstacles.some((o) => boxesOverlap(probe, o))) return d;
  }
  return 9;
}

/** One control step of the parking policy: returns steering (rad) and target speed (m/s). */
export function policyStep(p: ParkParams, env: ParkEnv, s: CarState, m: PolicyMemory, dt: number): { steer: number; v: number } {
  m.phaseT += dt;
  // Work in a frame where the target bay is on the left (mirror y for right-row bays).
  const k = env.side;
  const yAisle = k === 1 ? s.y : -env.spec.aisle - s.y;
  const h = s.h * k;
  const cx = s.x + CAR.axleToCenter * Math.cos(s.h);
  const cy = s.y + CAR.axleToCenter * Math.sin(s.h);
  const ex = cx - env.target.x; // + = too far into the lot
  const depth = k * (cy - env.target.y); // + = deeper than the target
  const he = wrap(h + Math.PI / 2); // heading error vs bay direction (mirrored frame)
  const set = (phase: PolicyMemory['phase']) => {
    m.phase = phase;
    m.phaseT = 0;
  };
  switch (m.phase) {
    case 'approach': {
      const laneTarget = -env.spec.aisle * p.laneY; // 0 = bay edge of aisle
      const steer = clamp(-0.7 * (yAisle - laneTarget) - 1.6 * h, -CAR.maxSteer, CAR.maxSteer) * k;
      if (s.x >= env.target.x + p.passDist) set('stop');
      return { steer, v: 1.8 };
    }
    case 'stop':
      if (Math.abs(s.v) < 0.05 || m.phaseT > 3) set('reverse');
      return { steer: s.steer, v: 0 };
    case 'reverse': {
      if (Math.abs(he) < p.straighten) {
        set('align');
        return { steer: 0, v: -p.revSpeed };
      }
      if (clearance(env, s, -1) < 0.3 && m.pulls < 3) {
        m.pulls++;
        set('pull');
        return { steer: -p.revSteer * k, v: 0 };
      }
      return { steer: p.revSteer * k, v: -p.revSpeed };
    }
    case 'pull': {
      if (m.phaseT > p.pullFwd || clearance(env, s, 1) < 0.3) set('reverse');
      return { steer: -CAR.maxSteer * k, v: 0.8 };
    }
    case 'align': {
      // Reversing: steer right to move the car left in the bay, and damp the heading error.
      const steer = clamp(-p.kLat * ex + p.kHead * he, -CAR.maxSteer, CAR.maxSteer) * k;
      if (depth >= -p.stopOffset || clearance(env, s, -1) < 0.15) set('done');
      return { steer, v: -Math.min(p.revSpeed, 0.8) };
    }
    default:
      return { steer: s.steer, v: 0 };
  }
}

export function evaluateFinal(env: ParkEnv, s: CarState) {
  const c = carBox(s);
  const posErr = Math.hypot(c.cx - env.target.x, (c.cy - env.target.y) * 0.6);
  const lat = Math.abs(c.cx - env.target.x);
  const headErr = Math.abs(wrap(s.h - env.target.h));
  const depthErr = Math.abs(c.cy - env.target.y);
  return { posErr, lat, headErr, depthErr };
}

export { boxCorners };
