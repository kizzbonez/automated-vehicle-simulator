// Procedural town shared by the simulator (server) and the 3D views (browser).
// The same seed always produces the same town, so the server can send only
// actor positions and the browser renders the static scenery itself.
//
// Layout: a 5 x 4 grid of intersections, 160 m apart.
//   row j=0       : elevated highway section (3 lanes each way, 80 km/h, no pedestrians)
//   rows j=1, j=3 : arterial roads (2 lanes each way, 50 km/h, traffic lights)
//   row j=2       : residential street with parking, one block is a SCHOOL ZONE (20 km/h)
//   column i=2    : MARKET street (30 km/h, many pedestrians, double parking)
//   other verticals: residential streets (40 km/h, parked cars)
// Coordinates are metres: x east, y north. Vehicles drive on the right.

import { Rng } from './rng';

export const TOWN_SEED = 2026;
export const BLOCK = 160;
export const NX = 5;
export const NY = 4;
export const LANE_W = 3.3;
export const PARK_W = 2.4;
export const SIDEWALK_W = 3.2;

export type Zone = 'highway' | 'arterial' | 'residential' | 'school' | 'market';
export type Axis = 'x' | 'y';

export const ZONE_LABELS: Record<Zone, string> = {
  highway: 'Highway section',
  arterial: 'Arterial road',
  residential: 'Residential street',
  school: 'School zone',
  market: 'Market street',
};

export interface TownNode {
  id: number;
  i: number;
  j: number;
  x: number;
  y: number;
  hasLight: boolean;
  lightOffset: number;
  /** Half-size of the intersection box (largest half road width that meets here). */
  radius: number;
  edges: number[];
}

export interface TownEdge {
  id: number;
  a: number;
  b: number;
  axis: Axis;
  length: number;
  /** Lanes per direction. */
  lanes: number;
  zone: Zone;
  speedLimit: number;
  parking: boolean;
  crosswalks: boolean;
  sidewalks: boolean;
  name: string;
}

export interface Building {
  x: number;
  y: number;
  w: number;
  d: number;
  h: number;
  color: string;
  kind: 'building' | 'school' | 'market' | 'house' | 'warehouse' | 'mall';
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  d: number;
}

export interface Tree {
  x: number;
  y: number;
  r: number;
}

export interface Town {
  seed: number;
  nodes: TownNode[];
  edges: TownEdge[];
  buildings: Building[];
  parkingLots: Rect[];
  fields: Rect[];
  stalls: Rect[];
  trees: Tree[];
  width: number;
  height: number;
  schoolEdge: number;
  marketEdges: number[];
  highwayEdges: number[];
  /** Roadworks present in the base HD map. */
  initialRoadworks: number[];
}

const STREET_NAMES = {
  highway: ['Skyway Section A', 'Skyway Section B', 'Skyway Section C', 'Skyway Section D'],
  arterial: ['Ayala Avenue', 'Buendia Avenue', 'Ortigas Avenue', 'Katipunan Avenue', 'Shaw Boulevard', 'Taft Avenue', 'España Boulevard', 'Quezon Avenue', 'Aurora Boulevard', 'Roxas Boulevard', 'Commonwealth Ave', 'Marcos Highway', 'C-5 Road'],
  residential: ['Rizal Street', 'Mabini Street', 'Bonifacio Street', 'Luna Street', 'Del Pilar Street', 'Jacinto Street', 'Aguinaldo Street', 'Burgos Street', 'Silang Street', 'Kalaw Street', 'Recto Street', 'Lapu-Lapu Street', 'Sampaguita Street', 'Narra Street', 'Molave Street'],
};

export function edgeHalfWidth(e: TownEdge): number {
  return e.lanes * LANE_W + (e.parking ? PARK_W : 0);
}

