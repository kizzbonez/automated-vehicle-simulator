// WebSocket hub. Every dashboard window opens one socket on /ws and receives
// all channels: events, quality, alerts, training-progress, deployment-status,
// fleet-status, metrics, selftrain, rl, audit. The 3D views additionally
// subscribe to a per-vehicle "scene" stream.

import type { Server } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';

interface ClientState {
  sceneVehicle: string | null;
  sessionId: number;
  userId: number;
}

/** Resolves the session token a dashboard sends as ?token=... (null = not signed in). */
export type SocketAuth = (token: string | null) => { sessionId: number; userId: number } | null;

const clients = new Map<WebSocket, ClientState>();
let wss: WebSocketServer | null = null;
let onConnectHandler: ((send: (channel: string, data: unknown) => void) => void) | null = null;

/** Close code the dashboard treats as "signed out" (it stops reconnecting). */
export const WS_UNAUTHORIZED = 4401;

export function attachHub(server: Server, authenticate: SocketAuth): void {
  wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 });
  wss.on('connection', (ws, req) => {
    let token: string | null = null;
    try {
      token = new URL(req.url ?? '', 'http://localhost').searchParams.get('token');
    } catch {
      token = null;
    }
    const who = authenticate(token);
    if (!who) {
      ws.close(WS_UNAUTHORIZED, 'Please sign in');
      return;
    }
    clients.set(ws, { sceneVehicle: null, sessionId: who.sessionId, userId: who.userId });
    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(String(raw));
        const state = clients.get(ws);
        if (!state) return;
        if (msg.type === 'subscribe-scene') state.sceneVehicle = typeof msg.vehicleId === 'string' ? msg.vehicleId : null;
        if (msg.type === 'unsubscribe-scene') state.sceneVehicle = null;
      } catch {
        /* ignore malformed messages */
      }
    });
    ws.on('close', () => clients.delete(ws));
    ws.on('error', () => clients.delete(ws));
    if (onConnectHandler) {
      onConnectHandler((channel, data) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ channel, data }));
      });
    }
  });
}

/** Called for each new connection so it can receive an initial snapshot. */
export function onClientConnect(handler: (send: (channel: string, data: unknown) => void) => void): void {
  onConnectHandler = handler;
}

export function broadcast(channel: string, data: unknown): void {
  if (clients.size === 0) return;
  const payload = JSON.stringify({ channel, data });
  for (const ws of clients.keys()) {
    if (ws.readyState === WebSocket.OPEN && ws.bufferedAmount < 4_000_000) ws.send(payload);
  }
}

/** Vehicles that at least one client is watching in 3D. */
export function sceneSubscriptions(): Set<string> {
  const out = new Set<string>();
  for (const s of clients.values()) if (s.sceneVehicle) out.add(s.sceneVehicle);
  return out;
}

export function sendScene(vehicleId: string, data: unknown): void {
  const payload = JSON.stringify({ channel: 'scene', data });
  for (const [ws, s] of clients) {
    if (s.sceneVehicle === vehicleId && ws.readyState === WebSocket.OPEN && ws.bufferedAmount < 2_000_000) ws.send(payload);
  }
}

export function clientCount(): number {
  return clients.size;
}

/** Disconnect dashboards whose session ended (sign-out, revoked, password changed, user disabled). */
export function closeSockets(match: (c: { sessionId: number; userId: number }) => boolean): void {
  for (const [ws, s] of clients) {
    if (match(s)) {
      clients.delete(ws);
      ws.close(WS_UNAUTHORIZED, 'Session ended');
    }
  }
}

/** Send a message to every dashboard of one user. */
export function sendToUser(userId: number, channel: string, data: unknown): void {
  const payload = JSON.stringify({ channel, data });
  for (const [ws, s] of clients) if (s.userId === userId && ws.readyState === WebSocket.OPEN) ws.send(payload);
}
