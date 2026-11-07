// The AI driver: ONE neural network that drives the car on the road and parks it.
// It sees only what the vehicle's sensors and maps provide and commands the
// actuators directly:
//
//   inputs  - speed; raw camera evidence for lane lines, traffic lights (lamp
//             colours, countdown digits) and speed-limit signs; the route line
//             ahead (lane camera, or the HD map inside junctions); forward radar to
//             the vehicle ahead; the 360-degree roof LiDAR scan (12 sectors); the
//             tracked road users around the car; parking context (target bay, gear,
//             ultrasonic parking sensors); and what the perception network reports
//             (hazard probabilities, distance, time-to-collision).
//   outputs - steering-wheel angle, accelerator / brake, gear (D / R / P), a lane
//             decision (keep, move left, move right - including passing an obstacle),
//             its own trajectory for the next 3 s, the predicted trajectories of the
//             tracked road users (motion forecasting), and what it detected: the
//             traffic-light state, the speed-limit sign and its position in the lane.
//
// Shared by the server (training, in-vehicle inference) and the browser.
// With the AI switched off nothing drives the car: it brakes to a standstill.

import type { DenseLayer } from './features';

export const PREVIEW_DISTANCES = [4, 8, 14, 22] as const;
/** Speed-limit sign values the camera can read (km/h). */
export const SIGN_VALUES = [20, 30, 40, 50, 60, 80] as const;
/** Detection heads: traffic light (none / red / yellow / green) and sign (none + values). */
export const LIGHT_CLASSES = ['none', 'red', 'yellow', 'green'] as const;

export const CONTROL_FEATURE_NAMES = [
  'speed',
  'map_speed_limit',
  'remembered_speed_limit',
  'night',
  'visibility_loss',
  'sensors_ok',
  'perception_valid',
  'hazard_slow',
  'hazard_brake',
  'hazard_confidence',
  'hazard_gap',
  'hazard_ttc',
  'hazard_closing',
  'hazard_tracked',
  'lead_gap',
  'lead_closing',
  'lead_present',
  'cam_light_visible',
  'cam_light_distance',
  'cam_light_red',
  'cam_light_yellow',
  'cam_light_green',
  'cam_light_countdown',
  'cam_sign_visible',
  'cam_sign_distance',
  ...SIGN_VALUES.map((v) => `cam_sign_evidence_${v}`),
  'stop_point_gap',
  'stop_point_hold',
  'turn_ahead',
  'route_4m',
  'route_8m',
  'route_14m',
  'route_22m',
  'cam_lane_detected',
  'cam_lane_offset',
  'cam_lane_heading',
  'cam_lane_confidence',
  'target_lane_delta',
  'steering',
  'blocked_time',
  'wait_time',
  'slow_lead_time',
  'left_lane_free',
  'right_lane_free',
  'can_move_left',
  'can_move_right',
  'oncoming_clear',
  'oncoming_close',
  'in_oncoming_lane',
  'own_lane_clear',
  'own_lane_blocked_beside',
  'blocker_ahead',
  'room_to_pass',
  'near_junction',
  'lane_change_blocked',
  ...Array.from({ length: 12 }, (_, i) => `lidar360_dist_${i * 30}`),
  ...Array.from({ length: 12 }, (_, i) => `lidar360_closing_${i * 30}`),
  'in_parking_lot',
  'goal_exit_lot',
  'bay_x',
  'bay_y',
  'bay_heading_sin',
  'bay_heading_cos',
  'gear_d',
  'gear_r',
  'gear_p',
  'time_in_gear',
  'speed_signed',
  'ultrasonic_front',
  'ultrasonic_rear',
  'path_direction',
  'path_stop_gap',
  'path_heading_error',
  ...Array.from({ length: 6 }, (_, i) => [`obj${i}_present`, `obj${i}_x`, `obj${i}_y`, `obj${i}_vx`, `obj${i}_vy`, `obj${i}_person`, `obj${i}_animal`, `obj${i}_twowheeler`, `obj${i}_vehicle`, `obj${i}_on_road`]).flat(),
] as const;

