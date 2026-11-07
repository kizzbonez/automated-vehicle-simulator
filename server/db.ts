// SQLite storage (better-sqlite3). Everything that must survive a restart lives
// here: events, quality results, quarantine, alerts, driving logs, training
// runs, the model registry (weights + SHA-256), OTA packages and deployments,
// the audit log and settings.

import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

export const DATA_DIR = process.env.DATA_DIR || path.resolve('data');
fs.mkdirSync(DATA_DIR, { recursive: true });

export const db = new Database(path.join(DATA_DIR, 'av_platform.sqlite'));
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');
db.pragma('foreign_keys = OFF');

db.exec(`
CREATE TABLE IF NOT EXISTS vehicles (
  id TEXT PRIMARY KEY, name TEXT, district TEXT, anchor_lat REAL, anchor_lon REAL,
  model_version TEXT, map_version TEXT, registered_at INTEGER, status TEXT
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT, vehicle_id TEXT, source TEXT, source_vehicle TEXT, event_time TEXT, received_at INTEGER,
  gps_latitude REAL, gps_longitude REAL, speed_kmh REAL, radar_distance_m REAL,
  lane_detection TEXT, camera_status TEXT, brake_event INTEGER,
  lidar_status TEXT, gps_drift_m REAL, sensor_latency_ms REAL, clock_skew_ms REAL,
  map_version TEXT, model_version TEXT, ai_confidence REAL, ai_action TEXT, time_to_collision_s REAL,
  decision TEXT, path_b_triggered INTEGER, object_class TEXT, object_count INTEGER,
  nearest_object_class TEXT, object_occluded INTEGER, weather TEXT, light_condition TEXT,
  zone TEXT, operator_takeover INTEGER, scenario_id TEXT, quality_status TEXT, raw_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_events_received ON events(received_at);
CREATE INDEX IF NOT EXISTS idx_events_vehicle ON events(vehicle_id, received_at);
CREATE INDEX IF NOT EXISTS idx_events_source ON events(source, id);

CREATE TABLE IF NOT EXISTS quality_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_ref INTEGER, event_id TEXT, vehicle_id TEXT, source TEXT,
  rule TEXT, dimension TEXT, action TEXT, record_action TEXT, reason TEXT, created_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_quality_created ON quality_results(created_at);
CREATE INDEX IF NOT EXISTS idx_quality_source ON quality_results(source, id);

CREATE TABLE IF NOT EXISTS quarantine (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_ref INTEGER, event_id TEXT, vehicle_id TEXT, source TEXT, action TEXT,
  reasons TEXT, raw_json TEXT, suggested_json TEXT, status TEXT,
  reviewer TEXT, reviewed_at INTEGER, note TEXT, created_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_quarantine_status ON quarantine(status, id);

CREATE TABLE IF NOT EXISTS alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rule TEXT, severity TEXT, vehicle_id TEXT, title TEXT, message TEXT, dedup_key TEXT,
  status TEXT, count INTEGER, created_at INTEGER, last_seen INTEGER,
  acknowledged_by TEXT, acknowledged_at INTEGER, resolved_by TEXT, resolved_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_alerts_status ON alerts(status, id);

CREATE TABLE IF NOT EXISTS driving_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at INTEGER, vehicle_id TEXT, event_id TEXT, features TEXT, label TEXT, label_source TEXT,
  hard_case INTEGER, hard_type TEXT, object_class TEXT, occluded INTEGER, night INTEGER, weather TEXT,
  scenario_id TEXT, model_version TEXT, approved INTEGER DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_logs_hard ON driving_logs(hard_case, id);

CREATE TABLE IF NOT EXISTS training_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trigger TEXT, trigger_reason TEXT, started_by TEXT, started_at INTEGER, finished_at INTEGER,
  status TEXT, params TEXT, history TEXT, dataset TEXT, candidate_version TEXT, error TEXT
);

CREATE TABLE IF NOT EXISTS models (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  version TEXT UNIQUE, created_at INTEGER, status TEXT, stage TEXT, training_run_id INTEGER,
  parent_version TEXT, train_size INTEGER, sha256 TEXT, weights TEXT, feature_stats TEXT,
  approved_by TEXT, approved_at INTEGER, deployed_at INTEGER,
  eval TEXT, gate TEXT, lineage TEXT, shadow TEXT, canary TEXT, notes TEXT
);

CREATE TABLE IF NOT EXISTS packages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT, version TEXT, created_at INTEGER, payload TEXT, sha256 TEXT, signature TEXT,
  manifest TEXT, status TEXT, source TEXT, description TEXT
);

CREATE TABLE IF NOT EXISTS deployments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  package_id INTEGER, package_type TEXT, package_version TEXT, package_hash TEXT,
  status TEXT, stage INTEGER, started_by TEXT, started_at INTEGER, finished_at INTEGER,
  is_rollback INTEGER, simulation TEXT, notes TEXT, soak_until INTEGER
);

CREATE TABLE IF NOT EXISTS deployment_status (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  deployment_id INTEGER, vehicle_id TEXT, stage INTEGER, status TEXT, progress REAL,
  message TEXT, updated_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_depstatus ON deployment_status(deployment_id);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER, actor TEXT, role TEXT, action TEXT, target TEXT, details TEXT
);

CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);

CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, username TEXT, name TEXT, role TEXT, created_at INTEGER);

CREATE TABLE IF NOT EXISTS rl_episodes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  episode INTEGER, reward REAL, stage INTEGER, stage_name TEXT, collisions INTEGER,
  near_misses INTEGER, path_b INTEGER, progress_m REAL, at INTEGER
);

CREATE TABLE IF NOT EXISTS csv_imports (
  id INTEGER PRIMARY KEY AUTOINCREMENT, filename TEXT, imported_at INTEGER, imported_by TEXT, report TEXT
);
`);

// Lightweight migrations for databases created by an earlier version.
const eventCols = (db.prepare('PRAGMA table_info(events)').all() as { name: string }[]).map((c) => c.name);
if (!eventCols.includes('horn')) db.exec('ALTER TABLE events ADD COLUMN horn INTEGER');
// AI driver training data from live driving: network inputs + the instructor's label (DAgger).
db.exec(`CREATE TABLE IF NOT EXISTS control_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER, vehicle_id TEXT, model_version TEXT,
  x TEXT, labels TEXT, lot INTEGER
)`);
const vehicleCols = (db.prepare('PRAGMA table_info(vehicles)').all() as { name: string }[]).map((c) => c.name);
if (!vehicleCols.includes('parking_version')) db.exec('ALTER TABLE vehicles ADD COLUMN parking_version TEXT');

export function kvGet<T>(key: string, fallback: T): T {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  if (!row) return fallback;
  try {
    return JSON.parse(row.value) as T;
  } catch {
    return fallback;
  }
}

export function kvSet(key: string, value: unknown): void {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value));
}

export function parseJson<T>(s: string | null | undefined, fallback: T): T {
  if (!s) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
}
