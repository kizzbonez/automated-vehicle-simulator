// Persistence of gated records: the event row, one quality_results row per
// failure (with the single record-level action) and, for records that need a
// human decision (quarantine / investigate), an entry in the quarantine queue.

import type { QualityAction } from '../../shared/constants';
import type { EventRecord, QualityFailure, QuarantineItem } from '../../shared/types';
import { db, parseJson } from '../db';
import { broadcast } from '../hub';
import type { GateFailure, GateOutcome } from './gate';

const insEvent = db.prepare(`INSERT INTO events (
  event_id, vehicle_id, source, source_vehicle, event_time, received_at, gps_latitude, gps_longitude, speed_kmh, radar_distance_m,
  lane_detection, camera_status, brake_event, lidar_status, gps_drift_m, sensor_latency_ms, clock_skew_ms, map_version, model_version,
  ai_confidence, ai_action, time_to_collision_s, decision, path_b_triggered, object_class, object_count, nearest_object_class,
  object_occluded, weather, light_condition, zone, operator_takeover, horn, scenario_id, quality_status, raw_json
) VALUES (
  @event_id, @vehicle_id, @source, @source_vehicle, @event_time, @received_at, @gps_latitude, @gps_longitude, @speed_kmh, @radar_distance_m,
  @lane_detection, @camera_status, @brake_event, @lidar_status, @gps_drift_m, @sensor_latency_ms, @clock_skew_ms, @map_version, @model_version,
  @ai_confidence, @ai_action, @time_to_collision_s, @decision, @path_b_triggered, @object_class, @object_count, @nearest_object_class,
  @object_occluded, @weather, @light_condition, @zone, @operator_takeover, @horn, @scenario_id, @quality_status, @raw_json
)`);