export const NUM_CONTROL_FEATURES = CONTROL_FEATURE_NAMES.length;
/** Inputs added in this version (older networks are adapted by feature name). */
const ADDED_FEATURES = ['path_direction', 'path_stop_gap', 'path_heading_error'];
const LEGACY_FEATURE_NAMES = CONTROL_FEATURE_NAMES.filter((n) => !ADDED_FEATURES.includes(n));
export const FEATURE_INDEX = (name: string) => CONTROL_FEATURE_NAMES.indexOf(name as any);
export const SECTORS = 12;
export const SLOTS = 6;
/** Prediction horizon: positions at 1, 2 and 3 s. */
export const HORIZON = [1, 2, 3] as const;
export const GEARS = ['D', 'R', 'P'] as const;
export type Gear = (typeof GEARS)[number];

/** Lane decision classes (head output order). */
export const LANE_MOVES = ['left', 'keep', 'right'] as const;
export type LaneMove = -1 | 0 | 1;
export const moveToIndex = (m: LaneMove) => (m === 1 ? 0 : m === 0 ? 1 : 2);
export const indexToMove = (i: number): LaneMove => (i === 0 ? 1 : i === 1 ? 0 : -1);

/** Output scaling: the network predicts steer / STEER_SCALE and accel / ACCEL_SCALE. */
export const STEER_SCALE = 0.3;
export const ACCEL_SCALE = 4;
/** Trajectory scaling: own path (forward / sideways), other road users' displacement. */
export const TRAJ_FWD_SCALE = 40;
export const TRAJ_LAT_SCALE = 10;
export const OBJ_SCALE = 15;

export interface TrackedSlot {
  kind: 'person' | 'animal' | 'twowheeler' | 'vehicle';
  x: number;
  y: number;
  vx: number;
  vy: number;
  onRoad: boolean;
}

export interface ParkingContext {
  goalExit: boolean;
  /** Target bay centre and heading in the car frame. */
  bayX: number;
  bayY: number;
  bayHeading: number;
  gear: Gear;
  timeInGear: number;
  speedSigned: number;
  ultrasonicFront: number;
  ultrasonicRear: number;
  /** The planned path (lot route, or the parking manoeuvre): direction here (+1 forward, -1 reverse), distance to the next stop point, heading error. */
  pathDir: number;
  pathStopGap: number;
  pathHeadingError: number;
}

/** What the camera sees of a traffic signal head (lamp brightness, countdown digits). */
export interface LightEvidence {
  dist: number;
  red: number;
  yellow: number;
  green: number;
  /** Countdown display reading (s), null if not readable. */
  countdown: number | null;
}

/** What the camera sees of a speed-limit sign (evidence per possible value). */
export interface SignEvidence {
  dist: number;
  scores: number[];
}

/** Lane-line measurement from the lane camera. */
export interface LaneEvidence {
  offset: number;
  heading: number;
  confidence: number;
}

export interface ControlInput {
  speed: number; // m/s
  mapSpeedLimit: number; // m/s (installed HD map)
  rememberedLimit: number; // m/s (the last sign the AI read)
  night: boolean;
  visibilityLoss: number;
  sensorsOk: boolean;
  perceptionValid: boolean;
  hazardProbs: number[] | null; // proceed / slow / brake from the perception network
  hazardConfidence: number;
  hazardGap: number | null;
  hazardTtc: number | null;
  hazardClosing: number;
  hazardTracked: boolean;
  leadGap: number | null;
  leadClosing: number;
  light: LightEvidence | null;
  sign: SignEvidence | null;
  stopGap: number | null;
  stopHold: boolean;
  turnAhead: number | null;
  preview: number[]; // lateral offsets of the route line (m, + = left)
  lane: LaneEvidence | null;
  targetLaneDelta: number; // lanes between the current and the chosen lane (+ = left)
  steering: number; // rad, current road-wheel angle
  blockedTime: number;
  waitTime: number;
  slowLeadTime: number;
  leftLaneFree: boolean;
  rightLaneFree: boolean;
  canLeft: boolean;
  canRight: boolean;
  oncomingClear: number; // m
  oncomingClose: boolean;
  inOncoming: boolean;
  ownLaneClear: boolean;
  ownBlockedBeside: boolean;
  blockerAhead: boolean;
  roomToPass: number; // m (remaining street length minus the length needed to pass)
  nearJunction: boolean;
  laneChangeBlocked: boolean;
  /** 360-degree LiDAR: free distance (m) and closing speed (m/s) per 30-degree sector. */
  lidarDist: number[];
  lidarClosing: number[];
  parking: ParkingContext | null;
  objects: TrackedSlot[];
}

const clamp = (x: number, lo: number, hi: number) => (x < lo ? lo : x > hi ? hi : x);
const b = (x: boolean) => (x ? 1 : 0);
const gap = (g: number | null, scale: number) => (g === null ? 1 : clamp(g / scale, 0, 1));

