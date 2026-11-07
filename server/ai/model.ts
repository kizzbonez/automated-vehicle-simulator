// The perception-and-planning network: a small dense network trained with
// TensorFlow.js.   19 features -> Dense(32, relu) -> Dense(16, relu) -> Dense(3, softmax)
// Output: probabilities for proceed / slow / brake; confidence = max probability.

import crypto from 'node:crypto';
import { FEATURE_NAMES, NUM_FEATURES, type DenseLayer, type ModelWeights } from '../../shared/features';
import { Rng } from '../../shared/rng';
import { getTf } from './tf';

export interface Sample {
  x: number[];
  y: number;
}

export interface EpochLog {
  epoch: number;
  loss: number;
  acc: number;
  val_loss: number;
  val_acc: number;
}

export interface TrainOptions {
  epochs: number;
  valSplit: number;
  batchSize?: number;
  learningRate?: number;
  seed?: number;
  /** Start from these weights (fine-tune the production model) instead of random init. */
  initWeights?: ModelWeights | null;
  onEpoch?: (log: EpochLog) => void;
}

export interface TrainResult {
  weights: ModelWeights;
  history: EpochLog[];
  trainSize: number;
  valSize: number;
  backend: string;
}

export async function trainModel(samples: Sample[], opts: TrainOptions): Promise<TrainResult> {
  const { tf, backend } = await getTf();
  const rng = new Rng(opts.seed ?? 42);
  const shuffled = samples.slice();
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(rng.next() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  const nVal = Math.max(1, Math.round(shuffled.length * opts.valSplit));
  const val = shuffled.slice(0, nVal);
  const train = shuffled.slice(nVal);

  const toTensors = (rows: Sample[]) => ({
    xs: tf.tensor2d(rows.map((r) => r.x), [rows.length, NUM_FEATURES]),
    ys: tf.oneHot(tf.tensor1d(rows.map((r) => r.y), 'int32'), 3).toFloat(),
  });
  const t = toTensors(train);
  const v = toTensors(val);
  const seed = opts.seed ?? 42;

  const model = tf.sequential();
  model.add(tf.layers.dense({ units: 32, activation: 'relu', inputShape: [NUM_FEATURES], kernelInitializer: tf.initializers.glorotUniform({ seed }) }));
  model.add(tf.layers.dense({ units: 16, activation: 'relu', kernelInitializer: tf.initializers.glorotUniform({ seed: seed + 1 }) }));
  model.add(tf.layers.dense({ units: 3, activation: 'softmax', kernelInitializer: tf.initializers.glorotUniform({ seed: seed + 2 }) }));
  if (opts.initWeights && opts.initWeights.layers.length === model.layers.length) {
    model.layers.forEach((layer, i) => {
      const l = opts.initWeights!.layers[i];
      layer.setWeights([tf.tensor2d(l.kernel, [l.inputs, l.units]), tf.tensor1d(l.bias)]);
    });
  }
  model.compile({ optimizer: tf.train.adam(opts.learningRate ?? (opts.initWeights ? 0.0008 : 0.004)), loss: 'categoricalCrossentropy', metrics: ['accuracy'] });

  const history: EpochLog[] = [];
  await model.fit(t.xs, t.ys, {
    epochs: opts.epochs,
    batchSize: opts.batchSize ?? 64,
    validationData: [v.xs, v.ys],
    shuffle: true,
    callbacks: {
      onEpochEnd: async (epoch, logs) => {
        const log: EpochLog = {
          epoch: epoch + 1,
          loss: Number(logs?.loss ?? 0),
          acc: Number(logs?.acc ?? logs?.accuracy ?? 0),
          val_loss: Number(logs?.val_loss ?? 0),
          val_acc: Number(logs?.val_acc ?? logs?.val_accuracy ?? 0),
        };
        history.push(log);
        opts.onEpoch?.(log);
        // Let the simulator loop run between epochs.
        await new Promise((r) => setImmediate(r));
      },
    },
  });

  const layers: DenseLayer[] = model.layers.map((layer, i) => {
    const [k, b] = layer.getWeights();
    const shape = k.shape as [number, number];
    return {
      kernel: Array.from(k.dataSync()),
      bias: Array.from(b.dataSync()),
      inputs: shape[0],
      units: shape[1],
      activation: i === model.layers.length - 1 ? 'softmax' : 'relu',
    };
  });
  tf.dispose([t.xs, t.ys, v.xs, v.ys]);
  model.dispose();
  return { weights: { featureNames: FEATURE_NAMES, layers }, history, trainSize: train.length, valSize: val.length, backend };
}

/** Canonical serialization used for hashing, signing and OTA packages. */
export function serializeWeights(w: ModelWeights): string {
  return JSON.stringify({
    featureNames: w.featureNames,
    layers: w.layers.map((l) => ({ ...l, kernel: l.kernel.map((v) => Math.round(v * 1e7) / 1e7), bias: l.bias.map((v) => Math.round(v * 1e7) / 1e7) })),
  });
}

export function sha256(s: string): string {
  return crypto.createHash('sha256').update(s).digest('hex');
}

/** Feature histograms of the training data, used later for drift detection. */
export function featureStats(samples: Sample[]) {
  const speedBins = new Array(10).fill(0);
  const distBins = new Array(10).fill(0);
  let camDegraded = 0;
  for (const s of samples) {
    speedBins[Math.min(9, Math.floor(s.x[0] * 10))]++;
    distBins[Math.min(9, Math.floor(s.x[1] * 10))]++;
    if (s.x[6] === 0) camDegraded++;
  }
  const n = Math.max(1, samples.length);
  return { speed: speedBins.map((c) => c / n), dist: distBins.map((c) => c / n), camDegraded: camDegraded / n, n: samples.length };
}
