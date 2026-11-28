// Types exchanged between the server and the dashboard over REST and WebSocket.

import type { Decision, QualityAction, QualityDimension, QualityStatus, Role } from './constants';

export type Health = 'ok' | 'warn' | 'fail';

export interface EventRecord {
  id?: number;
  event_id: string;
  vehicle_id: string;
  event_time: string;
  gps_latitude: number | null;
  gps_longitude: number | null;
  speed_kmh: number | null;
  radar_distance_m: number | null;
  lane_detection: string | null;
  camera_status: string | null;
  brake_event: number | null;
  // ---- live-only fields -------------------------------------------------
  lidar_status?: string | null;
  gps_drift_m?: number | null;
  sensor_latency_ms?: number | null;
  clock_skew_ms?: number | null;
  map_version?: string | null;
  model_version?: string | null;
  ai_confidence?: number | null;
  ai_action?: string | null;
  time_to_collision_s?: number | null;
  decision?: Decision | null;
  path_b_triggered?: boolean;
  object_class?: string | null;
  object_count?: number | null;
  /** Ground truth from the simulation: used for labels/evaluation only, never as a live feature. */
  nearest_object_class?: string | null;
  object_occluded?: boolean;
  weather?: string | null;
  light_condition?: string | null;
  zone?: string | null;
  operator_takeover?: boolean;
  /** Automatic horn was sounding when the event was recorded. */
  horn?: boolean;
  scenario_id?: string | null;
  // ---- bookkeeping --------------------------------------------------------
  source: 'csv' | 'live';
  /** Vehicle that physically produced the record (differs from vehicle_id when an unknown ID is injected). */
  source_vehicle?: string | null;
  quality_status: QualityStatus;
  received_at: number;
  features?: number[] | null;
}

export interface QualityFailure {
  id?: number;
  event_ref: number | null;
  event_id: string;
  vehicle_id: string;
  source: 'csv' | 'live';
  rule: string;
  dimension: QualityDimension;
  /** Action proposed by this rule. */
  action: QualityAction;
  /** The single action applied to the record (most severe of all its failures). */
  record_action: QualityAction;
  reason: string;
  created_at: number;
}

export interface QuarantineItem {
  id: number;
  event_ref: number | null;
  event_id: string;
  vehicle_id: string;
  source: 'csv' | 'live';
  action: QualityAction;
  reasons: string[];
  raw: Record<string, unknown>;
  suggested: Record<string, unknown> | null;
  status: 'open' | 'approved' | 'rejected' | 'investigated';
  reviewer: string | null;
  reviewed_at: number | null;
  note: string | null;
  created_at: number;
}

export type AlertSeverity = 'info' | 'warning' | 'critical';

export interface AlertRecord {
  id: number;
  rule: string;
  severity: AlertSeverity;
  vehicle_id: string | null;
  title: string;
  message: string;
  status: 'open' | 'acknowledged' | 'resolved';
  count: number;
  created_at: number;
  last_seen: number;
  acknowledged_by: string | null;
  acknowledged_at: number | null;
  resolved_by: string | null;
  resolved_at: number | null;
}

export interface ClassRecall {
  recall: number;
  n: number;
}

export interface TestSetMetrics {
  n: number;
  accuracy: number;
  falseBrakeRate: number;
  missedHazardRate: number;
  perClassRecall: Record<string, ClassRecall>;
  confusion: number[][];
  byCondition: Record<string, ClassRecall>;
}

export interface ScenarioRunResult {
  scenario: string;
  seed: number;
  collision: boolean;
  collisionClass: string | null;
  nearMisses: number;
  emergencyBrakes: number;
  pathBInterventions: number;
  aiResponded: boolean;
  hardDecels: number;
  meanJerk: number;
  minGapM: number;
}

export interface SuiteMetrics {
  runs: number;
  collisions: number;
  nearMisses: number;
  emergencyBrakes: number;
  pathBInterventions: number;
  aiResponseRate: number;
  hardDecels: number;
  comfort: number;
  perScenario: ScenarioRunResult[];
}

/** Closed-loop driving test of the AI driver network (free driving with traffic, fixed seeds). */
export interface DrivingMetrics {
  km: number;
  collisions: number;
  departures: number;
  redLights: number;
  pathB: number;
  stuck: number;
  laneRms: number;
}

/** Held-out parking tests of the AI driver network (fixed seeds). */
export interface ParkingMetrics {
  tests: number;
  parked: number;
  failed: number;
  collisions: number;
  exited: number;
  avgParkTime: number;
}

/** Motion forecasting error at 3 s (m), against a constant-velocity guess. */
export interface PredictionMetrics {
  objects3s: number;
  constantVelocity3s: number;
  own3s: number;
}