export function controlFeaturize(c: ControlInput): number[] {
  return [
    clamp(c.speed / 25, 0, 1.5),
    clamp(c.mapSpeedLimit / 25, 0, 1.5),
    clamp(c.rememberedLimit / 25, 0, 1.5),
    b(c.night),
    clamp(c.visibilityLoss, 0, 1),
    b(c.sensorsOk),
    b(c.perceptionValid),
    c.hazardProbs ? c.hazardProbs[1] : 0,
    c.hazardProbs ? c.hazardProbs[2] : 0,
    clamp(c.hazardConfidence, 0, 1),
    gap(c.hazardGap, 60),
    c.hazardTtc === null ? 1 : clamp(c.hazardTtc / 10, 0, 1),
    clamp(c.hazardClosing / 15, -1, 1),
    b(c.hazardTracked),
    gap(c.leadGap, 60),
    clamp(c.leadClosing / 10, -1, 1),
    b(c.leadGap !== null),
    b(!!c.light),
    c.light ? clamp(c.light.dist / 90, 0, 1) : 1,
    c.light ? clamp(c.light.red, 0, 1) : 0,
    c.light ? clamp(c.light.yellow, 0, 1) : 0,
    c.light ? clamp(c.light.green, 0, 1) : 0,
    c.light && c.light.countdown !== null ? clamp(c.light.countdown / 15, 0, 1) : 0,
    b(!!c.sign),
    c.sign ? clamp(c.sign.dist / 45, 0, 1) : 1,
    ...SIGN_VALUES.map((_, i) => (c.sign ? clamp(c.sign.scores[i], 0, 1) : 0)),
    gap(c.stopGap, 60),
    b(c.stopHold),
    gap(c.turnAhead, 60),
    ...c.preview.map((p) => clamp(p / 6, -1.5, 1.5)),
    b(!!c.lane),
    c.lane ? clamp(c.lane.offset / 2, -1, 1) : 0,
    c.lane ? clamp(c.lane.heading / 0.3, -2, 2) : 0,
    c.lane ? clamp(c.lane.confidence, 0, 1) : 0,
    clamp(c.targetLaneDelta / 2, -1, 1),
    clamp(c.steering / 0.6, -1, 1),
    clamp(c.blockedTime / 5, 0, 2),
    clamp(c.waitTime / 25, 0, 1),
    clamp(c.slowLeadTime / 10, 0, 1),
    b(c.leftLaneFree),
    b(c.rightLaneFree),
    b(c.canLeft),
    b(c.canRight),
    clamp(c.oncomingClear / 75, 0, 1),
    b(c.oncomingClose),
    b(c.inOncoming),
    b(c.ownLaneClear),
    b(c.ownBlockedBeside),
    b(c.blockerAhead),
    clamp(c.roomToPass / 60, -1, 1),
    b(c.nearJunction),
    b(c.laneChangeBlocked),
    ...c.lidarDist.map((d) => clamp(d / 40, 0, 1)),
    ...c.lidarClosing.map((v) => clamp(v / 10, -1, 1)),
    ...parkingFeatures(c.parking),
    ...objectFeatures(c.objects),
  ];
}

function parkingFeatures(p: ParkingContext | null): number[] {
  if (!p) return [0, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 1, 1, 0, 1, 0];
  return [
    1,
    b(p.goalExit),
    clamp(p.bayX / 15, -2, 2),
    clamp(p.bayY / 15, -2, 2),
    Math.sin(p.bayHeading),
    Math.cos(p.bayHeading),
    b(p.gear === 'D'),
    b(p.gear === 'R'),
    b(p.gear === 'P'),
    clamp(p.timeInGear / 5, 0, 1),
    clamp(p.speedSigned / 3, -1, 1),
    clamp(p.ultrasonicFront / 1.5, 0, 1),
    clamp(p.ultrasonicRear / 1.5, 0, 1),
    clamp(p.pathDir, -1, 1),
    clamp(p.pathStopGap / 8, 0, 1),
    clamp(p.pathHeadingError / 0.5, -2, 2),
  ];
}

