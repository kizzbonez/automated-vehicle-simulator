// Runs the vehicle's current model IN THE BROWSER with TensorFlow.js on the
// latest feature vector streamed from that vehicle, and shows the output next
// to the decision the vehicle actually took.

import { useEffect, useRef, useState } from 'react';
import { ACTION_LABELS, FEATURE_NAMES } from '../../../shared/features';
import { api } from '../lib/api';
import { SERIES } from '../lib/format';
import { Badge } from './ui';

type Tf = typeof import('@tensorflow/tfjs');

export default function ModelOutput({ version, features, serverAction, threshold }: { version: string; features: number[] | null | undefined; serverAction: string | null | undefined; threshold: number }) {
  const tfRef = useRef<Tf | null>(null);
  const modelRef = useRef<any>(null);
  const [loaded, setLoaded] = useState<string | null>(null);
  const [backend, setBackend] = useState('');
  const [probs, setProbs] = useState<number[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showFeatures, setShowFeatures] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const tf = tfRef.current ?? (await import('@tensorflow/tfjs'));
        tfRef.current = tf;
        await tf.ready();
        setBackend(tf.getBackend());
        const w = await api(`/models/${version}/weights`);
        if (cancelled) return;
        const model = tf.sequential();
        w.layers.forEach((l: any, i: number) => {
          model.add(tf.layers.dense({ units: l.units, activation: l.activation, inputShape: i === 0 ? [l.inputs] : undefined }));
        });
        model.layers.forEach((layer, i) => {
          const l = w.layers[i];
          layer.setWeights([tf.tensor2d(l.kernel, [l.inputs, l.units]), tf.tensor1d(l.bias)]);
        });
        modelRef.current?.dispose?.();
        modelRef.current = model;
        setLoaded(version);
        setError(null);
      } catch (e: any) {
        setError(e.message);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [version]);

  useEffect(() => {
    const tf = tfRef.current;
    const model = modelRef.current;
    if (!tf || !model || !features || features.length !== FEATURE_NAMES.length) return;
    const out = tf.tidy(() => (model.predict(tf.tensor2d([features])) as any).dataSync() as Float32Array);
    setProbs(Array.from(out));
  }, [features, loaded]);

  const best = probs ? probs.indexOf(Math.max(...probs)) : -1;
  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center gap-2 text-xs text-slate-500">
        <Badge tone="brand">TensorFlow.js in your browser</Badge>
        <span>
          model <b className="text-slate-700">{loaded ?? '...'}</b> · backend <b className="text-slate-700">{backend || '...'}</b>
        </span>
      </div>
      {error && <div className="text-sm text-red-700">{error}</div>}
      {probs ? (
        <div className="space-y-2.5">
          {ACTION_LABELS.map((a, i) => (
            <div key={a}>
              <div className="mb-1 flex justify-between text-xs">
                <span className="font-semibold text-slate-700">
                  {a}
                  {i === best && <span className="ml-1.5 text-brand-700">← recommended</span>}
                </span>
                <span className="font-semibold text-slate-800 tabular">{(probs[i] * 100).toFixed(1)}%</span>
              </div>
              <div className="h-2.5 overflow-hidden rounded-full bg-slate-100">
                <div className="h-full rounded-full transition-all" style={{ width: `${probs[i] * 100}%`, backgroundColor: SERIES[i] }} />
              </div>
            </div>
          ))}
          <div className="mt-3 rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600">
            Confidence <b className="text-slate-800">{Math.max(...probs).toFixed(2)}</b> {Math.max(...probs) >= threshold ? '≥' : '<'} threshold {threshold.toFixed(2)} · vehicle's own model said <b className="text-slate-800">{serverAction ?? 'n/a'}</b>
            {serverAction && ACTION_LABELS[best] === serverAction ? ' (same result)' : ''}
          </div>
          <button className="text-xs font-semibold text-brand-700 hover:underline" onClick={() => setShowFeatures(!showFeatures)}>
            {showFeatures ? 'Hide' : 'Show'} the {FEATURE_NAMES.length} input features
          </button>
          {showFeatures && features && (
            <div className="grid grid-cols-2 gap-x-4 gap-y-0.5 font-mono text-[11px] text-slate-600">
              {FEATURE_NAMES.map((n, i) => (
                <div key={n} className="flex justify-between">
                  <span>{n}</span>
                  <span className="text-slate-900">{features[i].toFixed(2)}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : (
        <div className="text-sm text-slate-500">Waiting for a feature vector from this vehicle (frames that failed the quality gate carry no features)...</div>
      )}
    </div>
  );
}
