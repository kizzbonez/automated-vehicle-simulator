import { useMemo, useState } from 'react';
import { Bar, BarChart, CartesianGrid, Legend, Line, LineChart, ReferenceArea, ResponsiveContainer, XAxis, YAxis } from 'recharts';
import type { LoopStage } from '../../../shared/types';
import { axisProps, ChartTooltip, legendProps } from '../components/charts';
import { Badge, Card, cx, Empty, Kpi, PermButton, ProgressBar, Table, Td, Th, Toggle, useCan } from '../components/ui';
import { api } from '../lib/api';
import { CHART, SERIES, STAGE_LABEL, classLabel, clock, dateTime, timeAgo } from '../lib/format';
import { pushToast, useLive } from '../lib/store';
import { GateTable, Lineage, useApprove } from './Registry';
import { LiveTrainingCard } from './Retraining';

const FLOW: LoopStage[] = ['collecting', 'triggered', 'training', 'evaluating', 'shadow', 'canary', 'awaiting_approval', 'deployed'];

function Stepper({ stage }: { stage: LoopStage }) {
  const failed = stage === 'rejected' || stage === 'rolled_back';
  const idx = stage === 'deploying' ? FLOW.indexOf('awaiting_approval') + 0.5 : FLOW.indexOf(stage);
  return (
    <div>
      <div className="flex items-center gap-1 overflow-x-auto pb-1">
        {FLOW.map((s, i) => {
          const done = !failed && idx > i;
          const active = !failed && (Math.floor(idx) === i || (stage === 'deploying' && s === 'deployed'));
          return (
            <div key={s} className="flex flex-1 items-center gap-1">
              <div className={cx('min-w-[96px] flex-1 rounded-xl px-2 py-2.5 text-center text-xs font-semibold ring-1 transition', active ? 'bg-brand-600 text-white shadow-md ring-brand-600' : done ? 'bg-brand-50 text-brand-800 ring-brand-200' : 'bg-white text-slate-500 ring-slate-200')}>
                <div className="text-[10px] opacity-80">{i + 1}</div>
                {s === 'deployed' && stage === 'deploying' ? 'Deploying (OTA)' : STAGE_LABEL[s]}
                {active && s === 'awaiting_approval' && <div className="mt-0.5 text-[10px]">human decision</div>}
              </div>
              {i < FLOW.length - 1 && <span className={done ? 'text-brand-500' : 'text-slate-300'}>→</span>}
            </div>
          );
        })}
      </div>
      {failed && (
        <div className="mt-2 rounded-lg bg-red-50 px-3 py-2 text-sm font-semibold text-red-800 ring-1 ring-red-200">
          {stage === 'rejected' ? '✕ Rejected by the evaluation gate' : '↺ Rolled back (canary or rollout safety alert)'}
        </div>
      )}
    </div>
  );
}

