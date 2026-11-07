// Data quality gate. Runs on EVERY record (CSV import and live stream) before
// anything reaches the AI model or the training data.
//
// Each failure records a dimension, rule, reason and proposed action. The
// record then gets exactly ONE action: the most severe of its failures
// (correct < investigate < quarantine < reject). Only "pass" and "corrected"
// records may be used by the model or written to the driving logs.

import {
  ACTION_SEVERITY,
  ALLOWED_OBJECT_CLASSES,
  CAMERA_STATUSES,
  LIDAR_STATUSES,
  LIGHT_CONDITIONS,
  OPERATING_AREA,
  WEATHERS,
  type QualityAction,
  type QualityDimension,
  type QualityStatus,
} from '../../shared/constants';

export interface GateFailure {
  rule: string;
  dimension: QualityDimension;
  action: QualityAction;
  reason: string;
  field?: string;
  value?: unknown;
  recommendation?: string;
}

export interface GateOutcome {
  status: QualityStatus;
  action: QualityAction | null;
  failures: GateFailure[];
  /** Typed values after safe corrections (e.g. "centre" -> "Center"). */
  clean: Record<string, any>;
  /** Corrections a reviewer could approve. */
  suggested: Record<string, unknown> | null;
}

export interface GateContext {
  mode: 'csv' | 'live';
  receivedAt: number;
  latencyBudgetMs: number;
  clockSkewBudgetMs: number;
  /** Control-loop frame checks skip the duplicate/ID bookkeeping (done once per emitted event). */
  skipUniqueness?: boolean;
}

const REQUIRED_BASE = [
  'event_id',
  'vehicle_id',
  'event_time',
  'gps_latitude',
  'gps_longitude',
  'speed_kmh',
  'radar_distance_m',
  'lane_detection',
  'camera_status',
  'brake_event',
];
const REQUIRED_LIVE = ['object_class', 'weather', 'light_condition', 'lidar_status'];
const TIME_RE = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/;

const isBlank = (v: unknown) => v === null || v === undefined || (typeof v === 'string' && v.trim() === '');
const num = (v: unknown): number | null => {
  if (isBlank(v)) return null;
  const n = typeof v === 'number' ? v : Number(String(v).trim());
  return Number.isFinite(n) ? n : null;
};

export function parseEventTime(s: string): Date | null {
  const m = TIME_RE.exec(s.trim());
  if (!m) return null;
  const d = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  if (d.getFullYear() !== +m[1] || d.getMonth() !== +m[2] - 1 || d.getDate() !== +m[3]) return null;
  return d;
}

