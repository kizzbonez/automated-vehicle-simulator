import { useMemo, useState } from 'react';
import { Area, AreaChart, Bar, BarChart, CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, XAxis, YAxis } from 'recharts';
import { REPORTED_CLASSES } from '../../../shared/constants';
import { axisProps, ChartTooltip, legendProps, SimpleBars } from '../components/charts';
import { Badge, Card, Kpi, ProgressBar, SectionNote, Table, Td, Th, Toggle } from '../components/ui';
import { CHART, DECISION_COLOR, SERIES, classLabel, clock } from '../lib/format';
import { useLive } from '../lib/store';

const tf = (t: number) => clock(t).slice(0, 5);

export default function ModelPerformance() {
  const m = useLive((s) => s.metrics);
  const models = useLive((s) => s.models);
  const settings = useLive((s) => s.settings);
  const prod = models.find((x) => x.status === 'deployed');
  const series = m?.series ?? [];
  const last30 = (k: string) => series.reduce((s: number, b: any) => s + (b[k] ?? 0), 0);
  const drift = m?.drift;

  const decisionMix = series.filter((b: any) => b.t + 10_000 <= Date.now() && b.PROCEED + b.DEGRADED + b.EMERGENCY >= 5).map((b: any) => {
    const total = b.PROCEED + b.DEGRADED + b.EMERGENCY || 1;
    return { t: b.t, PROCEED: (b.PROCEED / total) * 100, DEGRADED: (b.DEGRADED / total) * 100, EMERGENCY: (b.EMERGENCY / total) * 100 };
  });
  const versions = (m?.perClassByVersion ?? []) as { version: string; status: string; recall: Record<string, number>; suite: any }[];
  const critical = ['pedestrian_child', 'dog', 'cat', 'pedestrian_elderly'];
  const [allVersions, setAllVersions] = useState(false);
  const PROMOTED = ['deployed', 'superseded', 'rolled_back', 'approved', 'candidate'];
  const recallByVersion = versions.filter((v) => allVersions || PROMOTED.includes(v.status)).map((v) => ({ version: v.version, ...Object.fromEntries(critical.map((c) => [c, v.recall[c] ?? null])) }));
  const live = useMemo(
    () =>
      Object.entries(m?.liveRecall ?? {})
        .map(([cls, r]: any) => ({ cls: classLabel(cls), recall: Math.round(r.recall * 1000) / 10, n: r.n }))
        .sort((a, b) => b.n - a.n),
    [m],
  );

  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Kpi label="Production model" value={prod?.version ?? '-'} tone="brand" icon="◈" sub={prod?.approved_by ? `Approved by ${prod.approved_by}` : ''} />
        <Kpi label="Avg confidence (60 s)" value={m?.avgConfidence != null ? m.avgConfidence.toFixed(2) : '-'} tone="brand" icon="◔" />
        <Kpi label="Path B interventions (30 min)" value={last30('pathB')} tone={last30('pathB') ? 'warn' : 'ok'} icon="B" sub="AI should have braked" />
        <Kpi label="Operator takeovers (30 min)" value={last30('takeovers')} tone="default" icon="✋" />
        <Kpi label="Near misses (30 min)" value={last30('nearMisses')} tone={last30('nearMisses') ? 'warn' : 'ok'} icon="⚠" sub={`Collisions: ${last30('collisions')}`} />
        <Kpi label="Drift score" value={drift ? drift.score.toFixed(2) : '-'} tone={drift && drift.score > drift.threshold ? 'crit' : 'ok'} icon="∿" sub={`Alert above ${settings?.driftThreshold ?? 0.25}`} />
      </div>

      <div className="grid gap-5 xl:grid-cols-2">
        <Card title="AI confidence distribution" subtitle="Last ~3,000 live events">
          <SimpleBars data={m?.confidence ?? []} xKey="bin" height={230} bars={[{ key: 'count', label: 'Events', color: SERIES[0] }]} />
        </Card>
        <Card title="Decision mix over time" subtitle="Share of events per 10-second bucket">
          <ResponsiveContainer width="100%" height={230}>
            <AreaChart data={decisionMix} margin={{ top: 8, right: 12, left: -12, bottom: 0 }}>
              <CartesianGrid stroke={CHART.grid} vertical={false} />
              <XAxis dataKey="t" type="number" domain={['dataMin', 'dataMax']} tickFormatter={tf} {...axisProps} minTickGap={40} />
              <YAxis domain={[0, 100]} unit="%" {...axisProps} width={52} />
              <ChartTooltip labelFormatter={(t) => clock(t)} formatter={(v: any, n: string) => [`${Number(v).toFixed(0)}%`, n]} />
              <Legend {...legendProps()} />
              {(['PROCEED', 'DEGRADED', 'EMERGENCY'] as const).map((d) => (
                <Area key={d} type="monotone" dataKey={d} stackId="1" stroke={DECISION_COLOR[d]} strokeWidth={1.5} fill={DECISION_COLOR[d]} fillOpacity={0.35} isAnimationActive={false} />
              ))}
            </AreaChart>
          </ResponsiveContainer>
        </Card>
        <Card title="Path B interventions over time" subtitle="Each bar = 10 seconds of fleet driving">
          <ResponsiveContainer width="100%" height={210}>
            <BarChart data={series} margin={{ top: 8, right: 12, left: -12, bottom: 0 }}>
              <CartesianGrid stroke={CHART.grid} vertical={false} />
              <XAxis dataKey="t" tickFormatter={tf} {...axisProps} minTickGap={40} />
              <YAxis allowDecimals={false} {...axisProps} width={44} />
              <ChartTooltip labelFormatter={(t) => clock(t)} />
              <Bar dataKey="pathB" name="Path B interventions" fill={SERIES[7]} maxBarSize={24} radius={[4, 4, 0, 0]} isAnimationActive={false} />
            </BarChart>
          </ResponsiveContainer>
        </Card>
        <Card title="Operator takeovers and near misses" subtitle="Counts per 10 seconds (same unit, one axis)">
          <ResponsiveContainer width="100%" height={210}>
            <BarChart data={series} margin={{ top: 8, right: 12, left: -12, bottom: 0 }} barGap={2}>
              <CartesianGrid stroke={CHART.grid} vertical={false} />
              <XAxis dataKey="t" tickFormatter={tf} {...axisProps} minTickGap={40} />
              <YAxis allowDecimals={false} {...axisProps} width={44} />
              <ChartTooltip labelFormatter={(t) => clock(t)} />
              <Legend {...legendProps()} />
              <Bar dataKey="takeovers" name="Operator takeovers" fill={SERIES[6]} maxBarSize={12} radius={[4, 4, 0, 0]} isAnimationActive={false} />
              <Bar dataKey="nearMisses" name="Near misses" fill={SERIES[1]} maxBarSize={12} radius={[4, 4, 0, 0]} isAnimationActive={false} />
            </BarChart>
          </ResponsiveContainer>
        </Card>
      </div>

      <div className="grid gap-5 xl:grid-cols-2">
        <Card
          title="Recall of critical classes over model versions"
          subtitle="Held-out test set: share of frames with a real hazard where the model reacted (slow or brake)"
          actions={<Toggle checked={allVersions} onChange={setAllVersions} label="Include rejected" />}
        >
          <ResponsiveContainer width="100%" height={260}>
            <LineChart data={recallByVersion} margin={{ top: 8, right: 24, left: -12, bottom: 0 }}>
              <CartesianGrid stroke={CHART.grid} vertical={false} />
              <XAxis dataKey="version" {...axisProps} />
              <YAxis domain={[40, 100]} ticks={[40, 50, 60, 70, 80, 90, 100]} unit="%" {...axisProps} width={52} />
              <ChartTooltip formatter={(v: any, n: string) => [`${v}%`, classLabel(n)]} />
              <Legend {...legendProps()} formatter={(v) => classLabel(v)} />
              {critical.map((c, i) => (
                <Line key={c} dataKey={c} stroke={SERIES[i]} strokeWidth={2} dot={{ r: 4, strokeWidth: 2, stroke: '#fff' }} isAnimationActive={false} />
              ))}
            </LineChart>
          </ResponsiveContainer>
        </Card>
        <Card title="Live per-class recall (simulation)" subtitle="Encounters in the last 30 min where the AI reacted before Path B had to">
          {live.length ? (
            <div className="space-y-2">
              {live.map((r) => (
                <div key={r.cls} className="grid grid-cols-[150px_1fr_90px] items-center gap-3 text-sm">
                  <span className="truncate text-slate-700">{r.cls}</span>
                  <ProgressBar value={r.recall / 100} tone={r.recall >= 95 ? 'ok' : r.recall >= 80 ? 'warn' : 'crit'} />
                  <span className="text-right text-xs tabular text-slate-600">
                    <b className="text-slate-900">{r.recall.toFixed(0)}%</b> of {r.n}
                  </span>
                </div>
              ))}
              <div className="pt-1 text-xs text-slate-500">Target: {((settings?.selfTraining.recallTarget ?? 0.95) * 100).toFixed(0)}% for children and pets (triggers retraining when below).</div>
            </div>
          ) : (
            <div className="text-sm text-slate-500">No encounters yet.</div>
          )}
        </Card>
      </div>

      <Card title="Per-class recall by model version" subtitle="Held-out test set (fixed, never used for training)">
        <Table>
          <thead>
            <tr>
              <Th>Version</Th>
              <Th>Status</Th>
              {REPORTED_CLASSES.map((c) => (
                <Th key={c} className="text-right">
                  {classLabel(c)}
                </Th>
              ))}
              <Th className="text-right">Path B (suite)</Th>
            </tr>
          </thead>
          <tbody className="tabular">
            {[...versions].reverse().map((v) => (
              <tr key={v.version}>
                <Td className="font-semibold">{v.version}</Td>
                <Td>
                  <Badge tone={v.status === 'deployed' ? 'green' : v.status === 'rejected' || v.status === 'rolled_back' ? 'red' : 'slate'}>{v.status}</Badge>
                </Td>
                {REPORTED_CLASSES.map((c) => {
                  const r = v.recall[c];
                  return (
                    <Td key={c} className={`text-right ${r == null ? '' : r >= 95 ? 'text-emerald-700' : r < 85 ? 'text-red-700' : ''}`}>
                      {r == null ? '-' : `${r.toFixed(0)}%`}
                    </Td>
                  );
                })}
                <Td className="text-right">{v.suite.pathB}</Td>
              </tr>
            ))}
          </tbody>
        </Table>
      </Card>

      <Card title="Drift panel" subtitle={`Current live feature distributions (last 5 min) vs the training data of ${drift?.reference ?? '-'} · Population Stability Index`}>
        {drift && drift.features.length ? (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-4">
              <div className="w-72">
                <div className="mb-1 flex justify-between text-sm">
                  <span className="font-semibold">Drift score {drift.score.toFixed(2)}</span>
                  <span className="text-slate-500">threshold {drift.threshold}</span>
                </div>
                <ProgressBar value={Math.min(1, drift.score / (drift.threshold * 2))} tone={drift.score > drift.threshold ? 'crit' : drift.score > drift.threshold * 0.6 ? 'warn' : 'ok'} />
              </div>
              {drift.score > drift.threshold ? <Badge tone="red">▲ Drift alert</Badge> : <Badge tone="green">✓ Within threshold</Badge>}
              <span className="text-sm text-slate-600">
                Degraded camera: <b>{(drift.camDegraded.current * 100).toFixed(0)}%</b> now vs <b>{(drift.camDegraded.training * 100).toFixed(0)}%</b> in training (PSI {drift.camDegraded.psi.toFixed(2)})
              </span>
              <span className="text-xs text-slate-500">{drift.n} events in window</span>
            </div>
            <div className="grid gap-5 xl:grid-cols-2">
              {drift.features.map((f: any) => (
                <div key={f.name}>
                  <div className="mb-1 text-xs font-semibold text-slate-600">
                    {f.name} · PSI {f.psi.toFixed(2)}
                  </div>
                  <SimpleBars
                    data={f.training.map((t: number, i: number) => ({ bin: f.name.startsWith('Speed') ? `${i * 10}` : i === 9 ? '108+' : `${i * 12}`, training: Math.round(t * 1000) / 10, current: Math.round(f.current[i] * 1000) / 10 }))}
                    xKey="bin"
                    height={200}
                    unit="%"
                    bars={[
                      { key: 'training', label: 'Training data', color: SERIES[0] },
                      { key: 'current', label: 'Current (live)', color: SERIES[1] },
                    ]}
                  />
                </div>
              ))}
            </div>
          </div>
        ) : (
          <div className="text-sm text-slate-500">Collecting enough live events...</div>
        )}
        <div className="mt-4">
          <SectionNote>
            <b>Leakage guard:</b> confirmed outcomes (brake events, collisions, the true object class) are used for <b>training labels and evaluation only</b>, never as live model features. The model sees only sensor-derived features available at decision time.
          </SectionNote>
        </div>
      </Card>
    </div>
  );
}