export interface EvalReport {
  modelVersion: string;
  at: number;
  testSet: TestSetMetrics;
  suite: SuiteMetrics;
  driving?: DrivingMetrics;
  parking?: ParkingMetrics;
  prediction?: PredictionMetrics;
}

export interface GateCheck {
  metric: string;
  candidate: number;
  production: number | null;
  rule: string;
  pass: boolean;
  gated: boolean;
}

export interface GateResult {
  pass: boolean;
  comparedTo: string | null;
  reasons: string[];
  checks: GateCheck[];
  at: number;
}

export type ModelStatus = 'candidate' | 'rejected' | 'approved' | 'deployed' | 'rolled_back' | 'superseded';

export interface ModelInfo {
  id: number;
  version: string;
  created_at: number;
  status: ModelStatus;
  stage: string | null;
  training_run_id: number | null;
  parent_version: string | null;
  train_size: number;
  sha256: string;
  approved_by: string | null;
  approved_at: number | null;
  deployed_at: number | null;
  eval: EvalReport | null;
  gate: GateResult | null;
  lineage: Record<string, unknown> | null;
  shadow: ShadowStats | null;
  canary: CanaryStats | null;
  notes: string | null;
}

export interface TrainingRun {
  id: number;
  trigger: string;
  trigger_reason: string;
  started_by: string;
  started_at: number;
  finished_at: number | null;
  status: 'running' | 'completed' | 'failed';
  params: Record<string, unknown>;
  history: { epoch: number; loss: number; acc: number; val_loss: number; val_acc: number }[];
  dataset: Record<string, unknown> | null;
  candidate_version: string | null;
  error: string | null;
}

export type DeployVehicleStatus = 'pending' | 'downloading' | 'verified' | 'installed' | 'failed' | 'rejected';

export interface DeploymentVehicle {
  vehicle_id: string;
  stage: number;
  status: DeployVehicleStatus;
  progress: number;
  message: string;
  updated_at: number;
}

export interface Deployment {
  id: number;
  package_type: 'model' | 'map' | 'parking';
  package_version: string;
  package_hash: string;
  status: 'in_progress' | 'soaking' | 'completed' | 'halted' | 'failed' | 'rolled_back';
  stage: number;
  stage_label: string;
  started_by: string;
  started_at: number;
  finished_at: number | null;
  is_rollback: boolean;
  simulation: string | null;
  notes: string | null;
  soak_until: number | null;
  vehicles: DeploymentVehicle[];
}

export interface PackageInfo {
  id: number;
  type: 'model' | 'map' | 'parking';
  version: string;
  created_at: number;
  sha256: string;
  signature: string;
  status: string;
  source: string;
  description: string;
}

export interface PipelineStage {
  status: Health;
  detail: string;
}

export interface PipelineStatus {
  sources: PipelineStage;
  validation: PipelineStage;
  features: PipelineStage;
  model: PipelineStage;
  decision: PipelineStage;
  control: PipelineStage;
  log: PipelineStage;
}

export interface VehicleStatus {
  id: string;
  name: string;
  district: string;
  online: boolean;
  lat: number;
  lon: number;
  heading: number;
  speedKmh: number;
  decision: Decision;
  aiAction: string | null;
  confidence: number | null;
  ttc: number | null;
  radarDistance: number | null;
  pathB: boolean;
  modelVersion: string;
  mapVersion: string;
  zone: string;
  street: string;
  sensors: { camera: Health; lidar: Health; radar: Health; gps: Health; map: Health };
  sensorDetail: { camera: string; lidar: string; radar: string; gps: string; map: string };
  faults: string[];
  lastEventAt: number;
  eventsPerSec: number;
  pipeline: PipelineStatus;
  canary: boolean;
  shadowVersion: string | null;
  env: { light: string; weather: string };
  scenario: string | null;
  collisions: number;
  pathBCount: number;
  /** The current parking trip / session (if any). */
  parking: { phase: string; lot: string; bay: string; maneuver: string; goal: boolean } | null;
}

export interface SceneActor {
  id: number;
  cls: string;
  x: number;
  y: number;
  h: number;
  len: number;
  wid: number;
  height: number;
  occluded: boolean;
  cam: number;
  lidar: number;
  radar: number;
  inPath: boolean;
  pathBTarget: boolean;
  aiTarget: boolean;
  hit: boolean;
  parked: boolean;
  /** Turn indicator of other traffic. */
  signal: 'left' | 'right' | null;
}

