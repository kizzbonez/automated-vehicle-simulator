// Synthetic labelled frames, produced by the same simulator, sensor model and
// feature code as the live fleet, and labelled by the rule-based expert driver.
//
//   profile "v1"      : the first training set. Like an early real-world dataset
//                       it is mostly daytime, clear weather, cars and adults,
//                       with very few children, pets, night/rain or occlusions.
//   profile "holdout" : the FIXED held-out test set (seed 777001). Balanced
//                       over every class and condition. It is never used for
//                       training; its scenario ids start with "holdout:".

import crypto from 'node:crypto';
import { CLASS_PROPS, type ObjectClass } from '../../shared/constants';
import { featurize } from '../../shared/features';
import { Rng } from '../../shared/rng';
import { edgeHalfWidth, getTown, laneLat, parkingLat, sidewalkLat } from '../../shared/town';
import { makeFeatureInput } from './agent';
import { expertLabel } from './expert';
import { EGO_LEN, World, type Env } from './world';

export interface LabeledFrame {
  x: number[];
  /** 0 proceed, 1 slow, 2 brake */
  y: number;
  cls: string;
  night: boolean;
  weather: string;
  occluded: boolean;
  source: string;
  scenarioId: string;
}

export const HOLDOUT_SEED = 777001;
export const HOLDOUT_SIZE = 20000;
export const V1_SEED = 1001;
export const V1_SIZE = 6000;

type Kind = ObjectClass | 'none';

const V1_WEIGHTS: Partial<Record<Kind, number>> = {
  none: 26, car: 14, jeepney: 6, tricycle: 4, motorcycle: 4, bus: 2, cyclist: 4,
  pedestrian_adult: 15, pedestrian_child: 1.2, pedestrian_elderly: 1.5, dog: 0.6, cat: 0.3,
  cone: 5, barrier: 3, debris: 1.5, pothole: 1.5,
};
const HOLDOUT_WEIGHTS: Partial<Record<Kind, number>> = {
  none: 8, car: 4, jeepney: 3, tricycle: 2, motorcycle: 4, bus: 2, cyclist: 5,
  pedestrian_adult: 7, pedestrian_child: 8, pedestrian_elderly: 6, dog: 8, cat: 7,
  cone: 5, barrier: 4, debris: 6, pothole: 5,
};

const ACTION_INDEX = { proceed: 0, slow: 1, brake: 2 } as const;

export function generateFrames(profile: 'v1' | 'holdout', n: number, seed: number): LabeledFrame[] {
  const rng = new Rng(seed);
  const out: LabeledFrame[] = [];
  for (let i = 0; i < n; i++) {
    const f = makeFrame(profile, rng, i);
    if (f) out.push(f);
  }
  return out;
}