function objectFeatures(objs: TrackedSlot[]): number[] {
  const out: number[] = [];
  for (let i = 0; i < SLOTS; i++) {
    const o = objs[i];
    if (!o) {
      out.push(0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
      continue;
    }
    out.push(1, clamp(o.x / 40, -1, 1), clamp(o.y / 40, -1, 1), clamp(o.vx / 15, -1.5, 1.5), clamp(o.vy / 15, -1.5, 1.5), b(o.kind === 'person'), b(o.kind === 'animal'), b(o.kind === 'twowheeler'), b(o.kind === 'vehicle'), b(o.onRoad));
  }
  return out;
}

export interface ControlWeights {
  featureNames: readonly string[];
  trunk: DenseLayer[];
  steer: DenseLayer;
  accel: DenseLayer;
  gear: DenseLayer;
  move: DenseLayer;
  traj: DenseLayer;
  objects: DenseLayer;
  light: DenseLayer;
  sign: DenseLayer;
  lane: DenseLayer;
}

export interface ControlOutput {
  /** Road-wheel angle command (rad, + = left). */
  steer: number;
  /**
   * Pedal command relative to the selected gear (m/s^2): positive = speed up in the
   * direction of the gear (forward in D, backwards in R), negative = brake.
   */
  accel: number;
  /** Gear probabilities: D / R / P. */
  gear: number[];
  /** Lane decision probabilities: left / keep / right. */
  move: number[];
  /** Own predicted trajectory at 1, 2, 3 s (car frame, m). */
  traj: { x: number; y: number }[];
  /** Predicted displacement of each tracked road user at 1, 2, 3 s (car frame, m). */
  objects: { x: number; y: number }[][];
  /** Detected traffic-light state: none / red / yellow / green. */
  light: number[];
  /** Detected speed-limit sign: none / 20 / 30 / 40 / 50 / 60 / 80. */
  sign: number[];
  /** Estimated offset from the lane centre (m, + = left). */
  laneOffset: number;
}

function dense(layer: DenseLayer, x: number[]): number[] {
  const out = new Array(layer.units);
  for (let j = 0; j < layer.units; j++) {
    let s = layer.bias[j];
    for (let i = 0; i < layer.inputs; i++) s += x[i] * layer.kernel[i * layer.units + j];
    out[j] = s;
  }
  if (layer.activation === 'relu') for (let j = 0; j < out.length; j++) out[j] = out[j] > 0 ? out[j] : 0;
  else if (layer.activation === 'softmax') {
    const m = Math.max(...out);
    let sum = 0;
    for (let j = 0; j < out.length; j++) sum += out[j] = Math.exp(out[j] - m);
    for (let j = 0; j < out.length; j++) out[j] /= sum;
  }
  return out;
}

/** Networks trained before inputs were added get the inputs they know (by name). */
function adaptInput(w: ControlWeights, x: number[]): number[] {
  const n = w.trunk[0].inputs;
  if (n === x.length) return x;
  const names = w.featureNames.length === n ? w.featureNames : n === LEGACY_FEATURE_NAMES.length ? LEGACY_FEATURE_NAMES : null;
  if (!names) return x.slice(0, n);
  return names.map((name) => x[CONTROL_FEATURE_NAMES.indexOf(name as any)] ?? 0);
}

export function controlForward(w: ControlWeights, xIn: number[]): ControlOutput {
  const x = adaptInput(w, xIn);
  let h = x;
  for (const l of w.trunk) h = dense(l, h);
  // The trajectory heads also see the raw inputs (skip connection), when trained that way.
  const hx = w.traj.inputs > h.length || w.objects.inputs > h.length ? [...h, ...x] : h;
  const t = dense(w.traj, w.traj.inputs > h.length ? hx : h);
  const o = dense(w.objects, w.objects.inputs > h.length ? hx : h);
  return {
    steer: clamp(dense(w.steer, h)[0] * STEER_SCALE, -0.6, 0.6),
    accel: clamp(dense(w.accel, h)[0] * ACCEL_SCALE, -8, 2.5),
    gear: dense(w.gear, h),
    move: dense(w.move, h),
    traj: HORIZON.map((_, i) => ({ x: t[i * 2] * TRAJ_FWD_SCALE, y: t[i * 2 + 1] * TRAJ_LAT_SCALE })),
    objects: Array.from({ length: SLOTS }, (_, k) => HORIZON.map((_, i) => ({ x: o[k * 6 + i * 2] * OBJ_SCALE, y: o[k * 6 + i * 2 + 1] * OBJ_SCALE }))),
    light: dense(w.light, h),
    sign: dense(w.sign, h),
    laneOffset: dense(w.lane, h)[0] * 2,
  };
}