/** What the vehicle controller is commanding right now (for the cockpit view). */
export interface VehicleControls {
  /** Steering-wheel angle in degrees (positive = left). */
  wheelDeg: number;
  /** Road-wheel angle in degrees. */
  steerDeg: number;
  /** 0..1 */
  throttle: number;
  /** 0..1 */
  brake: number;
  accel: number;
  gear: 'P' | 'R' | 'N' | 'D';
  signal: 'left' | 'right' | null;
  /** Who is in control this frame. */
  mode: 'ai' | 'code' | 'ai_minimal_risk' | 'ai_emergency' | 'path_b' | 'operator' | 'ai_off' | 'incident' | 'parking';
  modeLabel: string;
  speedLimit: number;
  maneuver: string;
  /** Automatic horn sounding this frame, and why. */
  horn: boolean;
  hornReason: string | null;
}

export interface SceneSnapshot {
  vid: string;
  t: number;
  ego: { x: number; y: number; h: number; v: number; decision: Decision; pathB: boolean; aiAction: string | null; conf: number | null; brake: boolean; controls: VehicleControls };
  actors: SceneActor[];
  /** Signalised junctions nearby: state and countdown (s) for traffic along the x and y axes. */
  lights: { node: number; x: string; y: string; cx: number; cy: number }[];
  /** Speed-limit signs nearby (world pose, facing the traffic they apply to). */
  signs: { x: number; y: number; h: number; value: number; school: boolean }[];
  clutter: { x: number; y: number }[];
  env: { light: string; weather: string };
  roadworks: number[];
  knownRoadworks: number[];
  zone: string;
  street: string;
  speedLimit: number;
  scenario: string | null;
  /** Cars parked in nearby lots (world pose). */
  lotCars: { x: number; y: number; h: number }[];
  /** Target bay while parking (world pose of the bay centre). */
  parkingTarget: { x: number; y: number; h: number } | null;
  /** What the AI driver network sees and predicts this frame. */
  ai: AiView | null;
}

export interface AiView {
  driver: 'ai' | 'instructor' | 'none';
  /** Its own predicted path for the next 1, 2, 3 s (world). */
  traj: { x: number; y: number }[];
  /** Predicted paths of the tracked road users (world, 1, 2, 3 s ahead). */
  objects: { id: number; kind: string; x: number; y: number; pts: { x: number; y: number }[] }[];
  /** 360-degree LiDAR: free distance (m) per 30-degree sector, sector 0 straight ahead. */
  lidar: number[];
  /** Detections: traffic light, speed-limit sign, position in the lane. */
  light: { state: string; p: number } | null;
  sign: { value: number; p: number } | null;
  laneOffset: number | null;
  rememberedLimit: number | null;
  gear: string;
  laneDecision: { move: string; p: number } | null;
}

export type LoopStage =
  | 'collecting'
  | 'triggered'
  | 'training'
  | 'evaluating'
  | 'shadow'
  | 'canary'
  | 'awaiting_approval'
  | 'deploying'
  | 'deployed'
  | 'rejected'
  | 'rolled_back';

export interface ShadowStats {
  candidate: string;
  production: string;
  startedAt: number;
  frames: number;
  disagreements: number;
  candidateRight: number;
  productionRight: number;
  neitherRight: number;
  candidateCaughtHazards: number;
  productionCaughtHazards: number;
  recent: { t: number; vehicle: string; production: string; candidate: string; truth: string; winner: string; cls: string }[];
}

export interface CanaryStats {
  vehicle: string;
  candidate: string;
  startedAt: number;
  durationS: number;
  frames: number;
  collisions: number;
  pathB: number;
  baselinePathBPerMin: number;
  canaryPathBPerMin: number;
  emergencies: number;
  status: 'running' | 'passed' | 'failed';
  reason: string | null;
}

export interface SelfTrainState {
  enabled: boolean;
  stage: LoopStage;
  stageSince: number;
  candidateVersion: string | null;
  productionVersion: string;
  lastTrigger: { type: string; reason: string; at: number } | null;
  hardCasesSinceLastRun: number;
  totalHardCases: number;
  hardCasesByType: Record<string, number>;
  liveRecall: Record<string, ClassRecall>;
  history: { stage: LoopStage; at: number; note: string }[];
  shadow: ShadowStats | null;
  canary: CanaryStats | null;
  lastResult: string | null;
  nextScheduledAt: number;
}

export interface RlEpisode {
  episode: number;
  reward: number;
  stage: number;
  stageName: string;
  collisions: number;
  nearMisses: number;
  pathB: number;
  progressM: number;
  at: number;
}

export interface SessionUser {
  username: string;
  name: string;
  role: Role;
  token: string;
}

export interface WsMessage<T = unknown> {
  channel: string;
  data: T;
}
