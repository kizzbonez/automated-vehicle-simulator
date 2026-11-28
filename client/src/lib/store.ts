// Central live store (zustand). The WebSocket client writes into it; pages
// read slices with selectors so only the parts that change re-render.

import { create } from 'zustand';
import type { AuthStatus } from '../../../shared/accounts';
import type { Settings } from '../../../shared/settings';
import type {
  AlertRecord,
  Deployment,
  EventRecord,
  ModelInfo,
  PackageInfo,
  QualityFailure,
  RlEpisode,
  SceneSnapshot,
  SelfTrainState,
  SessionUser,
  VehicleStatus,
} from '../../../shared/types';

export interface Toast {
  id: number;
  severity: 'info' | 'warning' | 'critical' | 'success';
  title: string;
  message: string;
}

export interface TrainingProgress {
  runId: number;
  version: string;
  trigger: string;
  reason: string;
  epochs: number;
  startedBy: string;
  status: 'running' | 'driver' | 'evaluating' | 'evaluated' | 'failed';
  history: { epoch: number; loss: number; acc: number; val_loss: number; val_acc: number }[];
  dataset: any;
  gate: any;
  error?: string;
  /** AI driver network update in this run (practice samples, imitation error before / after). */
  driver?: any;
  driverFocus?: string;
}

export interface FaultsState {
  fleet: Record<string, any>;
  vehicles: Record<string, Record<string, any>>;
  labels: Record<string, string>;
}

export interface CloudMessage {
  at: number;
  kind: string;
  text: string;
}

export interface ParkingState {
  fleet: any[];
  lots: any[];
  production: any | null;
  models: any[];
  base: any | null;
  replay: any | null;
}

export interface LiveState {
  connected: boolean;
  lastMessageAt: number;
  boot: { phase: string; message: string };
  user: SessionUser | null;
  /** Setup needed / site name / email configured (loaded before sign-in). */
  authStatus: AuthStatus | null;
  fleet: VehicleStatus[];
  simTime: string;
  eps: number;
  events: (EventRecord & { failures?: any[] })[];
  vehicleEvents: Record<string, EventRecord[]>;
  alerts: AlertRecord[];
  toasts: Toast[];
  metrics: any | null;
  selftrain: SelfTrainState | null;
  training: TrainingProgress | null;
  deployments: Record<number, Deployment>;
  models: ModelInfo[];
  packages: PackageInfo[];
  settings: Settings | null;
  faults: FaultsState | null;
  rl: { status: any; episodes: RlEpisode[] };
  cloud: CloudMessage[];
  liveFailures: QualityFailure[];
  quarantineTick: number;
  auditTick: number;
  scene: SceneSnapshot | null;
  csvReport: any | null;
  scenarioNotice: string | null;
  parking: ParkingState | null;
}

// "Remember me" sessions are kept in localStorage; others only for this browser tab session.
const USER_KEY = 'av-session';
const savedUser = (() => {
  try {
    localStorage.removeItem('av-user'); // old demo-role login
    // This window's own session wins, so two windows can be signed in as different users.
    const raw = sessionStorage.getItem(USER_KEY) ?? localStorage.getItem(USER_KEY);
    const u = raw ? (JSON.parse(raw) as SessionUser) : null;
    return u && typeof u.token === 'string' && Array.isArray(u.perms) ? u : null;
  } catch {
    return null;
  }
})();

export const useLive = create<LiveState>(() => ({
  connected: false,
  lastMessageAt: 0,
  boot: { phase: 'starting', message: 'Connecting...' },
  user: savedUser,
  authStatus: null,
  fleet: [],
  simTime: '',
  eps: 0,
  events: [],
  vehicleEvents: {},
  alerts: [],
  toasts: [],
  metrics: null,
  selftrain: null,
  training: null,
  deployments: {},
  models: [],
  packages: [],
  settings: null,
  faults: null,
  rl: { status: null, episodes: [] },
  cloud: [],
  liveFailures: [],
  quarantineTick: 0,
  auditTick: 0,
  scene: null,
  csvReport: null,
  scenarioNotice: null,
  parking: null,
}));

let toastId = 1;
export function pushToast(t: Omit<Toast, 'id'>): void {
  const id = toastId++;
  useLive.setState((s) => ({ toasts: [...s.toasts.slice(-4), { ...t, id }] }));
  setTimeout(() => useLive.setState((s) => ({ toasts: s.toasts.filter((x) => x.id !== id) })), t.severity === 'critical' ? 9000 : 6000);
}

export function setUser(u: SessionUser | null): void {
  const prev = useLive.getState().user;
  try {
    if (u?.remember) {
      localStorage.setItem(USER_KEY, JSON.stringify(u));
      sessionStorage.removeItem(USER_KEY);
    } else if (u) {
      // Not remembered: only this window keeps it (another window's remembered account stays).
      sessionStorage.setItem(USER_KEY, JSON.stringify(u));
    } else {
      sessionStorage.removeItem(USER_KEY);
      const shared = localStorage.getItem(USER_KEY);
      if (shared && prev && (JSON.parse(shared) as SessionUser).token === prev.token) localStorage.removeItem(USER_KEY);
    }
  } catch {
    /* storage blocked: the session still works until the tab closes */
  }
  useLive.setState({ user: u });
}

/** Keep at most 5 minutes of events per vehicle for the live charts. */
export function mergeVehicleEvents(map: Record<string, EventRecord[]>, evs: EventRecord[]): Record<string, EventRecord[]> {
  const out = { ...map };
  const cutoff = Date.now() - 5 * 60_000;
  const touched = new Set<string>();
  for (const e of evs) {
    const vid = e.source_vehicle || e.vehicle_id;
    if (!out[vid] || !touched.has(vid)) {
      out[vid] = [...(out[vid] ?? [])];
      touched.add(vid);
    }
    out[vid].push(e);
  }
  for (const vid of touched) {
    const arr = out[vid];
    let i = 0;
    while (i < arr.length && arr[i].received_at < cutoff) i++;
    if (i > 0) out[vid] = arr.slice(i);
  }
  return out;
}
