import { useEffect, useState } from 'react';
import { CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, XAxis, YAxis } from 'recharts';
import { CRITICAL_CLASSES, OBJECT_CLASSES } from '../../../shared/constants';
import type { TrainingRun } from '../../../shared/types';
import { axisProps, ChartTooltip, legendProps } from '../components/charts';
import { Badge, Card, cx, Empty, Field, Mono, PermButton, ProgressBar, SectionNote, Slider, Table, Td, Th, Toggle, useCan } from '../components/ui';
import { api } from '../lib/api';
import { CHART, SERIES, classLabel, dateTime } from '../lib/format';
import { pushToast, useLive, type TrainingProgress } from '../lib/store';

export function TrainingCharts({ t }: { t: TrainingProgress | { history: TrainingProgress['history'] } }) {
  const h = t.history;
  return (
    <div className="grid gap-5 md:grid-cols-2">
      <div>
        <div className="mb-1 text-xs font-semibold text-slate-600">Loss per epoch</div>
        <ResponsiveContainer width="100%" height={210}>
          <LineChart data={h} margin={{ top: 8, right: 12, left: -12, bottom: 0 }}>
            <CartesianGrid stroke={CHART.grid} vertical={false} />
            <XAxis dataKey="epoch" {...axisProps} />
            <YAxis {...axisProps} width={44} domain={['auto', 'auto']} />
            <ChartTooltip formatter={(v: any, n: string) => [Number(v).toFixed(4), n]} labelFormatter={(e) => `Epoch ${e}`} />
            <Legend {...legendProps()} />
            <Line dataKey="loss" name="Training loss" stroke={SERIES[0]} strokeWidth={2} dot={{ r: 3 }} isAnimationActive={false} />
            <Line dataKey="val_loss" name="Validation loss" stroke={SERIES[1]} strokeWidth={2} dot={{ r: 3 }} isAnimationActive={false} />
          </LineChart>
        </ResponsiveContainer>
      </div>
      <div>
        <div className="mb-1 text-xs font-semibold text-slate-600">Accuracy per epoch</div>
        <ResponsiveContainer width="100%" height={210}>
          <LineChart data={h} margin={{ top: 8, right: 12, left: -12, bottom: 0 }}>
            <CartesianGrid stroke={CHART.grid} vertical={false} />
            <XAxis dataKey="epoch" {...axisProps} />
            <YAxis {...axisProps} width={44} domain={[(m: number) => Math.max(0, Math.floor(m * 20) / 20), 1]} />
            <ChartTooltip formatter={(v: any, n: string) => [`${(Number(v) * 100).toFixed(1)}%`, n]} labelFormatter={(e) => `Epoch ${e}`} />
            <Legend {...legendProps()} />
            <Line dataKey="acc" name="Training accuracy" stroke={SERIES[0]} strokeWidth={2} dot={{ r: 3 }} isAnimationActive={false} />
            <Line dataKey="val_acc" name="Validation accuracy" stroke={SERIES[1]} strokeWidth={2} dot={{ r: 3 }} isAnimationActive={false} />
          </LineChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}

export function LiveTrainingCard() {
  const t = useLive((s) => s.training);
  // After a page reload the live stream has no run yet: show the latest stored run.
  useEffect(() => {
    if (useLive.getState().training) return;
    api('/train/runs')
      .then(async (runs: TrainingRun[]) => {
        const r = runs[0];
        if (!r || useLive.getState().training) return;
        const m = r.candidate_version ? await api(`/models/${r.candidate_version}`).catch(() => null) : null;
        useLive.setState({
          training: {
            runId: r.id,
            version: r.candidate_version ?? '?',
            trigger: r.trigger,
            reason: r.trigger_reason,
            epochs: Number((r.params as any)?.epochs ?? r.history.length),
            startedBy: r.started_by,
            status: r.status === 'failed' ? 'failed' : r.status === 'running' ? 'running' : m?.gate ? 'evaluated' : 'evaluating',
            history: r.history,
            dataset: r.dataset,
            gate: m?.gate ?? null,
            error: r.error ?? undefined,
          },
        });
      })
      .catch(() => {});
  }, []);
  if (!t) return <Empty>No training run in this session yet. Start one above, or let the self-training loop trigger one.</Empty>;
  const pct = t.history.length / Math.max(1, t.epochs);
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <Badge tone="brand">Run #{t.runId}</Badge>
        <span className="font-semibold">Candidate {t.version}</span>
        <Badge tone={t.status === 'failed' ? 'red' : t.status === 'evaluated' ? (t.gate?.pass ? 'green' : 'red') : 'amber'}>{t.status === 'evaluated' ? (t.gate?.pass ? 'Gate PASS' : 'Gate FAIL') : t.status}</Badge>
        <span className="text-xs text-slate-500">
          trigger: {t.trigger} · {t.reason} · by {t.startedBy}
        </span>
      </div>
      {t.status === 'driver' && (
        <div className="rounded-lg bg-cyan-50 px-3 py-2 text-sm text-cyan-900 ring-1 ring-cyan-200">
          ● Training the <b>AI driver network</b> (steering, pedals, gear, parking, trajectory prediction){t.driverFocus === 'parking' ? ' - parking practice' : ''}: practice drives in the simulator, instructor labels (DAgger), live fleet logs...
        </div>
      )}
      {t.driver && (
        <div className="rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-700 ring-1 ring-slate-200">
          <b>AI driver update ({t.driver.focus}):</b> {t.driver.samples.total.toLocaleString()} samples (live fleet {t.driver.samples.liveLogs.toLocaleString()}, practice road {t.driver.samples.practiceRoad.toLocaleString()}, practice parking {t.driver.samples.practiceParking.toLocaleString()}, instructor demos {(t.driver.samples.instructorRoad + t.driver.samples.instructorParking).toLocaleString()}) · steering error {t.driver.before.steerMae.toFixed(3)} → <b>{t.driver.after.steerMae.toFixed(3)} rad</b> · pedal error {t.driver.before.accelMae.toFixed(2)} → <b>{t.driver.after.accelMae.toFixed(2)} m/s²</b> · lane decisions {Math.round(t.driver.before.moveAcc * 100)}% → <b>{Math.round(t.driver.after.moveAcc * 100)}%</b>
        </div>
      )}
      <div>
        <div className="mb-1 flex justify-between text-xs text-slate-600">
          <span>
            Epoch {t.history.length} / {t.epochs}
          </span>
          <span>{t.status === 'evaluating' ? 'Evaluating on the held-out test set and scenario suite...' : t.status === 'running' ? 'Training with TensorFlow.js on the server...' : ''}</span>
        </div>
        <ProgressBar value={t.status === 'running' ? pct : 1} tone={t.status === 'failed' ? 'crit' : 'brand'} />
      </div>
      {t.dataset && (
        <div className="flex flex-wrap gap-2 text-xs">
          <Badge>total {t.dataset.total.toLocaleString()} samples</Badge>
          <Badge tone="violet">synthetic {t.dataset.synthetic}</Badge>
          <Badge tone="violet">expert sim {t.dataset['expert-sim']}</Badge>
          <Badge tone="violet">CSV {t.dataset.csv}</Badge>
          <Badge tone="blue">driving logs {t.dataset.logs}</Badge>
          <Badge tone="orange">hard cases {t.dataset.hardCases}</Badge>
          <Badge tone="orange">oversampled copies {t.dataset.oversampledCopies}</Badge>
          <Badge tone="green">held-out excluded {t.dataset.heldOutExcluded}</Badge>
          {t.dataset.classExcluded > 0 && <Badge tone="red">class-excluded {t.dataset.classExcluded}</Badge>}
          {t.dataset.mislabelled > 0 && <Badge tone="red">mislabelled {t.dataset.mislabelled}</Badge>}
        </div>
      )}
      <TrainingCharts t={t} />
      {t.gate && (
        <div className={cx('rounded-xl px-4 py-3 text-sm', t.gate.pass ? 'bg-emerald-50 text-emerald-900' : 'bg-red-50 text-red-900')}>
          <b>Evaluation gate {t.gate.pass ? 'PASS' : 'FAIL'}</b>
          <ul className="mt-1 list-disc pl-5">
            {t.gate.reasons.map((r: string, i: number) => (
              <li key={i}>{r}</li>
            ))}
          </ul>
        </div>
      )}
      {t.error && <div className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800">{t.error}</div>}
    </div>
  );
}

export default function Retraining() {
  const canTrain = useCan('train');
  const stage = useLive((s) => s.selftrain?.stage);
  const training = useLive((s) => s.training);
  const [ds, setDs] = useState<any>(null);
  const [runs, setRuns] = useState<TrainingRun[]>([]);
  const [p, setP] = useState({ epochs: 8, valSplit: 0.2, includeSynthetic: true, includeCsv: true, includeLogs: true, oversample: true, oversampleFactor: 4, excludeClasses: [] as string[], mislabelClasses: [] as string[], fineTune: true, runShadowCanary: false });
  const [busy, setBusy] = useState(false);
  const load = () => {
    api('/train/dataset').then(setDs).catch(() => {});
    api('/train/runs').then(setRuns).catch(() => {});
  };
  useEffect(() => {
    load();
    const t = setInterval(load, 8000);
    return () => clearInterval(t);
  }, [training?.status]);

  const start = async () => {
    setBusy(true);
    try {
      await api('/train', { body: p });
      pushToast({ severity: 'info', title: 'Training started', message: 'Progress streams below' });
    } catch (e: any) {
      pushToast({ severity: 'warning', title: 'Cannot start training', message: e.message });
    } finally {
      setBusy(false);
    }
  };
  const busyStage = stage && ['training', 'evaluating', 'shadow', 'canary', 'deploying'].includes(stage);
  const toggleClass = (c: string) => setP({ ...p, excludeClasses: p.excludeClasses.includes(c) ? p.excludeClasses.filter((x) => x !== c) : [...p.excludeClasses, c] });

  return (
    <div className="space-y-5">
      <div className="grid gap-5 xl:grid-cols-[1.1fr_1fr]">
        <Card title="Start a training run" subtitle="Clean, approved data only. Quarantined / rejected records never enter the driving logs." actions={<PermButton perm="train" disabled={busy || !!busyStage} onClick={start}>▶ Start training</PermButton>}>
          {!canTrain && (
            <div className="mb-3">
              <SectionNote>Only the <b>ML Engineer / Safety Reviewer</b> role can start training.</SectionNote>
            </div>
          )}
          {busyStage && <div className="mb-3 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">The pipeline is busy (stage: {stage}). Wait for it to finish.</div>}
          <div className="grid gap-5 md:grid-cols-2">
            <div className="space-y-3">
              <div className="text-xs font-bold tracking-wide text-slate-500 uppercase">Training data</div>
              <Toggle checked={p.includeSynthetic} onChange={(v) => setP({ ...p, includeSynthetic: v })} label="Base data: synthetic + expert-driver simulation" description="Keeps what v1 learned (prevents forgetting)" />
              <Toggle checked={p.includeCsv} onChange={(v) => setP({ ...p, includeCsv: v })} label="Clean CSV rows" description={`${ds?.csvClean ?? '-'} rows passed or were corrected`} />
              <Toggle checked={p.includeLogs} onChange={(v) => setP({ ...p, includeLogs: v })} label="Approved driving logs" description={`${ds?.drivingLogs?.toLocaleString() ?? '-'} frames, ${ds?.hardCases?.toLocaleString() ?? '-'} hard cases`} />
              <Toggle checked={p.oversample} onChange={(v) => setP({ ...p, oversample: v })} label="Balance: oversample rare critical cases" description="Children, pets, elderly, occluded, night / rain" />
              {p.oversample && (
                <Field label="Oversample factor for hard rare cases">
                  <Slider value={p.oversampleFactor} min={1} max={8} onChange={(v) => setP({ ...p, oversampleFactor: v })} format={(v) => `${v}x`} />
                </Field>
              )}
            </div>
            <div className="space-y-3">
              <div className="text-xs font-bold tracking-wide text-slate-500 uppercase">Training settings</div>
              <Field label="Validation split">
                <Slider value={p.valSplit} min={0.05} max={0.4} step={0.05} onChange={(v) => setP({ ...p, valSplit: v })} format={(v) => `${Math.round(v * 100)}%`} />
              </Field>
              <Field label="Epochs">
                <Slider value={p.epochs} min={3} max={40} onChange={(v) => setP({ ...p, epochs: v })} />
              </Field>
              <Toggle checked={p.fineTune} onChange={(v) => setP({ ...p, fineTune: v, epochs: v ? 8 : 15 })} label="Fine-tune from the production model" description="Continual learning (gentle: low learning rate); otherwise train from scratch" />
              <Toggle checked={p.runShadowCanary} onChange={(v) => setP({ ...p, runShadowCanary: v })} label="Run shadow mode + simulation canary before approval" description="Adds ~80 s; the autonomous loop always does this" />
            </div>
          </div>
          <div className="mt-5">
            <div className="text-xs font-bold tracking-wide text-slate-500 uppercase">Demo: build a deliberately worse candidate</div>
            <p className="mb-2 text-xs text-slate-500">Click classes to exclude them from training. The strongest demo is a <b>label-quality failure</b>: children and pets wrongly labelled "proceed" - the evaluation gate must reject that candidate.</p>
            <div className="flex flex-wrap gap-1.5">
              {OBJECT_CLASSES.map((c) => (
                <button key={c} onClick={() => toggleClass(c)} className={cx('rounded-full px-2.5 py-1 text-xs font-semibold ring-1 ring-inset', p.excludeClasses.includes(c) ? 'bg-red-600 text-white ring-red-600' : CRITICAL_CLASSES.includes(c) ? 'bg-amber-50 text-amber-900 ring-amber-200' : 'bg-white text-slate-700 ring-slate-200')}>
                  {classLabel(c)}
                </button>
              ))}
              <button onClick={() => setP({ ...p, excludeClasses: [], mislabelClasses: ['pedestrian_child', 'dog', 'cat'], fineTune: false, epochs: 15, oversample: false, runShadowCanary: false })} className="rounded-full bg-slate-900 px-2.5 py-1 text-xs font-semibold text-white">
                Preset: bad labels - children & pets marked "proceed"
              </button>
              {(p.mislabelClasses.length > 0 || p.excludeClasses.length > 0) && (
                <button onClick={() => setP({ ...p, excludeClasses: [], mislabelClasses: [], fineTune: true, epochs: 8, oversample: true })} className="rounded-full bg-white px-2.5 py-1 text-xs font-semibold text-slate-700 ring-1 ring-slate-300">
                  Reset to good data
                </button>
              )}
            </div>
            {p.mislabelClasses.length > 0 && (
              <div className="mt-2 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-800">
                Mislabelled classes: <b>{p.mislabelClasses.map(classLabel).join(', ')}</b> - their hazard frames will be labelled "proceed".
              </div>
            )}
          </div>
        </Card>
        <Card title="Datasets" subtitle="What the next run can use">
          {ds ? (
            <div className="space-y-4 text-sm">
              <div className="grid grid-cols-2 gap-3">
                <div className="rounded-xl bg-slate-50 p-3">
                  <div className="text-xs text-slate-500">Driving logs (clean, approved)</div>
                  <div className="text-xl font-semibold">{ds.drivingLogs.toLocaleString()}</div>
                </div>
                <div className="rounded-xl bg-orange-50 p-3">
                  <div className="text-xs text-orange-700">Auto-labelled hard cases</div>
                  <div className="text-xl font-semibold">{ds.hardCases.toLocaleString()}</div>
                </div>
              </div>
              <div>
                <div className="mb-1 text-xs font-semibold text-slate-600">Hard cases by label source</div>
                <div className="flex flex-wrap gap-1.5">
                  {ds.hardByType.map((r: any) => (
                    <Badge key={r.t} tone="orange">
                      {r.t}: {r.n}
                    </Badge>
                  ))}
                </div>
              </div>
              <div>
                <div className="mb-1 text-xs font-semibold text-slate-600">Hard cases by object class</div>
                <div className="flex flex-wrap gap-1.5">
                  {ds.hardByClass.map((r: any) => (
                    <Badge key={r.c} tone={CRITICAL_CLASSES.includes(r.c) ? 'amber' : 'slate'}>
                      {classLabel(r.c)}: {r.n}
                    </Badge>
                  ))}
                </div>
              </div>
              <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-3">
                <div className="font-semibold text-emerald-900">Fixed held-out test set (never used for training)</div>
                <div className="mt-1 text-xs text-emerald-900">
                  {ds.holdout.size.toLocaleString()} labelled frames · seed {ds.holdout.seed} · balanced over all classes, night/rain/fog and occlusions · plus 26 held-out closed-loop scenarios (seeds 900001-900002, ids <Mono>holdout:*</Mono>, refused as live scenario seeds).
                </div>
                <div className="mt-1 text-xs text-emerald-800">
                  Fingerprint <Mono>{ds.holdout.fingerprint.slice(0, 24)}...</Mono>
                </div>
              </div>
            </div>
          ) : (
            <div className="text-sm text-slate-500">Loading...</div>
          )}
        </Card>
      </div>
      <Card title="Live training progress" subtitle="Loss and accuracy per epoch, streamed over WebSocket">
        <LiveTrainingCard />
      </Card>
      <Card title="Training runs">
        <Table maxHeight={420}>
          <thead>
            <tr>
              <Th>Run</Th>
              <Th>Started</Th>
              <Th>Trigger</Th>
              <Th>By</Th>
              <Th>Status</Th>
              <Th>Candidate</Th>
              <Th className="text-right">Samples</Th>
              <Th className="text-right">Final val. acc.</Th>
            </tr>
          </thead>
          <tbody>
            {runs.map((r) => (
              <tr key={r.id}>
                <Td>#{r.id}</Td>
                <Td className="text-xs whitespace-nowrap">{dateTime(r.started_at)}</Td>
                <Td className="text-xs">
                  <b>{r.trigger}</b>
                  <div className="text-slate-500">{r.trigger_reason}</div>
                </Td>
                <Td className="text-xs">{r.started_by}</Td>
                <Td>
                  <Badge tone={r.status === 'completed' ? 'green' : r.status === 'failed' ? 'red' : 'amber'}>{r.status}</Badge>
                </Td>
                <Td className="font-semibold">{r.candidate_version ?? '-'}</Td>
                <Td className="text-right tabular">{(r.dataset as any)?.total?.toLocaleString() ?? '-'}</Td>
                <Td className="text-right tabular">{r.history.length ? `${(r.history[r.history.length - 1].val_acc * 100).toFixed(1)}%` : '-'}</Td>
              </tr>
            ))}
          </tbody>
        </Table>
      </Card>
    </div>
  );
}
