// HD map service (Dependency 2). Keeps two things apart on purpose:
//   * the PHYSICAL world: where roadworks really are right now, and
//   * published MAP VERSIONS: what the cloud has told the vehicles.
// Roadworks appear physically first; the map update follows. A vehicle whose
// map is outdated (or whose OTA map update is delayed) drives into roadworks
// its map does not know about, detects the mismatch and degrades.

import { getTown } from '../../shared/town';
import { kvGet, kvSet } from '../db';

export interface MapVersion {
  version: string;
  created_at: number;
  roadworks: number[];
  speedLimits: Record<number, number>;
  notes: string;
}

interface MapState {
  versions: MapVersion[];
  physicalRoadworks: number[];
  physicalSpeedLimits: Record<number, number>;
}

export const BASE_MAP_VERSION = 'MNL-2026.10.0';

let state: MapState;
let physicalCache = new Set<number>();

export function initMapService(): void {
  const town = getTown();
  state = kvGet<MapState | null>('map_state', null) ?? {
    versions: [{ version: BASE_MAP_VERSION, created_at: Date.now(), roadworks: [...town.initialRoadworks], speedLimits: {}, notes: 'Base HD map of the operating area' }],
    physicalRoadworks: [...town.initialRoadworks],
    physicalSpeedLimits: {},
  };
  physicalCache = new Set(state.physicalRoadworks);
  save();
}

function save(): void {
  kvSet('map_state', state);
}

export function latestMap(): MapVersion {
  return state.versions[state.versions.length - 1];
}

export function getMap(version: string): MapVersion | undefined {
  return state.versions.find((v) => v.version === version);
}

export function allMaps(): MapVersion[] {
  return state.versions;
}

export function physicalRoadworks(): Set<number> {
  return physicalCache;
}

export function physicalSpeedLimits(): Record<number, number> {
  return state.physicalSpeedLimits;
}

export function addPhysicalRoadworks(edgeId: number): void {
  if (!state.physicalRoadworks.includes(edgeId)) state.physicalRoadworks.push(edgeId);
  physicalCache = new Set(state.physicalRoadworks);
  save();
}

export function removePhysicalRoadworks(edgeId: number): void {
  state.physicalRoadworks = state.physicalRoadworks.filter((e) => e !== edgeId);
  physicalCache = new Set(state.physicalRoadworks);
  save();
}

export function setPhysicalSpeedLimit(edgeId: number, kmh: number | null): void {
  if (kmh === null) delete state.physicalSpeedLimits[edgeId];
  else state.physicalSpeedLimits[edgeId] = kmh;
  save();
}

/** Publish a new map version that matches the current physical world. */
export function publishMapVersion(notes: string): MapVersion {
  const last = latestMap();
  const m = /^(.*\.)(\d+)$/.exec(last.version);
  const version = m ? `${m[1]}${Number(m[2]) + 1}` : `${last.version}.1`;
  const v: MapVersion = { version, created_at: Date.now(), roadworks: [...state.physicalRoadworks], speedLimits: { ...state.physicalSpeedLimits }, notes };
  state.versions.push(v);
  save();
  return v;
}

export function mapVersionIndex(version: string): number {
  return state.versions.findIndex((v) => v.version === version);
}

export function restoreMapState(s: unknown): void {
  if (s && typeof s === 'object' && Array.isArray((s as MapState).versions)) {
    state = s as MapState;
    physicalCache = new Set(state.physicalRoadworks);
    save();
  }
}

export function exportMapState(): MapState {
  return state;
}