export function formatEventTime(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export class QualityGate {
  private seen = new Set<string>();
  private seenOrder: string[] = [];
  private lastSeq = new Map<string, number>();

  constructor(
    private fleetIds: Set<string>,
    private maxRemembered = 200_000,
  ) {}

  reset(): void {
    this.seen.clear();
    this.seenOrder = [];
    this.lastSeq.clear();
  }

  /** Live streams: detect gaps in a vehicle's sequence (dropped events). */
  checkSequenceGap(vehicleId: string, seq: number): GateFailure | null {
    const last = this.lastSeq.get(vehicleId);
    if (last === undefined || seq > last) this.lastSeq.set(vehicleId, seq);
    if (last !== undefined && seq > last + 1) {
      const missing = seq - last - 1;
      return {
        rule: 'id_sequence_gap',
        dimension: 'uniqueness',
        action: 'investigate',
        reason: `Gap in ${vehicleId} event sequence: ${missing} event(s) missing after #${last}`,
      };
    }
    return null;
  }

  check(raw: Record<string, any>, ctx: GateContext): GateOutcome {
    const failures: GateFailure[] = [];
    const clean: Record<string, any> = { ...raw };
    const suggested: Record<string, unknown> = {};
    const add = (f: GateFailure) => failures.push(f);

    // ---- Completeness ------------------------------------------------------
    const required = (ctx.mode === 'live' ? [...REQUIRED_BASE, ...REQUIRED_LIVE] : REQUIRED_BASE).filter((k) => !(ctx.skipUniqueness && k === 'event_id'));
    const blanks = new Set<string>();
    for (const field of required) {
      if (isBlank(raw[field])) {
        blanks.add(field);
        add({
          rule: 'required_field_blank',
          dimension: 'completeness',
          action: 'quarantine',
          field,
          value: '',
          reason: `Blank required field: ${field}`,
          recommendation: `Recover ${field} from the vehicle's raw sensor log, or keep the record out of training.`,
        });
      }
    }

    // ---- Validity ----------------------------------------------------------
    const lat = num(raw.gps_latitude);
    const lon = num(raw.gps_longitude);
    const speed = num(raw.speed_kmh);
    const radar = num(raw.radar_distance_m);
    if (!blanks.has('gps_latitude')) {
      if (lat === null || lat < -90 || lat > 90) {
        add({ rule: 'latitude_range', dimension: 'validity', action: 'reject', field: 'gps_latitude', value: raw.gps_latitude, reason: `Latitude ${raw.gps_latitude} is outside -90..90 (impossible value)`, recommendation: 'Reject: a GPS fix cannot have this latitude.' });
      } else if (lat < OPERATING_AREA.latMin || lat > OPERATING_AREA.latMax) {
        add({ rule: 'outside_operating_area', dimension: 'validity', action: 'quarantine', field: 'gps_latitude', value: lat, reason: `Latitude ${lat} is outside the Metro Manila operating area (${OPERATING_AREA.latMin}-${OPERATING_AREA.latMax})`, recommendation: 'Check for GPS drift or a mis-registered vehicle.' });
      }
    }
    if (!blanks.has('gps_longitude')) {
      if (lon === null || lon < -180 || lon > 180) {
        add({ rule: 'longitude_range', dimension: 'validity', action: 'reject', field: 'gps_longitude', value: raw.gps_longitude, reason: `Longitude ${raw.gps_longitude} is outside -180..180 (impossible value)` });
      } else if (lon < OPERATING_AREA.lonMin || lon > OPERATING_AREA.lonMax) {
        add({ rule: 'outside_operating_area', dimension: 'validity', action: 'quarantine', field: 'gps_longitude', value: lon, reason: `Longitude ${lon} is outside the operating area (${OPERATING_AREA.lonMin}-${OPERATING_AREA.lonMax})` });
      }
    }
    if (!blanks.has('speed_kmh') && (speed === null || speed < 0 || speed > 200)) {
      add({ rule: 'speed_range', dimension: 'validity', action: 'reject', field: 'speed_kmh', value: raw.speed_kmh, reason: `Speed ${raw.speed_kmh} km/h is outside 0-200 km/h`, recommendation: 'Reject: physically impossible speed for this vehicle.' });
    }
    if (!blanks.has('radar_distance_m') && (radar === null || radar < 0)) {
      add({ rule: 'radar_non_negative', dimension: 'validity', action: 'reject', field: 'radar_distance_m', value: raw.radar_distance_m, reason: `Radar distance ${raw.radar_distance_m} m is negative`, recommendation: 'Reject: a distance cannot be negative (sensor fault).' });
    }
    if (!blanks.has('event_time')) {
      const t = parseEventTime(String(raw.event_time));
      if (!t) {
        add({ rule: 'timestamp_format', dimension: 'validity', action: 'quarantine', field: 'event_time', value: raw.event_time, reason: `Timestamp "${raw.event_time}" is not in YYYY-MM-DD HH:MM:SS format`, recommendation: 'Recover the exact time from the vehicle log; never guess it.' });
      } else if (ctx.mode === 'live') {
        const offset = t.getTime() - ctx.receivedAt;
        if (Math.abs(offset) > 2500) {
          add({ rule: 'event_time_offset', dimension: 'timeliness', action: 'quarantine', field: 'event_time', value: raw.event_time, reason: `Event time is ${(offset / 1000).toFixed(1)} s ${offset > 0 ? 'ahead of' : 'behind'} the server clock (vehicle clock skew)` });
        }
      }
    }
    if (!blanks.has('brake_event')) {
      const b = num(raw.brake_event);
      if (b !== 0 && b !== 1) {
        add({ rule: 'brake_event_binary', dimension: 'validity', action: 'quarantine', field: 'brake_event', value: raw.brake_event, reason: `brake_event must be 0 or 1, got "${raw.brake_event}"`, recommendation: 'Check the brake log; a reviewer may correct the label to 0 or 1.' });
      }
      clean.brake_event = b;
    }
    if (ctx.mode === 'live') {
      const conf = num(raw.ai_confidence);
      if (raw.ai_confidence != null && (conf === null || conf < 0 || conf > 1)) {
        add({ rule: 'confidence_range', dimension: 'validity', action: 'reject', field: 'ai_confidence', value: raw.ai_confidence, reason: `AI confidence ${raw.ai_confidence} outside 0..1` });
      }
      const drift = num(raw.gps_drift_m);
      if (raw.gps_drift_m != null && (drift === null || drift < 0)) {
        add({ rule: 'gps_drift_range', dimension: 'validity', action: 'reject', field: 'gps_drift_m', value: raw.gps_drift_m, reason: `GPS drift ${raw.gps_drift_m} m is invalid` });
      }
    }

    // ---- Consistency -------------------------------------------------------
    if (!blanks.has('lane_detection')) {
      const v = String(raw.lane_detection).trim();
      const lower = v.toLowerCase();
      const map: Record<string, string> = { left: 'Left', center: 'Center', centre: 'Center', middle: 'Center', right: 'Right' };
      if (['Left', 'Center', 'Right'].includes(v)) clean.lane_detection = v;
      else if (map[lower]) {
        clean.lane_detection = map[lower];
        add({ rule: 'lane_label_normalised', dimension: 'consistency', action: 'correct', field: 'lane_detection', value: v, reason: `lane_detection "${v}" mapped to "${map[lower]}"`, recommendation: 'Auto-corrected; fix the label spelling at the source.' });
      } else {
        add({ rule: 'lane_label_unknown', dimension: 'consistency', action: 'investigate', field: 'lane_detection', value: v, reason: `Unknown lane_detection value "${v}"` });
      }
    }
    if (!blanks.has('camera_status')) {
      const v = String(raw.camera_status).trim();
      const hit = CAMERA_STATUSES.find((c) => c.toLowerCase() === v.toLowerCase());
      if (hit && hit !== v) {
        clean.camera_status = hit;
        add({ rule: 'camera_status_case', dimension: 'consistency', action: 'correct', field: 'camera_status', value: v, reason: `camera_status "${v}" normalised to "${hit}"` });
      } else if (!hit) {
        add({ rule: 'camera_status_unknown', dimension: 'consistency', action: 'investigate', field: 'camera_status', value: v, reason: `Unknown camera_status "${v}" (allowed: OK, Degraded) - flag for review`, recommendation: 'Ask the vehicle team what this status means before mapping it to OK or Degraded.' });
        suggested.camera_status = 'OK';
      }
    }
    if (ctx.mode === 'live') {
      if (!blanks.has('object_class') && !ALLOWED_OBJECT_CLASSES.includes(String(raw.object_class))) {
        add({ rule: 'object_class_unknown', dimension: 'consistency', action: 'investigate', field: 'object_class', value: raw.object_class, reason: `Unknown object_class "${raw.object_class}" - not in the allowed class list, flag for review` });
      }
      if (!blanks.has('lidar_status') && !(LIDAR_STATUSES as readonly string[]).includes(String(raw.lidar_status))) {
        add({ rule: 'lidar_status_unknown', dimension: 'consistency', action: 'investigate', field: 'lidar_status', value: raw.lidar_status, reason: `Unknown lidar_status "${raw.lidar_status}"` });
      }
      if (!blanks.has('weather') && !(WEATHERS as readonly string[]).includes(String(raw.weather))) {
        add({ rule: 'weather_unknown', dimension: 'consistency', action: 'investigate', field: 'weather', value: raw.weather, reason: `Unknown weather "${raw.weather}"` });
      }
      if (!blanks.has('light_condition') && !(LIGHT_CONDITIONS as readonly string[]).includes(String(raw.light_condition))) {
        add({ rule: 'light_unknown', dimension: 'consistency', action: 'investigate', field: 'light_condition', value: raw.light_condition, reason: `Unknown light_condition "${raw.light_condition}"` });
      }
    }

    // ---- Uniqueness --------------------------------------------------------
    const id = String(raw.event_id ?? '').trim();
    if (id && !ctx.skipUniqueness) {
      if (this.seen.has(id)) {
        add({ rule: 'duplicate_event_id', dimension: 'uniqueness', action: 'reject', field: 'event_id', value: id, reason: `Duplicate event_id ${id}: first copy kept, this copy dropped`, recommendation: 'Drop the duplicate; check the uploader for retries.' });
      } else {
        this.seen.add(id);
        this.seenOrder.push(id);
        if (this.seenOrder.length > this.maxRemembered) {
          const old = this.seenOrder.splice(0, this.seenOrder.length - this.maxRemembered);
          for (const o of old) this.seen.delete(o);
        }
      }
    }

    // ---- Integrity ---------------------------------------------------------
    if (!blanks.has('vehicle_id') && !this.fleetIds.has(String(raw.vehicle_id).trim())) {
      add({ rule: 'unknown_vehicle', dimension: 'integrity', action: 'investigate', field: 'vehicle_id', value: raw.vehicle_id, reason: `Vehicle ${raw.vehicle_id} is not in the fleet registry - investigate`, recommendation: 'Investigate: unregistered vehicle or a typo in the vehicle ID.' });
    }

    // ---- Timeliness (Dependency 1: sensor latency and time sync) ------------
    if (ctx.mode === 'live') {
      const latency = num(raw.sensor_latency_ms);
      if (latency !== null && latency > ctx.latencyBudgetMs) {
        add({ rule: 'latency_budget', dimension: 'timeliness', action: 'quarantine', field: 'sensor_latency_ms', value: latency, reason: `Sensor latency ${Math.round(latency)} ms exceeds the ${ctx.latencyBudgetMs} ms budget (stale data)` });
      }
      const skew = num(raw.clock_skew_ms);
      if (skew !== null && Math.abs(skew) > ctx.clockSkewBudgetMs) {
        add({ rule: 'sensor_clock_skew', dimension: 'timeliness', action: 'quarantine', field: 'clock_skew_ms', value: skew, reason: `Clock skew ${Math.round(skew)} ms between camera and LiDAR exceeds ${ctx.clockSkewBudgetMs} ms: time sync / fusion not trustworthy` });
      }
    }

    // ---- Accuracy (cross-field plausibility) --------------------------------
    const brake = num(raw.brake_event);
    if (radar !== null && speed !== null && radar >= 0 && speed >= 0 && speed <= 200 && radar < 10 && speed > 60 && brake === 0) {
      add({
        rule: 'close_object_no_brake',
        dimension: 'accuracy',
        action: 'investigate',
        reason: `Object at ${radar} m while driving ${speed} km/h with no brake: possible near miss or wrong label - send for human review`,
        recommendation: 'Human review: confirm whether this was a near miss or a mislabelled brake_event.',
      });
    }

    // ---- Typed clean values ---------------------------------------------------
    clean.gps_latitude = lat;
    clean.gps_longitude = lon;
    clean.speed_kmh = speed;
    clean.radar_distance_m = radar;

    let action: QualityAction | null = null;
    for (const f of failures) if (!action || ACTION_SEVERITY[f.action] > ACTION_SEVERITY[action]) action = f.action;
    const status: QualityStatus = !action ? 'pass' : action === 'correct' ? 'corrected' : action;
    return { status, action, failures, clean, suggested: Object.keys(suggested).length ? suggested : null };
  }
}

/** CSV only: find gaps like AV0071 -> AV0073 (AV0072 missing). */
export function findIdGaps(ids: string[]): { missing: string; before: string; after: string }[] {
  const parsed = ids
    .map((id) => {
      const m = /^([A-Za-z]*)(\d+)$/.exec(id.trim());
      return m ? { prefix: m[1], n: Number(m[2]), width: m[2].length, id } : null;
    })
    .filter(Boolean) as { prefix: string; n: number; width: number; id: string }[];
  const unique = [...new Map(parsed.map((p) => [p.n, p])).values()].sort((a, b) => a.n - b.n);
  const out: { missing: string; before: string; after: string }[] = [];
  for (let i = 1; i < unique.length; i++) {
    for (let n = unique[i - 1].n + 1; n < unique[i].n; n++) {
      out.push({ missing: `${unique[i].prefix}${String(n).padStart(unique[i].width, '0')}`, before: unique[i - 1].id, after: unique[i].id });
    }
  }
  return out;
}
