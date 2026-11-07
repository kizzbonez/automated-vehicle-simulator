// The AI model's input feature vector, shared by the server (training and
// in-vehicle inference) and the browser (TensorFlow.js output viewer).
//
// The first ten features are the ones named in the course brief (speed, radar
// distance, time-to-collision, lane, camera status, LiDAR status, GPS drift,
// latency). The remaining features describe the perception evidence for the
// nearest candidate object, which is what makes small, occluded and night-time
// objects hard: they produce weak, sparse evidence that a poorly trained model
// confuses with sensor clutter.
//
// Confirmed outcomes (brake_event, collisions, the true object class) are
// NEVER inputs. They are used only as training labels and for evaluation.

import type { Lane } from './constants';

export interface FeatureInput {
  speedKmh: number;
  /** Fused distance to the nearest candidate in the driving corridor (null = nothing detected). */
  distM: number | null;
  /** Time-to-collision for that candidate (null = not closing). */
  ttcS: number | null;
  lane: Lane;
  cameraOk: boolean;
  lidarOk: boolean;
  gpsDriftM: number;
  latencyMs: number;
  /** Camera detector confidence for the candidate (0..1). */
  camConf: number;
  /** Number of LiDAR points on the candidate. */
  lidarPts: number;
  /** Radar return strength (0..1). */
  radarStrength: number;
  /** Consecutive frames the candidate has been tracked. Real objects persist, clutter flickers. */
  persistFrames: number;
  /** Estimated object size (m). */
  sizeM: number;
  night: boolean;
  /** 0 clear .. 1 dense fog / heavy rain. */
  visibilityLoss: number;
  /** A large parked vehicle next to the path could hide a pedestrian. */
  occluderNear: boolean;
  /** School or market street: many vulnerable road users. */
  vruZone: boolean;
}

export const FEATURE_NAMES = [
  'speed',
  'radar_distance',
  'time_to_collision',
  'lane_left',
  'lane_center',
  'lane_right',
  'camera_ok',
  'lidar_ok',
  'gps_drift',
  'sensor_latency',
  'cam_confidence',
  'lidar_points',
  'radar_strength',
  'track_persistence',
  'object_size',
  'night',
  'visibility_loss',
  'occluder_near',
  'vru_zone',
] as const;

export const NUM_FEATURES = FEATURE_NAMES.length;
export const ACTION_LABELS = ['proceed', 'slow', 'brake'] as const;

const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);

export function featurize(f: FeatureInput): number[] {
  const dist = f.distM == null ? 120 : Math.min(120, Math.max(0, f.distM));
  const ttc = f.ttcS == null ? 10 : Math.min(10, Math.max(0, f.ttcS));
  return [
    clamp01(f.speedKmh / 100),
    dist / 120,
    ttc / 10,
    f.lane === 'Left' ? 1 : 0,
    f.lane === 'Center' ? 1 : 0,
    f.lane === 'Right' ? 1 : 0,
    f.cameraOk ? 1 : 0,
    f.lidarOk ? 1 : 0,
    clamp01(f.gpsDriftM / 10),
    clamp01(f.latencyMs / 500),
    clamp01(f.camConf),
    clamp01(Math.log1p(Math.max(0, f.lidarPts)) / Math.log1p(200)),
    clamp01(f.radarStrength),
    clamp01(f.persistFrames / 10),
    clamp01(f.sizeM / 5),
    f.night ? 1 : 0,
    clamp01(f.visibilityLoss),
    f.occluderNear ? 1 : 0,
    f.vruZone ? 1 : 0,
  ];
}

// ---------------------------------------------------------------------------
// Serialized dense network and a dependency-free forward pass. Training uses
// TensorFlow.js; inference inside the simulator loop uses this plain JS version
// (much faster for single samples). The browser rebuilds the same network in
// TensorFlow.js from these weights to show the model output live.
// ---------------------------------------------------------------------------

export interface DenseLayer {
  /** Kernel, row-major [inputs][units], exactly as TensorFlow.js stores it. */
  kernel: number[];
  bias: number[];
  inputs: number;
  units: number;
  activation: 'relu' | 'softmax' | 'linear';
}

export interface ModelWeights {
  featureNames: readonly string[];
  layers: DenseLayer[];
}

export function mlpForward(weights: ModelWeights, x: number[]): number[] {
  let h = x;
  for (const layer of weights.layers) {
    const out = new Array(layer.units).fill(0);
    for (let j = 0; j < layer.units; j++) {
      let s = layer.bias[j];
      for (let i = 0; i < layer.inputs; i++) s += h[i] * layer.kernel[i * layer.units + j];
      out[j] = s;
    }
    if (layer.activation === 'relu') {
      for (let j = 0; j < out.length; j++) if (out[j] < 0) out[j] = 0;
    } else if (layer.activation === 'softmax') {
      const m = Math.max(...out);
      let sum = 0;
      for (let j = 0; j < out.length; j++) {
        out[j] = Math.exp(out[j] - m);
        sum += out[j];
      }
      for (let j = 0; j < out.length; j++) out[j] /= sum;
    }
    h = out;
  }
  return h;
}

export function argmax(v: number[]): number {
  let best = 0;
  for (let i = 1; i < v.length; i++) if (v[i] > v[best]) best = i;
  return best;
}
