// Alerts & incidents. Rules are configurable on the Alerts page / Settings.
// Repeated alerts with the same key are grouped (count + last seen) instead of
// flooding the table. Acknowledge / resolve actions go to the audit trail.

import type { AlertRuleSettings } from '../shared/settings';
import type { AlertRecord, AlertSeverity } from '../shared/types';
import { audit, type Actor } from './audit';
import { db } from './db';
import { broadcast } from './hub';
import { getSettings } from './settings';

export const RULE_LABELS: Record<keyof AlertRuleSettings, string> = {
  emergency: 'EMERGENCY decision',
  pathB: 'Path B triggered',
  collision: 'Collision (simulation)',
  qualityPassRate: 'Quality pass rate below threshold',
  cameraDegraded: 'Camera degraded in too many events',
  drift: 'Data drift above threshold',
  vehicleOffline: 'Vehicle offline',
  otaFailure: 'OTA install failure',
  tamperedPackage: 'Tampered / invalid package',
  mapDelayed: 'Delayed map update',
  canary: 'Canary / rollout safety regression',
  unknownVehicle: 'Unknown vehicle ID in data',
};

export interface RaiseOptions {
  rule: keyof AlertRuleSettings | 'selftrain' | 'system';
  severity: AlertSeverity;
  vehicle?: string | null;
  title: string;
  message: string;
  dedupKey?: string;
  /** Group repeats with the same key within this window. */
  throttleMs?: number;
}

const COLS = 'id, rule, severity, vehicle_id, title, message, status, count, created_at, last_seen, acknowledged_by, acknowledged_at, resolved_by, resolved_at';

export function raiseAlert(o: RaiseOptions): AlertRecord | null {
  const rules = getSettings().alertRules as unknown as Record<string, boolean>;
  if (o.rule in rules && !rules[o.rule]) return null;
  const now = Date.now();
  const key = o.dedupKey ?? `${o.rule}:${o.vehicle ?? 'fleet'}`;
  const throttle = o.throttleMs ?? 30_000;
  const existing = db.prepare(`SELECT ${COLS} FROM alerts WHERE dedup_key = ? AND status != 'resolved' ORDER BY id DESC LIMIT 1`).get(key) as AlertRecord | undefined;
  if (existing && now - existing.last_seen < throttle) {
    db.prepare('UPDATE alerts SET count = count + 1, last_seen = ?, message = ? WHERE id = ?').run(now, o.message, existing.id);
    const updated = { ...existing, count: existing.count + 1, last_seen: now, message: o.message };
    broadcast('alerts', { type: 'update', alert: updated });
    return updated;
  }
  const info = db
    .prepare('INSERT INTO alerts (rule, severity, vehicle_id, title, message, dedup_key, status, count, created_at, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)')
    .run(o.rule, o.severity, o.vehicle ?? null, o.title, o.message, key, 'open', now, now);
  const alert = db.prepare(`SELECT ${COLS} FROM alerts WHERE id = ?`).get(Number(info.lastInsertRowid)) as AlertRecord;
  broadcast('alerts', { type: 'new', alert });
  return alert;
}

export function listAlerts(opts: { status?: string; limit?: number } = {}): AlertRecord[] {
  const limit = Math.min(1000, opts.limit ?? 300);
  if (opts.status && opts.status !== 'all') return db.prepare(`SELECT ${COLS} FROM alerts WHERE status = ? ORDER BY id DESC LIMIT ?`).all(opts.status, limit) as AlertRecord[];
  return db.prepare(`SELECT ${COLS} FROM alerts ORDER BY id DESC LIMIT ?`).all(limit) as AlertRecord[];
}

export function openAlertCount(): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM alerts WHERE status = 'open'").get() as { n: number }).n;
}

export function ackAlert(id: number, actor: Actor, note = ''): AlertRecord | null {
  const now = Date.now();
  db.prepare("UPDATE alerts SET status = 'acknowledged', acknowledged_by = ?, acknowledged_at = ? WHERE id = ? AND status = 'open'").run(actor.name, now, id);
  return finishChange(id, actor, 'alert.acknowledge', note);
}

export function resolveAlert(id: number, actor: Actor, note = ''): AlertRecord | null {
  const now = Date.now();
  db.prepare("UPDATE alerts SET status = 'resolved', resolved_by = ?, resolved_at = ? WHERE id = ? AND status != 'resolved'").run(actor.name, now, id);
  return finishChange(id, actor, 'alert.resolve', note);
}

function finishChange(id: number, actor: Actor, action: string, note: string): AlertRecord | null {
  const alert = db.prepare(`SELECT ${COLS} FROM alerts WHERE id = ?`).get(id) as AlertRecord | undefined;
  if (!alert) return null;
  audit(actor, action, `alert:${id}`, { title: alert.title, note });
  broadcast('alerts', { type: 'update', alert });
  return alert;
}

export function alertTrail(id: number) {
  return db.prepare("SELECT ts, actor, role, action, details FROM audit_log WHERE target = ? ORDER BY id").all(`alert:${id}`);
}
