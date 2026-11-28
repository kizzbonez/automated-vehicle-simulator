// WebSocket client. One socket per browser window; every window receives the
// same broadcast, so two dashboards stay in sync without refreshing.
// High-frequency events are batched and applied to the store 4x per second.

import type { AlertRecord, Deployment, EventRecord } from '../../../shared/types';
import { refreshMe } from './api';
import { mergeVehicleEvents, pushToast, setUser, useLive } from './store';

let socket: WebSocket | null = null;
let retry = 0;
let pendingEvents: (EventRecord & { failures?: any[] })[] = [];
let pendingFailures: any[] = [];
let flushTimer: ReturnType<typeof setInterval> | null = null;
let sceneVehicle: string | null = null;

function flush(): void {
  if (!pendingEvents.length && !pendingFailures.length) return;
  const evs = pendingEvents;
  const fails = pendingFailures;
  pendingEvents = [];
  pendingFailures = [];
  useLive.setState((s) => ({
    events: evs.length ? [...evs.reverse(), ...s.events].slice(0, 400) : s.events,
    vehicleEvents: evs.length ? mergeVehicleEvents(s.vehicleEvents, [...evs].reverse()) : s.vehicleEvents,
    liveFailures: fails.length ? [...fails.reverse(), ...s.liveFailures].slice(0, 300) : s.liveFailures,
  }));
}

function onMessage(channel: string, data: any): void {
  const set = useLive.setState;
  switch (channel) {
    case 'events':
      pendingEvents.push(data);
      return;
    case 'quality':
      if (data?.type === 'failures') pendingFailures.push(...data.failures);
      return;
    case 'fleet-status':
      set({ fleet: data.vehicles, simTime: data.simTime, eps: data.eps });
      return;
    case 'scene':
      if (data?.vid === sceneVehicle) set({ scene: data });
      return;
    case 'boot':
      set({ boot: data });
      return;
    case 'account':
      // An admin changed this user's groups, permissions or details.
      void refreshMe();
      return;
    case 'alerts': {
      const a = data.alert as AlertRecord;
      set((s) => {
        const idx = s.alerts.findIndex((x) => x.id === a.id);
        const alerts = idx >= 0 ? s.alerts.map((x) => (x.id === a.id ? a : x)) : [a, ...s.alerts].slice(0, 300);
        return { alerts };
      });
      if (data.type === 'new') pushToast({ severity: a.severity, title: a.title, message: a.message });
      return;
    }
    case 'metrics':
      set({ metrics: data });
      return;
    case 'selftrain':
      set({ selftrain: data });
      return;
    case 'training-progress': {
      set((s) => {
        const t = s.training;
        switch (data.type) {
          case 'start':
            return { training: { runId: data.runId, version: data.version, trigger: data.trigger, reason: data.reason, epochs: data.epochs, startedBy: data.startedBy, status: 'running', history: [], dataset: null, gate: null } };
          case 'dataset':
            return t && t.runId === data.runId ? { training: { ...t, dataset: data.dataset } } : {};
          case 'epoch':
            return t && t.runId === data.runId ? { training: { ...t, history: [...t.history, data.log] } } : {};
          case 'driver':
            return t && t.runId === data.runId ? { training: { ...t, status: 'driver', driverFocus: data.focus } } : {};
          case 'driver-done':
            return t && t.runId === data.runId ? { training: { ...t, status: 'running', driver: data.info } } : {};
          case 'evaluating':
            return t && t.runId === data.runId ? { training: { ...t, status: 'evaluating' } } : {};
          case 'evaluated':
            return t && t.runId === data.runId ? { training: { ...t, status: 'evaluated', gate: data.gate } } : {};
          case 'failed':
            return t && t.runId === data.runId ? { training: { ...t, status: 'failed', error: data.error } } : {};
          default:
            return {};
        }
      });
      if (data.type === 'evaluated') {
        pushToast({ severity: data.gate.pass ? 'success' : 'warning', title: `Evaluation gate ${data.gate.pass ? 'PASS' : 'FAIL'}: ${data.version}`, message: data.gate.reasons[0] ?? '' });
      }
      return;
    }
    case 'deployment-status': {
      const d = data as Deployment;
      set((s) => ({ deployments: { ...s.deployments, [d.id]: d } }));
      return;
    }
    case 'models':
      set({ models: data });
      return;
    case 'packages':
      set({ packages: data });
      return;
    case 'settings':
      set({ settings: data });
      return;
    case 'faults':
      set({ faults: data });
      return;
    case 'rl':
      set((s) => ({
        rl: {
          status: data.status ?? s.rl.status,
          episodes: data.type === 'reset' ? [] : data.episodes ? [...s.rl.episodes, ...data.episodes].slice(-1500) : s.rl.episodes,
        },
      }));
      return;
    case 'cloud':
      set((s) => ({ cloud: [data, ...s.cloud].slice(0, 60) }));
      return;
    case 'parking':
      set((s) => {
        if (!s.parking) return {};
        if (data.type !== 'fleet') return {};
        return { parking: { ...s.parking, fleet: data.vehicles } };
      });
      return;
    case 'quarantine':
      set((s) => ({ quarantineTick: s.quarantineTick + 1 }));
      return;
    case 'audit':
      set((s) => ({ auditTick: s.auditTick + 1 }));
      return;
    case 'csv-report':
      set({ csvReport: data });
      return;
    case 'scenario':
      set({ scenarioNotice: `${data.scenario} started on ${data.vehicle} (${data.street}, seed ${data.seed})` });
      return;
    default:
  }
}

let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

/** Close code the server uses when the session is missing or has ended. */
const WS_UNAUTHORIZED = 4401;

export function connectWs(): void {
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return;
  const token = useLive.getState().user?.token;
  if (!token) return;
  // The token goes in the first message, not the URL (URLs end up in proxy logs).
  const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;
  const ws = new WebSocket(url);
  socket = ws;
  socket.onopen = () => {
    ws.send(JSON.stringify({ type: 'auth', token }));
    retry = 0;
    useLive.setState({ connected: true, lastMessageAt: Date.now() });
    if (sceneVehicle) socket?.send(JSON.stringify({ type: 'subscribe-scene', vehicleId: sceneVehicle }));
  };
  socket.onmessage = (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      useLive.setState({ lastMessageAt: Date.now() });
      onMessage(msg.channel, msg.data);
    } catch {
      /* ignore */
    }
  };
  socket.onclose = (ev) => {
    if (socket !== ws) return; // replaced by a newer socket (sign-out / sign-in)
    useLive.setState({ connected: false });
    socket = null;
    if (ev.code === WS_UNAUTHORIZED) {
      // Signed out elsewhere, password changed, session revoked or account disabled.
      if (useLive.getState().user) setUser(null);
      return;
    }
    if (!useLive.getState().user) return;
    retry = Math.min(retry + 1, 6);
    reconnectTimer = setTimeout(connectWs, 400 * retry);
  };
  socket.onerror = () => socket?.close();
  if (!flushTimer) flushTimer = setInterval(flush, 250);
}

/** Close the socket after sign-out (no reconnect). */
export function disconnectWs(): void {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  retry = 0;
  const ws = socket;
  socket = null;
  ws?.close();
  useLive.setState({ connected: false });
}

export function subscribeScene(vehicleId: string | null): void {
  sceneVehicle = vehicleId;
  useLive.setState({ scene: null });
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(vehicleId ? { type: 'subscribe-scene', vehicleId } : { type: 'unsubscribe-scene' }));
}