export default function SelfTraining() {
  const st = useLive((s) => s.selftrain);
  const settings = useLive((s) => s.settings);
  const models = useLive((s) => s.models);
  const metrics = useLive((s) => s.metrics);
  const rl = useLive((s) => s.rl);
  const canEdit = useCan('settings.edit');
  const { open, modal } = useApprove();
  const cand = models.find((m) => m.version === st?.candidateVersion);
  const s = settings?.selfTraining;

  const recall = st?.liveRecall ?? {};
  const kidsPets = ['pedestrian_child', 'dog', 'cat'].map((c) => ({ c, r: recall[c] }));
  const drift = metrics?.drift;
  const series = metrics?.series ?? [];
  const hardSeries = useMemo(() => {
    let cum = 0;
    return series.map((b: any) => ({ t: b.t, hard: b.hardCases, cum: (cum += b.hardCases) }));
  }, [series]);
  const [allVersions, setAllVersions] = useState(false);
  const PROMOTED = ['deployed', 'superseded', 'rolled_back', 'approved'];
  const versions = (metrics?.perClassByVersion ?? [])
    .filter((v: any) => allVersions || PROMOTED.includes(v.status) || v.version === st?.candidateVersion)
    .map((v: any) => ({ version: v.version, child: v.recall.pedestrian_child, dog: v.recall.dog, cat: v.recall.cat, elderly: v.recall.pedestrian_elderly }));

  const rlData = useMemo(() => {
    const eps = rl.episodes;
    const out: any[] = [];
    let sum = 0;
    const win: number[] = [];
    for (const e of eps) {
      win.push(e.reward);
      sum += e.reward;
      if (win.length > 25) sum -= win.shift()!;
      out.push({ episode: e.episode, reward: e.reward, avg: Math.round((sum / win.length) * 10) / 10, stage: e.stage });
    }
    return out.length > 600 ? out.filter((_, i) => i % Math.ceil(out.length / 600) === 0 || i === out.length - 1) : out;
  }, [rl.episodes]);
  const stageBands = useMemo(() => {
    const bands: { from: number; to: number; stage: number }[] = [];
    for (const d of rlData) {
      const last = bands[bands.length - 1];
      if (!last || last.stage !== d.stage) bands.push({ from: d.episode, to: d.episode, stage: d.stage });
      else last.to = d.episode;
    }
    return bands;
  }, [rlData]);

  const toggle = async (enabled: boolean) => {
    try {
      useLive.setState({ selftrain: await api('/selftrain/toggle', { body: { enabled } }) });
    } catch (e: any) {
      pushToast({ severity: 'warning', title: 'Not possible', message: e.message });
    }
  };
  const fire = async () => {
    try {
      await api('/selftrain/trigger', { body: {} });
    } catch (e: any) {
      pushToast({ severity: 'warning', title: 'Not possible', message: e.message });
    }
  };
  const rlAct = async (a: string) => {
    try {
      const status = await api(`/rl/${a}`, { body: {} });
      useLive.setState((x) => ({ rl: { ...x.rl, status, episodes: a === 'reset' ? [] : x.rl.episodes } }));
    } catch (e: any) {
      pushToast({ severity: 'warning', title: 'Not possible', message: e.message });
    }
  };

  if (!st) return <Empty>Waiting for the self-training loop...</Empty>;
  const sh = st.shadow;
  const ca = st.canary;

  return (
    <div className="space-y-5">
      <Card
        title="Autonomous self-training loop"
        subtitle="Collects and labels hard cases, retrains on its own, evaluates, runs shadow mode and a simulation canary - then stops for a named human Safety Reviewer."
        actions={
          <>
            <Toggle checked={st.enabled} disabled={!canEdit} onChange={toggle} label={st.enabled ? 'Loop enabled' : 'Loop paused'} />
            <PermButton perm="train" size="sm" variant="secondary" onClick={fire}>
              Fire trigger now
            </PermButton>
          </>
        }
      >
        <Stepper stage={st.stage} />
        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-slate-600">
          <span>
            Stage <b className="text-slate-900">{STAGE_LABEL[st.stage]}</b> since {timeAgo(st.stageSince)}
          </span>
          {st.candidateVersion && (
            <span>
              Candidate <b className="text-slate-900">{st.candidateVersion}</b>
            </span>
          )}
          <span>
            Production <b className="text-slate-900">{st.productionVersion}</b>
          </span>
          {st.lastTrigger && (
            <span>
              Last trigger: <b className="text-slate-900">{st.lastTrigger.type}</b> - {st.lastTrigger.reason} ({timeAgo(st.lastTrigger.at)})
            </span>
          )}
          {st.lastResult && <Badge tone="slate">Last result: {st.lastResult}</Badge>}
        </div>
        {st.stage === 'awaiting_approval' && cand && (
          <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl bg-amber-50 px-4 py-3 ring-1 ring-amber-200">
            <div className="text-sm text-amber-900">
              <b>⧗ Awaiting approval:</b> {cand.version} passed the gate, shadow mode and the simulation canary. Fleet-wide OTA requires a named Safety Reviewer.
            </div>
            <PermButton perm="models.approve" onClick={() => open(cand)}>
              Review & approve {cand.version}
            </PermButton>
          </div>
        )}
      </Card>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
        <div className="rounded-2xl border border-slate-200/80 bg-white p-4">
          <div className="text-xs font-medium text-slate-500">New hard cases (trigger at {s?.hardCaseTrigger})</div>
          <div className="mt-2 text-2xl font-semibold">{st.hardCasesSinceLastRun.toLocaleString()}</div>
          <div className="mt-2">
            <ProgressBar value={st.hardCasesSinceLastRun / (s?.hardCaseTrigger ?? 200)} tone="warn" />
          </div>
          <div className="mt-1 text-[11px] text-slate-500">{st.totalHardCases.toLocaleString()} collected in total</div>
        </div>
        <div className="rounded-2xl border border-slate-200/80 bg-white p-4">
          <div className="text-xs font-medium text-slate-500">Live recall, children & pets (target {Math.round((s?.recallTarget ?? 0.95) * 100)}%)</div>
          <div className="mt-2 space-y-1 text-sm">
            {kidsPets.map(({ c, r }) => (
              <div key={c} className="flex justify-between">
                <span className="text-slate-600">{classLabel(c)}</span>
                <span className={cx('font-semibold tabular', r && r.recall < (s?.recallTarget ?? 0.95) ? 'text-red-700' : 'text-slate-900')}>{r ? `${Math.round(r.recall * 100)}% (${r.n})` : '-'}</span>
              </div>
            ))}
          </div>
        </div>
        <Kpi label="Drift score (trigger above threshold)" value={drift ? drift.score.toFixed(2) : '-'} tone={drift && drift.score > drift.threshold ? 'crit' : 'ok'} icon="∿" sub={`Threshold ${settings?.driftThreshold ?? 0.25}`} />
        <Kpi label="Path B interventions (10 min)" value={series.slice(-60).reduce((a: number, b: any) => a + b.pathB, 0)} tone="warn" icon="B" sub="Trigger if rising >25% vs previous 10 min" />
        <Kpi label="Next scheduled run" value={st.nextScheduledAt > Date.now() ? clock(st.nextScheduledAt).slice(0, 5) : 'due'} tone="brand" icon="⏲" sub={`Every ${s?.scheduleMinutes} min · min ${s?.minMinutesBetweenRuns} min between runs`} />
      </div>

      <div className="grid gap-5 xl:grid-cols-2">
        <Card title="Shadow mode comparison" subtitle={sh ? `${sh.candidate} vs production ${sh.production} on the same live frames - judged by hindsight / Path B outcome` : 'Runs after a candidate passes the gate'}>
          {sh ? (
            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
                {[
                  ['Frames compared', sh.frames],
                  ['Disagreements', `${sh.disagreements} (${sh.frames ? ((sh.disagreements / sh.frames) * 100).toFixed(1) : 0}%)`],
                  ['Candidate right', sh.candidateRight],
                  ['Production right', sh.productionRight],
                ].map(([k, v]) => (
                  <div key={k as string} className="rounded-xl bg-slate-50 px-3 py-2">
                    <div className="text-[11px] text-slate-500">{k}</div>
                    <div className="text-lg font-semibold">{v}</div>
                  </div>
                ))}
              </div>
              <div className="text-xs text-slate-600">
                Hazard frames caught: candidate <b>{sh.candidateCaughtHazards}</b> vs production <b>{sh.productionCaughtHazards}</b> · neither right in {sh.neitherRight} disagreements
              </div>
              <Table maxHeight={220}>
                <thead>
                  <tr>
                    <Th>Time</Th>
                    <Th>Vehicle</Th>
                    <Th>Object</Th>
                    <Th>Production</Th>
                    <Th>Candidate</Th>
                    <Th>Hindsight</Th>
                    <Th>Right</Th>
                  </tr>
                </thead>
                <tbody>
                  {sh.recent.map((r, i) => (
                    <tr key={i}>
                      <Td className="text-xs">{clock(r.t)}</Td>
                      <Td>{r.vehicle}</Td>
                      <Td className="text-xs">{classLabel(r.cls)}</Td>
                      <Td>{r.production}</Td>
                      <Td>{r.candidate}</Td>
                      <Td>{r.truth}</Td>
                      <Td>
                        <Badge tone={r.winner === 'candidate' ? 'green' : r.winner === 'production' ? 'red' : 'slate'}>{r.winner}</Badge>
                      </Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            </div>
          ) : (
            <Empty>No shadow run yet.</Empty>
          )}
        </Card>
        <Card title="Simulation canary" subtitle="One simulated vehicle drives with the candidate for real; automatic rollback on a safety alert">
          {ca ? (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone="violet">{ca.vehicle}</Badge>
                <span className="font-semibold">{ca.candidate}</span>
                <Badge tone={ca.status === 'passed' ? 'green' : ca.status === 'failed' ? 'red' : 'amber'}>{ca.status}</Badge>
                {ca.reason && <span className="text-sm text-red-700">{ca.reason}</span>}
              </div>
              {ca.status === 'running' && <ProgressBar value={(Date.now() - ca.startedAt) / (ca.durationS * 1000)} />}
              <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
                {[
                  ['Frames', ca.frames],
                  ['Collisions', ca.collisions],
                  ['Path B interventions', ca.pathB],
                  ['EMERGENCY frames', ca.emergencies],
                ].map(([k, v]) => (
                  <div key={k as string} className="rounded-xl bg-slate-50 px-3 py-2">
                    <div className="text-[11px] text-slate-500">{k}</div>
                    <div className="text-lg font-semibold">{v}</div>
                  </div>
                ))}
              </div>
              {ca.status !== 'running' && (
                <div className="text-xs text-slate-600">
                  Path B rate: canary {ca.canaryPathBPerMin.toFixed(1)}/min vs fleet {ca.baselinePathBPerMin.toFixed(1)}/min
                </div>
              )}
            </div>
          ) : (
            <Empty>No canary run yet.</Empty>
          )}
        </Card>
      </div>

      <div className="grid gap-5 xl:grid-cols-2">
        <Card
          title="Per-class recall over model versions"
          subtitle={allVersions ? 'Held-out test set - all versions incl. rejected candidates' : 'Held-out test set - promoted models (+ current candidate)'}
          actions={<Toggle checked={allVersions} onChange={setAllVersions} label="Include rejected" />}
        >
          <ResponsiveContainer width="100%" height={240}>
            <LineChart data={versions} margin={{ top: 8, right: 20, left: -12, bottom: 0 }}>
              <CartesianGrid stroke={CHART.grid} vertical={false} />
              <XAxis dataKey="version" {...axisProps} />
              <YAxis domain={[40, 100]} ticks={[40, 50, 60, 70, 80, 90, 100]} unit="%" {...axisProps} width={52} />
              <ChartTooltip formatter={(v: any, n: string) => [`${v}%`, n]} />
              <Legend {...legendProps()} />
              <Line dataKey="child" name="Child" stroke={SERIES[0]} strokeWidth={2} dot={{ r: 4, stroke: '#fff', strokeWidth: 2 }} isAnimationActive={false} />
              <Line dataKey="dog" name="Dog" stroke={SERIES[1]} strokeWidth={2} dot={{ r: 4, stroke: '#fff', strokeWidth: 2 }} isAnimationActive={false} />
              <Line dataKey="cat" name="Cat" stroke={SERIES[2]} strokeWidth={2} dot={{ r: 4, stroke: '#fff', strokeWidth: 2 }} isAnimationActive={false} />
              <Line dataKey="elderly" name="Elderly" stroke={SERIES[3]} strokeWidth={2} dot={{ r: 4, stroke: '#fff', strokeWidth: 2 }} isAnimationActive={false} />
            </LineChart>
          </ResponsiveContainer>
        </Card>
        <Card title="Hard cases collected over time" subtitle="Auto-labelled per 10 seconds (Path B, takeovers, misdetections, near misses)">
          <ResponsiveContainer width="100%" height={240}>
            <BarChart data={hardSeries} margin={{ top: 8, right: 12, left: -12, bottom: 0 }}>
              <CartesianGrid stroke={CHART.grid} vertical={false} />
              <XAxis dataKey="t" tickFormatter={(t) => clock(t).slice(0, 5)} {...axisProps} minTickGap={40} />
              <YAxis allowDecimals={false} {...axisProps} width={44} />
              <ChartTooltip labelFormatter={(t) => clock(t)} />
              <Bar dataKey="hard" name="Hard cases" fill={SERIES[1]} maxBarSize={24} radius={[4, 4, 0, 0]} isAnimationActive={false} />
            </BarChart>
          </ResponsiveContainer>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {Object.entries(st.hardCasesByType).map(([k, v]) => (
              <Badge key={k} tone="orange">
                {k}: {v}
              </Badge>
            ))}
          </div>
        </Card>
      </div>

      <div className="grid gap-5 xl:grid-cols-2">
        <Card title="Training (latest run)">
          <LiveTrainingCard />
        </Card>
        <Card
          title="Reinforcement learning in simulation (optional)"
          subtitle="Tabular Q-learning, accelerated headless episodes. Reward = progress + smoothness + rules; big penalties for collisions, near misses and Path B."
          actions={
            <>
              {rl.status?.running ? (
                <PermButton perm="train" size="sm" variant="secondary" onClick={() => rlAct('stop')}>
                  ■ Stop
                </PermButton>
              ) : (
                <PermButton perm="train" size="sm" onClick={() => rlAct('start')}>
                  ▶ Run RL
                </PermButton>
              )}
              <PermButton perm="train" size="sm" variant="ghost" onClick={() => rlAct('reset')}>
                Reset
              </PermButton>
            </>
          }
        >
          <div className="mb-2 flex flex-wrap gap-2 text-xs">
            <Badge tone={rl.status?.running ? 'green' : 'slate'}>{rl.status?.running ? 'running' : 'stopped'}</Badge>
            <Badge tone="brand">
              Curriculum stage {rl.status?.stage}: {rl.status?.stageName}
            </Badge>
            <Badge>episodes {rl.status?.episode ?? 0}</Badge>
            <Badge>ε {rl.status?.epsilon}</Badge>
          </div>
          {rlData.length ? (
            <ResponsiveContainer width="100%" height={240}>
              <LineChart data={rlData} margin={{ top: 8, right: 12, left: -6, bottom: 0 }}>
                <CartesianGrid stroke={CHART.grid} vertical={false} />
                {stageBands.map((b, i) => (
                  <ReferenceArea key={i} x1={b.from} x2={b.to} fill={i % 2 ? '#f1f5f9' : '#ffffff'} fillOpacity={0.9} label={{ value: `S${b.stage}`, position: 'insideTopLeft', fill: CHART.muted, fontSize: 10 }} />
                ))}
                <XAxis dataKey="episode" type="number" domain={['dataMin', 'dataMax']} {...axisProps} />
                <YAxis {...axisProps} width={48} />
                <ChartTooltip labelFormatter={(e) => `Episode ${e}`} formatter={(v: any, n: string) => [Number(v).toFixed(1), n]} />
                <Legend {...legendProps()} />
                <Line dataKey="reward" name="Reward per episode" stroke="#b7d3f6" strokeWidth={1} dot={false} isAnimationActive={false} />
                <Line dataKey="avg" name="Moving average (25)" stroke={SERIES[0]} strokeWidth={2} dot={false} isAnimationActive={false} />
              </LineChart>
            </ResponsiveContainer>
          ) : (
            <Empty>Press "Run RL" to start the learning curve. Curriculum: {(rl.status?.stages ?? []).join(' → ')}</Empty>
          )}
        </Card>
      </div>

      {cand && (
        <Card title={`Candidate ${cand.version} - evaluation gate`}>
          <GateTable m={cand} />
        </Card>
      )}

      <div className="grid gap-5 xl:grid-cols-2">
        <Card title="Loop history" subtitle="Every stage transition (also in the audit log)">
          <div className="max-h-96 space-y-1.5 overflow-auto">
            {st.history.map((h, i) => (
              <div key={i} className="flex gap-3 text-xs">
                <span className="w-32 shrink-0 text-slate-400">{dateTime(h.at)}</span>
                <Badge tone={h.stage === 'rejected' || h.stage === 'rolled_back' ? 'red' : h.stage === 'deployed' ? 'green' : h.stage === 'awaiting_approval' ? 'amber' : 'brand'}>{STAGE_LABEL[h.stage]}</Badge>
                <span className="text-slate-700">{h.note}</span>
              </div>
            ))}
          </div>
        </Card>
        <Card title="Model lineage" subtitle="Which data, which trigger, which metrics, who approved">
          <div className="max-h-96 space-y-3 overflow-auto">
            {models.slice(0, 6).map((m) => (
              <div key={m.version} className="rounded-xl border border-slate-200 p-3">
                <div className="mb-2 flex items-center gap-2">
                  <b>{m.version}</b>
                  <Badge tone={m.status === 'deployed' ? 'green' : m.status === 'rejected' || m.status === 'rolled_back' ? 'red' : 'slate'}>{m.status}</Badge>
                </div>
                <Lineage m={m} />
              </div>
            ))}
          </div>
        </Card>
      </div>
      {modal}
    </div>
  );
}