export function generateTown(seed: number = TOWN_SEED): Town {
  const rng = new Rng(seed);
  const nodes: TownNode[] = [];
  const nodeAt = (i: number, j: number) => nodes[j * NX + i];
  for (let j = 0; j < NY; j++) {
    for (let i = 0; i < NX; i++) {
      nodes.push({ id: j * NX + i, i, j, x: i * BLOCK, y: j * BLOCK, hasLight: false, lightOffset: rng.int(0, 29), radius: 8, edges: [] });
    }
  }

  const edges: TownEdge[] = [];
  const names = { highway: 0, arterial: 0, residential: 0 };
  const nextName = (kind: 'highway' | 'arterial' | 'residential') => STREET_NAMES[kind][names[kind]++ % STREET_NAMES[kind].length];
  const addEdge = (a: TownNode, b: TownNode, axis: Axis, zone: Zone) => {
    const spec: Record<Zone, { lanes: number; speed: number; parking: boolean; crosswalks: boolean; sidewalks: boolean }> = {
      highway: { lanes: 3, speed: 80, parking: false, crosswalks: false, sidewalks: false },
      arterial: { lanes: 2, speed: 50, parking: false, crosswalks: true, sidewalks: true },
      residential: { lanes: 1, speed: 40, parking: true, crosswalks: true, sidewalks: true },
      school: { lanes: 1, speed: 20, parking: true, crosswalks: true, sidewalks: true },
      market: { lanes: 1, speed: 30, parking: true, crosswalks: true, sidewalks: true },
    };
    const s = spec[zone];
    const name =
      zone === 'school' ? 'P. Burgos St (School Zone)' : zone === 'market' ? 'Palengke Street (Market)' : nextName(zone === 'highway' ? 'highway' : zone === 'arterial' ? 'arterial' : 'residential');
    const e: TownEdge = { id: edges.length, a: a.id, b: b.id, axis, length: BLOCK, lanes: s.lanes, zone, speedLimit: s.speed, parking: s.parking, crosswalks: s.crosswalks, sidewalks: s.sidewalks, name };
    edges.push(e);
    a.edges.push(e.id);
    b.edges.push(e.id);
    return e;
  };

  let schoolEdge = -1;
  const marketEdges: number[] = [];
  const highwayEdges: number[] = [];
  // Horizontal edges
  for (let j = 0; j < NY; j++) {
    for (let i = 0; i < NX - 1; i++) {
      let zone: Zone = j === 0 ? 'highway' : j === 2 ? 'residential' : 'arterial';
      if (j === 2 && i === 1) zone = 'school';
      const e = addEdge(nodeAt(i, j), nodeAt(i + 1, j), 'x', zone);
      if (zone === 'school') schoolEdge = e.id;
      if (zone === 'highway') highwayEdges.push(e.id);
    }
  }
  // Vertical edges
  for (let j = 0; j < NY - 1; j++) {
    for (let i = 0; i < NX; i++) {
      let zone: Zone = j === 0 ? 'arterial' : 'residential';
      if (i === 2 && j >= 1) zone = 'market';
      const e = addEdge(nodeAt(i, j), nodeAt(i, j + 1), 'y', zone);
      if (zone === 'market') marketEdges.push(e.id);
    }
  }

  for (const n of nodes) {
    n.radius = Math.max(6, ...n.edges.map((id) => edgeHalfWidth(edges[id]))) + 1;
    n.hasLight = n.j >= 1 && n.edges.length >= 3;
  }

  // ---- Scenery -----------------------------------------------------------
  const buildings: Building[] = [];
  const parkingLots: Rect[] = [];
  const fields: Rect[] = [];
  const stalls: Rect[] = [];
  const trees: Tree[] = [];
  const palette = ['#e2e8f0', '#cbd5e1', '#fde68a', '#fecaca', '#bfdbfe', '#c7d2fe', '#d9f99d', '#fbcfe8', '#e7e5e4', '#a5f3fc'];

  const hEdge = (i: number, j: number) => edges.find((e) => e.axis === 'x' && nodes[e.a].i === i && nodes[e.a].j === j)!;
  const vEdge = (i: number, j: number) => edges.find((e) => e.axis === 'y' && nodes[e.a].i === i && nodes[e.a].j === j)!;
  const sideOffset = (e: TownEdge) => edgeHalfWidth(e) + (e.sidewalks ? SIDEWALK_W : 1.5) + 1.5;

  for (let j = 0; j < NY - 1; j++) {
    for (let i = 0; i < NX - 1; i++) {
      const x0 = i * BLOCK + sideOffset(vEdge(i, j));
      const x1 = (i + 1) * BLOCK - sideOffset(vEdge(i + 1, j));
      const y0 = j * BLOCK + sideOffset(hEdge(i, j));
      const y1 = (j + 1) * BLOCK - sideOffset(hEdge(i, j + 1));
      const w = x1 - x0;
      const d = y1 - y0;
      const isSchoolBlock = (i === 1 && j === 1) || (i === 1 && j === 2);
      if (j === 0) {
        // Next to the highway: warehouses and a mall with a parking lot.
        if (i === 3) {
          buildings.push({ x: x0 + w * 0.3, y: y0 + d * 0.55, w: w * 0.5, d: d * 0.6, h: 22, color: '#bae6fd', kind: 'mall' });
          parkingLots.push({ x: x0 + w * 0.78, y: y0 + d * 0.5, w: w * 0.4, d: d * 0.85 });
        } else {
          for (let k = 0; k < 3; k++) {
            buildings.push({ x: x0 + w * (0.18 + k * 0.32), y: y0 + d * 0.5, w: w * 0.26, d: d * 0.55, h: rng.range(8, 14), color: '#d6d3d1', kind: 'warehouse' });
          }
        }
        continue;
      }
      if (isSchoolBlock && j === 2) {
        // The school sits on the north side of the school-zone street.
        buildings.push({ x: x0 + w * 0.5, y: y0 + 22, w: w * 0.7, d: 26, h: 12, color: '#fca5a5', kind: 'school' });
        fields.push({ x: x0 + w * 0.5, y: y0 + d * 0.65, w: w * 0.8, d: d * 0.45 });
        continue;
      }
      if (i === 3 && j === 1) {
        parkingLots.push({ x: x0 + w * 0.5, y: y0 + d * 0.5, w: w * 0.85, d: d * 0.75 });
        continue;
      }
      // Perimeter of buildings around each block, taller near arterials.
      const marketSide = i === 1 || i === 2; // blocks touching the market column
      const step = 22;
      const ring: { x: number; y: number; w: number; d: number }[] = [];
      for (let x = x0 + step / 2; x < x1 - step / 2 + 0.1; x += step) {
        ring.push({ x, y: y0 + 9, w: step - 3, d: 16 });
        ring.push({ x, y: y1 - 9, w: step - 3, d: 16 });
      }
      for (let y = y0 + 18 + step / 2; y < y1 - 18 - step / 2 + 0.1; y += step) {
        ring.push({ x: x0 + 9, y, w: 16, d: step - 3 });
        ring.push({ x: x1 - 9, y, w: 16, d: step - 3 });
      }
      for (const r of ring) {
        if (rng.chance(0.12)) continue;
        const nearArterial = j === 3 ? r.y > y1 - 20 : j === 1 ? r.y < y0 + 20 : false;
        const h = nearArterial ? rng.range(18, 45) : rng.range(6, 16);
        buildings.push({ ...r, h, color: rng.pick(palette), kind: nearArterial ? 'building' : 'house' });
      }
      if (marketSide) {
        // Market stalls on the sidewalk edge of the market street.
        const sx = i === 1 ? x1 + 1 : x0 - 1;
        for (let y = y0 + 12; y < y1 - 12; y += 9) stalls.push({ x: sx, y, w: 2.4, d: 7 });
      }
      for (let k = 0; k < 3; k++) trees.push({ x: rng.range(x0 + 25, x1 - 25), y: rng.range(y0 + 25, y1 - 25), r: rng.range(2, 3.5) });
    }
  }
  // Fields south of the highway and street trees along residential sidewalks.
  fields.push({ x: (NX - 1) * BLOCK * 0.5, y: -40, w: (NX - 1) * BLOCK + 80, d: 50 });
  for (const e of edges) {
    if (e.zone !== 'residential' || !e.sidewalks) continue;
    for (let s = 30; s < e.length - 30; s += 28) {
      const side = rng.chance(0.5) ? 1 : -1;
      const p = toWorld(nodes, e, s, side * (edgeHalfWidth(e) + SIDEWALK_W - 0.6));
      trees.push({ x: p.x, y: p.y, r: rng.range(1.6, 2.6) });
    }
  }

  const initialRoadworks = [vEdge(3, 1).id];

  return {
    seed,
    nodes,
    edges,
    buildings,
    parkingLots,
    fields,
    stalls,
    trees,
    width: (NX - 1) * BLOCK,
    height: (NY - 1) * BLOCK,
    schoolEdge,
    marketEdges,
    highwayEdges,
    initialRoadworks,
  };
}