function makeFrame(profile: 'v1' | 'holdout', rng: Rng, index: number): LabeledFrame | null {
  const town = getTown();
  const hold = profile === 'holdout';
  const zone = rng.weighted(hold ? { residential: 3, arterial: 2, school: 2, market: 2, highway: 1.5 } : { residential: 4, arterial: 4, school: 0.3, market: 0.5, highway: 2 });
  const e = rng.pick(town.edges.filter((x) => x.zone === zone));
  const dir = (rng.chance(0.5) ? 1 : -1) as 1 | -1;
  const env: Env = {
    light: rng.weighted(hold ? { day: 5, night: 3.5, glare: 1.5 } : { day: 9, night: 0.8, glare: 0.4 }),
    weather: rng.weighted(hold ? { clear: 5, rain: 3.5, fog: 1.5 } : { clear: 8.5, rain: 1.2, fog: 0.3 }),
  };
  const w = new World({ town, seed: rng.int(1, 2 ** 30), spawn: { enabled: false, difficulty: 0.5 }, env, start: { edge: e.id, dir, s: dir === 1 ? 14 : e.length - 14, v: 0, lane: rng.int(0, e.lanes - 1) } });
  const limit = e.speedLimit / 3.6;
  w.ego.v = rng.chance(0.08) ? 0 : rng.range(0.15, 1.05) * limit;

  const dirty = rng.chance(0.06);
  const lidarDrop = rng.chance(0.03);
  const gpsDrift = rng.chance(0.04) ? rng.range(3, 20) : rng.range(0.2, 1.5);
  const latency = rng.chance(0.04) ? rng.range(110, 400) : rng.range(22, 60);
  const camDegraded = dirty || env.weather === 'fog' || env.light === 'glare';
  const sensorDegraded = dirty || lidarDrop || gpsDrift >= 3 || latency > 100;

  const kind = rng.weighted(hold ? HOLDOUT_WEIGHTS : V1_WEIGHTS) as Kind;
  const half = edgeHalfWidth(e);
  const egoLat = w.ego.lat;
  const gap0 = rng.range(3, 85);
  const sAhead = (g: number) => w.ego.s + dir * (EGO_LEN / 2 + g);
  let occluded = false;

  // Background parked cars (and sometimes a parked jeepney right next to the path)
  if (e.parking && rng.chance(hold ? 0.3 : 0.12)) {
    const occCls: ObjectClass = rng.chance(0.5) ? 'jeepney' : 'car';
    w.addActor({ cls: occCls, edge: e.id, s: sAhead(rng.range(4, 35)), lat: parkingLat(e, dir), behavior: 'parked', dir });
  }

  if (kind !== 'none') {
    const p = CLASS_PROPS[kind];
    const inPath = rng.chance(0.7);
    if (p.group === 'person' || p.group === 'animal') {
      const occl = (kind === 'pedestrian_child' || kind === 'pedestrian_adult' || kind === 'dog' || kind === 'pedestrian_elderly') && e.parking && rng.chance(hold ? 0.3 : 0.03);
      if (occl) {
        // Emerging from behind a parked jeepney
        occluded = true;
        const sOcc = sAhead(rng.range(8, 40));
        const occLat = -dir * (e.lanes * 3.3 + 1.15);
        w.addActor({ cls: 'jeepney', edge: e.id, s: sOcc, lat: occLat, behavior: 'parked', dir });
        const a = w.addActor({ cls: kind, edge: e.id, s: sOcc + dir * (3.25 + 0.6), lat: -dir * (e.lanes * 3.3 + 0.9), behavior: 'cross', dir });
        a.data.targetSide = dir;
        a.data.targetLat = dir * (half + 1.6);
        a.vlat = dir * (kind === 'pedestrian_elderly' ? 0.8 : rng.range(1.8, 3.4));
        a.data.wasOccluded = true;
      } else if (inPath) {
        const crossing = rng.chance(0.55);
        const a = w.addActor({ cls: kind, edge: e.id, s: sAhead(gap0), lat: crossing ? rng.pick([-1, 1]) * rng.range(0, half + 0.5) : egoLat + rng.range(-0.8, 0.8), behavior: crossing ? 'cross' : 'static', dir });
        if (crossing) {
          const side = a.lat >= 0 ? 1 : -1;
          a.data.targetSide = -side;
          a.data.targetLat = -side * (half + 1.6);
          a.vlat = -side * p.speed * rng.range(0.7, 1.4);
        } else if (p.group === 'animal' && rng.chance(0.5)) {
          a.vs = dir * rng.range(-1, 1);
        }
      } else {
        const side = rng.chance(0.5) ? 1 : -1;
        w.addActor({ cls: kind, edge: e.id, s: sAhead(gap0), lat: sidewalkLat(e, side as 1 | -1), behavior: 'walk', vs: rng.range(-1.3, 1.3), data: { jayRate: 0 } });
      }
    } else if (p.group === 'static') {
      const lat = inPath ? egoLat + rng.range(-0.7, 0.7) : -dir * (half + 0.6);
      w.addActor({ cls: kind, edge: e.id, s: sAhead(gap0), lat, behavior: 'static', dir });
    } else {
      // Vehicles and two-wheelers: ahead in our lane (moving or stopped), or elsewhere
      if (inPath) {
        const u = rng.chance(0.3) ? 0 : rng.range(0.2, 1.1) * Math.min(p.speed * 1.5, limit);
        w.addActor({ cls: kind, edge: e.id, s: sAhead(gap0), lat: egoLat + (kind === 'cyclist' ? -dir * 0.8 : 0), behavior: u === 0 ? 'static' : 'drive', dir, vs: dir * u, targetSpeed: u, data: { nextStop: 999 } });
      } else {
        const odir = (-dir) as 1 | -1;
        const u = rng.range(0.5, 1) * Math.min(p.speed * 1.4, limit);
        w.addActor({ cls: kind, edge: e.id, s: sAhead(gap0), lat: laneLat(e, odir, 0), behavior: 'drive', dir: odir, vs: odir * u, targetSpeed: u, data: { nextStop: 999 } });
      }
    }
  }

  // Run a few frames so tracking persistence builds up. v1 frames are mostly
  // "steady state"; the hold-out set also contains freshly appeared objects.
  const k = hold ? rng.int(1, 14) : kind === 'none' ? rng.int(1, 6) : rng.int(5, 14);
  const cfg = { cameraFactor: dirty ? 0.3 : 1, lidarOn: !lidarDrop, radarOn: true };
  let p = w.sense(cfg);
  for (let j = 0; j < k; j++) {
    w.step(0.1, 0);
    p = w.sense(cfg);
  }
  const fi = makeFeatureInput(w, p, { camDegraded, lidarOk: !lidarDrop, gpsDriftM: gpsDrift, latencyMs: latency });
  const label = expertLabel({ egoV: w.ego.v, hazard: p.truth, occluderNear: p.occluderNear, vruZone: fi.vruZone, sensorDegraded, env });
  const truthVisible = p.truth && p.truth.detected;
  return {
    x: featurize(fi),
    y: ACTION_INDEX[label],
    cls: truthVisible ? p.truth!.actor.cls : 'none',
    night: env.light === 'night',
    weather: env.weather,
    occluded: occluded || !!(p.truth && p.truth.actor.data.wasOccluded),
    source: profile,
    scenarioId: `${hold ? 'holdout' : 'synthetic-v1'}:${index}`,
  };
}

let holdoutCache: { frames: LabeledFrame[]; fingerprint: string } | null = null;

/** The fixed held-out test set (generated deterministically, cached in memory). */
export function getHoldoutSet(): { frames: LabeledFrame[]; fingerprint: string } {
  if (!holdoutCache) {
    const frames = generateFrames('holdout', HOLDOUT_SIZE, HOLDOUT_SEED);
    const h = crypto.createHash('sha256');
    for (const f of frames) h.update(f.x.map((v) => v.toFixed(5)).join(',') + ':' + f.y + ';');
    holdoutCache = { frames, fingerprint: h.digest('hex') };
  }
  return holdoutCache;
}

export function isHeldOut(scenarioId: string | null | undefined): boolean {
  return !!scenarioId && scenarioId.startsWith('holdout:');
}
