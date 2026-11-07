// Parking-lot geometry shared by the server (parking simulator, live fleet) and
// the browser (3D lots, training replay).
//
// Lot frame: x runs along the aisle (from the entry into the lot), y to the left.
//   left row of bays   : y in [0, depth]
//   aisle               : y in [-aisle, 0]
//   right row of bays  : y in [-aisle - depth, -aisle]
// Bays start `entryMargin` metres from the lot entry.

import { edgeHalfWidth, toWorld, type Town } from './town';

export const CAR = {
  len: 4.5,
  wid: 1.85,
  wheelbase: 2.7,
  /** Distance from the rear axle to the car centre. */
  axleToCenter: 1.35,
  maxSteer: 0.6,
};

export interface LotSpec {
  bayWidth: number;
  bayDepth: number;
  aisle: number;
  bays: number;
  entryMargin: number;
}

export interface Bay {
  row: 'left' | 'right';
  index: number;
  cx: number;
  cy: number;
}

export interface Box {
  cx: number;
  cy: number;
  len: number;
  wid: number;
  h: number;
}

export function lotBays(spec: LotSpec): Bay[] {
  const out: Bay[] = [];
  for (let i = 0; i < spec.bays; i++) {
    const cx = spec.entryMargin + (i + 0.5) * spec.bayWidth;
    out.push({ row: 'left', index: i, cx, cy: spec.bayDepth / 2 });
    out.push({ row: 'right', index: i, cx, cy: -spec.aisle - spec.bayDepth / 2 });
  }
  return out;
}

export function lotLength(spec: LotSpec): number {
  return spec.entryMargin * 2 + spec.bays * spec.bayWidth;
}

/** A parked car in a bay (nose towards the aisle). */
export function parkedCarBox(spec: LotSpec, bay: Bay): Box {
  return { cx: bay.cx, cy: bay.cy, len: 4.4, wid: 1.8, h: bay.row === 'left' ? -Math.PI / 2 : Math.PI / 2 };
}

/** Walls of the lot: kerbs behind both rows and the far end (the entry end is open). */
export function lotWalls(spec: LotSpec): Box[] {
  const L = lotLength(spec);
  const t = 0.4;
  return [
    { cx: L / 2, cy: spec.bayDepth + 0.3 + t / 2, len: L, wid: t, h: 0 },
    { cx: L / 2, cy: -spec.aisle - spec.bayDepth - 0.3 - t / 2, len: L, wid: t, h: 0 },
    { cx: L + t / 2, cy: -spec.aisle / 2, len: t, wid: spec.aisle + 2 * spec.bayDepth + 1, h: 0 },
  ];
}

export function boxCorners(b: Box): { x: number; y: number }[] {
  const c = Math.cos(b.h);
  const s = Math.sin(b.h);
  const hl = b.len / 2;
  const hw = b.wid / 2;
  return [
    [hl, hw],
    [hl, -hw],
    [-hl, -hw],
    [-hl, hw],
  ].map(([u, v]) => ({ x: b.cx + u * c - v * s, y: b.cy + u * s + v * c }));
}

/** Separating-axis test for two oriented boxes. */
export function boxesOverlap(a: Box, b: Box, margin = 0): boolean {
  const ca = boxCorners({ ...a, len: a.len + margin * 2, wid: a.wid + margin * 2 });
  const cb = boxCorners(b);
  for (const h of [a.h, a.h + Math.PI / 2, b.h, b.h + Math.PI / 2]) {
    const ax = Math.cos(h);
    const ay = Math.sin(h);
    let minA = Infinity;
    let maxA = -Infinity;
    let minB = Infinity;
    let maxB = -Infinity;
    for (const p of ca) {
      const d = p.x * ax + p.y * ay;
      minA = Math.min(minA, d);
      maxA = Math.max(maxA, d);
    }
    for (const p of cb) {
      const d = p.x * ax + p.y * ay;
      minB = Math.min(minB, d);
      maxB = Math.max(maxB, d);
    }
    if (maxA < minB || maxB < minA) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Lots placed in the procedural town
// ---------------------------------------------------------------------------
export interface TownLot {
  id: number;
  name: string;
  spec: LotSpec;
  /** World position of the lot-frame origin (entry end of the aisle, on the aisle's left edge). */
  ox: number;
  oy: number;
  /** World heading of the lot x axis (into the lot along the aisle). */
  angle: number;
  /** Street that gives access to the lot, and the position on it next to the entry. */
  accessEdge: number;
  accessS: number;
}

export const LIVE_LOT_SPEC: LotSpec = { bayWidth: 2.7, bayDepth: 5.4, aisle: 7, bays: 12, entryMargin: 8 };

let lotCache: TownLot[] | null = null;

/** Lots are derived deterministically from the town's parking areas. */
export function townLots(town: Town): TownLot[] {
  if (lotCache) return lotCache;
  const out: TownLot[] = [];
  town.parkingLots.forEach((r, i) => {
    // Entry from the east side of the lot, from the vertical street just east of it.
    const minX = r.x - r.w / 2;
    const maxX = r.x + r.w / 2;
    const access = town.edges
      .filter((e) => e.axis === 'y' && e.zone !== 'highway')
      .map((e) => ({ e, x: town.nodes[e.a].x, y0: town.nodes[e.a].y, y1: town.nodes[e.b].y }))
      .filter((c) => c.x > maxX - 1 && c.y0 <= r.y && c.y1 >= r.y)
      .sort((a, b) => a.x - b.x)[0];
    if (!access) return;
    const spec = { ...LIVE_LOT_SPEC, bays: Math.max(6, Math.min(LIVE_LOT_SPEC.bays, Math.floor((r.w - 2 * LIVE_LOT_SPEC.entryMargin) / LIVE_LOT_SPEC.bayWidth))) };
    // The aisle runs west from the entry; lot +x points west (angle pi), +y (left) points south.
    const kerbX = access.x - edgeHalfWidth(access.e) - 3.2;
    const aisleCenterY = r.y;
    out.push({
      id: i,
      name: i === 0 ? 'Mall parking' : 'Public parking',
      spec,
      ox: Math.min(kerbX, maxX),
      oy: aisleCenterY - spec.aisle / 2,
      angle: Math.PI,
      accessEdge: access.e.id,
      accessS: aisleCenterY - town.nodes[access.e.a].y,
    });
    void minX;
  });
  lotCache = out;
  return out;
}

/** Lot frame -> world. */
export function lotToWorld(lot: TownLot, x: number, y: number, h = 0): { x: number; y: number; h: number } {
  const c = Math.cos(lot.angle);
  const s = Math.sin(lot.angle);
  return { x: lot.ox + x * c - y * s, y: lot.oy + x * s + y * c, h: h + lot.angle };
}

/** World -> lot frame. */
export function worldToLot(lot: TownLot, x: number, y: number, h = 0): { x: number; y: number; h: number } {
  const c = Math.cos(lot.angle);
  const s = Math.sin(lot.angle);
  const dx = x - lot.ox;
  const dy = y - lot.oy;
  return { x: dx * c + dy * s, y: -dx * s + dy * c, h: h - lot.angle };
}

/** World point on the access street next to the entry (lane on the lot side). */
export function lotRoadPoint(town: Town, lot: TownLot, lat: number): { x: number; y: number } {
  return toWorld(town.nodes, town.edges[lot.accessEdge], lot.accessS, lat);
}