// ---- Geometry helpers -----------------------------------------------------
// Each edge has a canonical frame: s runs from node a to node b, lat is
// measured to the LEFT of that direction. Traffic in direction +1 (a->b)
// drives on the right, i.e. at negative lat.

export function edgeAxisVectors(e: TownEdge) {
  return e.axis === 'x' ? { ux: 1, uy: 0, lx: 0, ly: 1 } : { ux: 0, uy: 1, lx: -1, ly: 0 };
}

export function toWorld(nodes: TownNode[], e: TownEdge, s: number, lat: number): { x: number; y: number } {
  const a = nodes[e.a];
  const { ux, uy, lx, ly } = edgeAxisVectors(e);
  return { x: a.x + ux * s + lx * lat, y: a.y + uy * s + ly * lat };
}

/** Heading (radians, 0 = +x/east, counter-clockwise) for travel along e in direction dir. */
export function edgeHeading(e: TownEdge, dir: 1 | -1): number {
  const base = e.axis === 'x' ? 0 : Math.PI / 2;
  return dir === 1 ? base : base + Math.PI;
}

export function laneLat(e: TownEdge, dir: 1 | -1, lane: number): number {
  return -dir * (lane + 0.5) * LANE_W;
}

export function parkingLat(e: TownEdge, dir: 1 | -1): number {
  return -dir * (e.lanes * LANE_W + PARK_W / 2);
}