const insFailure = db.prepare('INSERT INTO quality_results (event_ref, event_id, vehicle_id, source, rule, dimension, action, record_action, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
const insQuarantine = db.prepare("INSERT INTO quarantine (event_ref, event_id, vehicle_id, source, action, reasons, raw_json, suggested_json, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)");

const str = (v: unknown) => (v === null || v === undefined ? null : String(v));
const numOrNull = (v: unknown) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const bool = (v: unknown) => (v ? 1 : 0);

/** Store a gated record. Returns the row id and the record as sent to the dashboard. */
export function storeRecord(raw: Record<string, any>, outcome: GateOutcome, source: 'csv' | 'live', receivedAt: number): { id: number; event: EventRecord } {
  const c = outcome.clean;
  const row = {
    event_id: str(raw.event_id) ?? '',
    vehicle_id: str(raw.vehicle_id) ?? '',
    source,
    source_vehicle: str(raw.source_vehicle ?? raw.vehicle_id),
    event_time: str(raw.event_time),
    received_at: receivedAt,
    gps_latitude: numOrNull(c.gps_latitude),
    gps_longitude: numOrNull(c.gps_longitude),
    speed_kmh: numOrNull(c.speed_kmh),
    radar_distance_m: numOrNull(c.radar_distance_m),
    lane_detection: str(c.lane_detection ?? raw.lane_detection),
    camera_status: str(c.camera_status ?? raw.camera_status),
    brake_event: numOrNull(raw.brake_event),
    lidar_status: str(raw.lidar_status),
    gps_drift_m: numOrNull(raw.gps_drift_m),
    sensor_latency_ms: numOrNull(raw.sensor_latency_ms),
    clock_skew_ms: numOrNull(raw.clock_skew_ms),
    map_version: str(raw.map_version),
    model_version: str(raw.model_version),
    ai_confidence: numOrNull(raw.ai_confidence),
    ai_action: str(raw.ai_action),
    time_to_collision_s: numOrNull(raw.time_to_collision_s),
    decision: str(raw.decision),
    path_b_triggered: bool(raw.path_b_triggered),
    object_class: str(raw.object_class),
    object_count: numOrNull(raw.object_count),
    nearest_object_class: str(raw.nearest_object_class),
    object_occluded: bool(raw.object_occluded),
    weather: str(raw.weather),
    light_condition: str(raw.light_condition),
    zone: str(raw.zone),
    operator_takeover: bool(raw.operator_takeover),
    horn: bool(raw.horn),
    scenario_id: str(raw.scenario_id),
    quality_status: outcome.status,
    raw_json: outcome.status === 'pass' ? null : JSON.stringify(raw),
  };
  const id = Number(insEvent.run(row).lastInsertRowid);
  const event: EventRecord = {
    ...(row as any),
    id,
    path_b_triggered: !!row.path_b_triggered,
    object_occluded: !!row.object_occluded,
    operator_takeover: !!row.operator_takeover,
    horn: !!row.horn,
    raw_json: undefined,
  };
  return { id, event };
}

export function storeFailures(eventRef: number | null, raw: Record<string, any>, failures: GateFailure[], recordAction: QualityAction | null, source: 'csv' | 'live', at: number): QualityFailure[] {
  const out: QualityFailure[] = [];
  for (const f of failures) {
    const qf: QualityFailure = {
      event_ref: eventRef,
      event_id: str(raw.event_id) ?? '',
      vehicle_id: str(raw.vehicle_id) ?? '',
      source,
      rule: f.rule,
      dimension: f.dimension,
      action: f.action,
      record_action: recordAction ?? f.action,
      reason: f.reason,
      created_at: at,
    };
    qf.id = Number(insFailure.run(qf.event_ref, qf.event_id, qf.vehicle_id, source, qf.rule, qf.dimension, qf.action, qf.record_action, qf.reason, at).lastInsertRowid);
    out.push(qf);
  }
  return out;
}

export function addQuarantine(eventRef: number | null, raw: Record<string, any>, action: QualityAction, reasons: string[], suggested: Record<string, unknown> | null, source: 'csv' | 'live', at: number): QuarantineItem {
  const info = insQuarantine.run(eventRef, str(raw.event_id) ?? '', str(raw.vehicle_id) ?? '', source, action, JSON.stringify(reasons), JSON.stringify(raw), suggested ? JSON.stringify(suggested) : null, at);
  const item: QuarantineItem = {
    id: Number(info.lastInsertRowid),
    event_ref: eventRef,
    event_id: str(raw.event_id) ?? '',
    vehicle_id: str(raw.vehicle_id) ?? '',
    source,
    action,
    reasons,
    raw,
    suggested,
    status: 'open',
    reviewer: null,
    reviewed_at: null,
    note: null,
    created_at: at,
  };
  broadcast('quarantine', { type: 'new', item });
  return item;
}

export function rowToQuarantine(r: any): QuarantineItem {
  return {
    id: r.id,
    event_ref: r.event_ref,
    event_id: r.event_id,
    vehicle_id: r.vehicle_id,
    source: r.source,
    action: r.action,
    reasons: parseJson<string[]>(r.reasons, []),
    raw: parseJson<Record<string, unknown>>(r.raw_json, {}),
    suggested: parseJson<Record<string, unknown> | null>(r.suggested_json, null),
    status: r.status,
    reviewer: r.reviewer,
    reviewed_at: r.reviewed_at,
    note: r.note,
    created_at: r.created_at,
  };
}

/** Run the full store path for one gated record. */
export function persistGated(raw: Record<string, any>, outcome: GateOutcome, source: 'csv' | 'live', at: number) {
  const { id, event } = storeRecord(raw, outcome, source, at);
  const failures = storeFailures(id, raw, outcome.failures, outcome.action, source, at);
  let quarantine: QuarantineItem | null = null;
  if (outcome.action === 'quarantine' || outcome.action === 'investigate') {
    quarantine = addQuarantine(id, raw, outcome.action, outcome.failures.filter((f) => f.action !== 'correct').map((f) => f.reason), outcome.suggested, source, at);
  }
  return { id, event, failures, quarantine };
}
