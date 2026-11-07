// Cloud / OTA update service. Publishes signed HD-map updates (roadworks,
// closures, speed-limit changes) and traffic / weather messages. Map updates
// follow the physical change with a delay - exactly the window in which a car
// with an outdated map can be surprised.

import { FLEET } from '../../shared/constants';
import { Rng } from '../../shared/rng';
import { getTown } from '../../shared/town';
import { SYSTEM, type Actor } from '../audit';
import { broadcast } from '../hub';
import { getSettings } from '../settings';
import { fleet } from '../sim/fleet';
import { addPhysicalRoadworks, physicalRoadworks, publishMapVersion, removePhysicalRoadworks, setPhysicalSpeedLimit } from '../sim/mapService';
import { startMapDeployment } from './deploy';

export interface CloudMessage {
  at: number;
  kind: 'map' | 'traffic' | 'weather' | 'info';
  text: string;
}

const messages: CloudMessage[] = [];
const rng = new Rng(Date.now() & 0xffff);
let timer: NodeJS.Timeout | null = null;

function post(kind: CloudMessage['kind'], text: string): void {
  const m = { at: Date.now(), kind, text };
  messages.unshift(m);
  if (messages.length > 60) messages.pop();
  broadcast('cloud', m);
}

export function cloudMessages(): CloudMessage[] {
  return messages;
}

/** Publish the current physical state as a new map version and push it over the air. */
export function publishAndDeployMap(notes: string, actor: Actor = SYSTEM, opts: { delayedVehicle?: string | null } = {}): string {
  const v = publishMapVersion(notes);
  post('map', `HD map ${v.version} published: ${notes}`);
  if (getSettings().autoDeployMaps || opts.delayedVehicle || actor !== SYSTEM) startMapDeployment(v.version, notes, actor, { delayedVehicle: opts.delayedVehicle ?? null, fast: true });
  return v.version;
}

export function addRoadworks(edgeId: number, publishDelayMs: number, actor: Actor = SYSTEM, opts: { delayedVehicle?: string | null } = {}): void {
  const e = getTown().edges[edgeId];
  addPhysicalRoadworks(edgeId);
  post('info', `Road crew started roadworks on ${e.name} (cones and barrier, kerb lane closed)`);
  setTimeout(() => publishAndDeployMap(`Roadworks on ${e.name}`, actor, opts), publishDelayMs);
}

/** "Simulate delayed map update": new roadworks + a map update that one vehicle does not receive. */
export function simulateDelayedMapUpdate(vehicle: string, actor: Actor): string {
  const town = getTown();
  const options = town.edges.filter((e) => (e.zone === 'residential' || e.zone === 'arterial') && !physicalRoadworks().has(e.id));
  const e = rng.pick(options);
  addRoadworks(e.id, 1500, actor, { delayedVehicle: vehicle });
  return `Roadworks added on ${e.name}; the map update to ${vehicle} will stall`;
}

function cycle(): void {
  const town = getTown();
  const r = rng.next();
  const active = [...physicalRoadworks()];
  if (r < 0.35 && active.length < 4) {
    const options = town.edges.filter((e) => (e.zone === 'residential' || e.zone === 'arterial' || e.zone === 'market') && !physicalRoadworks().has(e.id));
    if (options.length) addRoadworks(rng.pick(options).id, 20_000);
  } else if (r < 0.5 && active.some((x) => !town.initialRoadworks.includes(x))) {
    const edge = rng.pick(active.filter((x) => !town.initialRoadworks.includes(x)));
    removePhysicalRoadworks(edge);
    post('info', `Roadworks on ${town.edges[edge].name} finished`);
    setTimeout(() => publishAndDeployMap(`Roadworks cleared on ${town.edges[edge].name}`), 8_000);
  } else if (r < 0.62) {
    const e = rng.pick(town.edges.filter((x) => x.zone === 'arterial'));
    const kmh = rng.chance(0.5) ? 40 : null;
    setPhysicalSpeedLimit(e.id, kmh);
    publishAndDeployMap(kmh ? `Temporary speed limit ${kmh} km/h on ${e.name}` : `Speed limit restored on ${e.name}`);
  } else if (r < 0.82) {
    const v = rng.pick(FLEET);
    const fog = rng.chance(0.25);
    fleet.forceWeather(v.id, fog ? 'fog' : 'rain', 150_000, 'cloud weather advisory');
    post('weather', fog ? `PAGASA fog advisory for ${v.district} (affects ${v.id})` : `Heavy rain over ${v.district} for the next few minutes (affects ${v.id})`);
  } else {
    const roads = ['EDSA Guadalupe', 'C-5 Kalayaan', 'España Blvd', 'Roxas Blvd', 'Ortigas Ave', 'Commonwealth Ave'];
    post('traffic', `Traffic advisory: heavy congestion on ${rng.pick(roads)} - expect slower jeepney traffic`);
  }
}

export function startCloud(): void {
  if (timer) return;
  post('info', 'Cloud update service online: signing key loaded, map service ready');
  timer = setInterval(() => {
    try {
      cycle();
    } catch (e) {
      console.error('[cloud] cycle error', e);
    }
  }, 75_000);
}