export function sidewalkLat(e: TownEdge, side: 1 | -1): number {
  return side * (edgeHalfWidth(e) + SIDEWALK_W / 2);
}

/**
 * Lane index 0 is the inner lane (next to the centre line); lanes - 1 is the
 * kerb lane. Lane label used in events: Left = inner lane, Right = kerb lane.
 */
export function laneLabel(e: TownEdge, lane: number): 'Left' | 'Center' | 'Right' {
  if (e.lanes === 1) return 'Center';
  if (lane === 0) return 'Left';
  if (lane === e.lanes - 1) return 'Right';
  return 'Center';
}

export function kerbLane(e: TownEdge): number {
  return e.lanes - 1;
}

/** Traffic light state for traffic travelling along `axis` at a node. Cycle: 30 s. */
export function lightState(node: TownNode, t: number, axis: Axis): 'green' | 'yellow' | 'red' {
  if (!node.hasLight) return 'green';
  const p = (((t + node.lightOffset) % 30) + 30) % 30;
  if (axis === 'x') return p < 12 ? 'green' : p < 14.5 ? 'yellow' : 'red';
  return p >= 15 && p < 27 ? 'green' : p >= 27 && p < 29.5 ? 'yellow' : 'red';
}

/** Seconds left in the current light phase (what the countdown display shows). */
export function lightCountdown(node: TownNode, t: number, axis: Axis): number {
  const p = (((t + node.lightOffset) % 30) + 30) % 30;
  const ends = axis === 'x' ? [12, 14.5, 30] : [15, 27, 29.5, 45];
  const q = axis === 'x' ? p : p < 15 ? p + 30 : p;
  // y axis: red 29.5 -> 45 (i.e. 0 -> 15 of the next cycle), green 15 -> 27, yellow 27 -> 29.5
  if (axis === 'y') {
    if (q >= 15 && q < 27) return 27 - q;
    if (q >= 27 && q < 29.5) return 29.5 - q;
    return 45 - q;
  }
  for (const e of ends) if (q < e) return e - q;
  return 0;
}

/** Crosswalk centre positions (canonical s) for an edge. */
export function crosswalkPositions(town: Town, e: TownEdge): number[] {
  if (!e.crosswalks) return [];
  return [town.nodes[e.a].radius + 2.5, e.length - town.nodes[e.b].radius - 2.5];
}

let cachedTown: Town | null = null;
export function getTown(): Town {
  if (!cachedTown) cachedTown = generateTown(TOWN_SEED);
  return cachedTown;
}
