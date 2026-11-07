import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, XAxis, YAxis } from 'recharts';
import { axisProps, ChartTooltip, legendProps } from '../components/charts';
import ParkingReplay3D from '../components/ParkingReplay3D';
import { Badge, Card, cx, Empty, Field, Kpi, PermButton, SectionNote, Slider, Table, Td, Th, Toggle, useCan } from '../components/ui';
import { api } from '../lib/api';
import { CHART, SERIES } from '../lib/format';
import { pushToast, useLive } from '../lib/store';

const pct = (a: number | null | undefined, b: number | null | undefined) => (a == null || !b ? '-' : `${Math.round((a / b) * 100)}%`);

const PHASE_LABEL: Record<string, string> = { driving: 'Driving', heading: 'Heading to lot', enter: 'Entering lot', park: 'Parking', parked: 'Parked', exit: 'Leaving lot', done: 'Leaving lot' };
const PHASE_TONE: Record<string, 'slate' | 'blue' | 'brand' | 'green' | 'amber'> = { driving: 'slate', heading: 'blue', enter: 'brand', park: 'brand', parked: 'green', exit: 'amber', done: 'amber' };

async function act(fn: () => Promise<any>, ok?: string) {
  try {
    const r = await fn();
    if (ok) pushToast({ severity: 'success', title: ok, message: r?.message ?? '' });
    return r;
  } catch (e: any) {
    pushToast({ severity: 'warning', title: 'Not possible', message: e.message });
    return null;
  }
}

export default function Parking() {
  const p = useLive((s) => s.parking);
  const fleet = useLive((s) => s.fleet);
  const settings = useLive((s) => s.settings);
  const training = useLive((s) => s.training);
  const canSettings = useCan('settings.edit');
  const [loading, setLoading] = useState(false);

  const load = () => {
    setLoading(true);
    api('/parking')
      .then((d) => useLive.setState({ parking: d }))
      .catch(() => {})
      .finally(() => setLoading(false));
  };
  useEffect(load, []);
  // Reload when a training run finishes (new model versions with parking results).
  useEffect(() => {
    if (training?.status === 'evaluated') load();
  }, [training?.status]);

  const rounds = useMemo(
    () =>
      (p?.base?.rounds ?? []).map((r: any) => ({
        round: r.round === 0 ? 'Instructor demos' : `DAgger ${r.round}`,
        parked: Math.round((r.lot.parked / Math.max(1, r.lot.tests)) * 100),
        lotCollisions: r.lot.collisions,
        km: Math.round(r.road.km * 10) / 10,
        roadIssues: r.road.collisions + r.road.departures + r.road.redLights,
      })),
    [p?.base],
  );
  const versions = useMemo(() => (p?.models ?? []).map((m: any) => ({ version: m.version, parked: Math.round((m.parking.parked / Math.max(1, m.parking.tests)) * 100), collisions: m.parking.collisions })), [p?.models]);

  if (!p) return <Empty>{loading ? 'Loading parking results...' : 'No parking data yet.'}</Empty>;
  const prod = p.production;
  const pk = prod?.parking;
  const updateParking = (patch: object) => act(() => api('/settings', { method: 'PUT', body: { parking: { ...settings!.parking, ...patch } } }));
  const statusOf = (vid: string) => p.fleet.find((f: any) => f.vehicle === vid);
  const practising = training && training.status === 'running';

  return (
    <div className="space-y-5">
      <Card
        title="Parking with the AI driver"
        subtitle="One model drives and parks. The same AI driver network that steers on the road also enters the lot, reverses into the bay (gear R), selects P and drives out again. There is no separate parking model."
        actions={
          <PermButton perm="train" size="sm" disabled={!!practising} onClick={() => act(() => api('/parking/practice', { body: {} }), 'Parking practice started: a training run focused on parking')}>
            ▶ Practise parking (training run)
          </PermButton>
        }
      >
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-slate-600">
          <span>
            Production model <b className="text-slate-900">{prod?.version ?? '-'}</b>
          </span>
          {practising && (
            <Link to="/retraining" className="font-semibold text-brand-700 hover:underline">
              ● Training run {training.version} in progress →
            </Link>
          )}
          <span>A practice run collects parking attempts by the current AI driver, lets the instructor label its mistakes (DAgger), fine-tunes the whole network, and sends the candidate through the normal gate, approval and OTA.</span>
        </div>
      </Card>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
        <Kpi label="Parked (held-out parking tests)" value={pk ? `${pk.parked} / ${pk.tests}` : '-'} tone={pk && pk.parked / pk.tests >= 0.9 ? 'ok' : 'warn'} icon="P" sub={pk ? `${pct(pk.parked, pk.tests)} · fixed seeds 990001+` : 'Evaluated with every model version'} />
        <Kpi label="Parking collisions" value={pk ? pk.collisions : '-'} tone={pk && pk.collisions === 0 ? 'ok' : 'crit'} icon="!" sub="Touching a parked car or kerb" />
        <Kpi label="Avg. time to park" value={pk?.avgParkTime ? `${pk.avgParkTime.toFixed(1)} s` : '-'} icon="⏱" sub="From the street into the bay" />
        <Kpi label="Driving test (same network)" value={prod?.driving ? `${prod.driving.km} km` : '-'} tone={prod?.driving && prod.driving.collisions + prod.driving.departures === 0 ? 'ok' : 'warn'} icon="◎" sub={prod?.driving ? `${prod.driving.collisions} collisions · ${prod.driving.departures} kerb · ${prod.driving.redLights} red lights` : ''} />
        <Kpi label="Forecast error at 3 s" value={prod?.prediction ? `${prod.prediction.objects3s.toFixed(1)} m` : '-'} tone="brand" icon="∿" sub={prod?.prediction ? `constant-velocity guess: ${prod.prediction.constantVelocity3s.toFixed(1)} m` : 'Predicted paths of people and cars'} />
      </div>

      <Card title="3D replay" subtitle="The production AI driver parking in a held-out lot set-up, the instructor in the same set-up for comparison, and the AI driver from the other direction" bodyClass="p-3">
        <ParkingReplay3D latest={p.replay} height={440} />
      </Card>

      <div className="grid gap-5 xl:grid-cols-2">
        <Card title="How the AI driver learned to park" subtitle="Base training: instructor demonstrations, then DAgger rounds in which the network drives itself and the instructor labels its mistakes">
          {rounds.length ? (
            <ResponsiveContainer width="100%" height={250}>
              <LineChart data={rounds} margin={{ top: 8, right: 16, left: -12, bottom: 0 }}>
                <CartesianGrid stroke={CHART.grid} vertical={false} />
                <XAxis dataKey="round" {...axisProps} interval={0} />
                <YAxis domain={[0, 100]} ticks={[0, 25, 50, 75, 100]} unit="%" {...axisProps} width={52} />
                <ChartTooltip formatter={(v: any, n: string) => [n.includes('%') || n.startsWith('Parked') ? `${v}%` : v, n]} />
                <Legend {...legendProps()} />
                <Line dataKey="parked" name="Parked (held-out tests)" stroke={SERIES[0]} strokeWidth={2} dot={{ r: 4, stroke: '#fff', strokeWidth: 2 }} isAnimationActive={false} />
              </LineChart>
            </ResponsiveContainer>
          ) : (
            <Empty>No base-training report found.</Empty>
          )}
          {rounds.length > 0 && (
            <Table className="mt-3">
              <thead>
                <tr>
                  <Th>Round</Th>
                  <Th className="text-right">Parked</Th>
                  <Th className="text-right">Parking collisions</Th>
                  <Th className="text-right">Driving test km</Th>
                  <Th className="text-right">Road incidents</Th>
                </tr>
              </thead>
              <tbody>
                {rounds.map((r: any) => (
                  <tr key={r.round}>
                    <Td>{r.round}</Td>
                    <Td className="text-right tabular">{r.parked}%</Td>
                    <Td className="text-right tabular">{r.lotCollisions}</Td>
                    <Td className="text-right tabular">{r.km}</Td>
                    <Td className="text-right tabular">{r.roadIssues}</Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </Card>
        <Card title="Parking by model version" subtitle="Held-out parking tests, run by the evaluation gate for every candidate">
          {versions.length ? (
            <ResponsiveContainer width="100%" height={250}>
              <LineChart data={versions} margin={{ top: 8, right: 16, left: -12, bottom: 0 }}>
                <CartesianGrid stroke={CHART.grid} vertical={false} />
                <XAxis dataKey="version" {...axisProps} />
                <YAxis domain={[0, 100]} ticks={[0, 25, 50, 75, 100]} unit="%" {...axisProps} width={52} />
                <ChartTooltip formatter={(v: any, n: string) => [n === 'Parked' ? `${v}%` : v, n]} />
                <Legend {...legendProps()} />
                <Line dataKey="parked" name="Parked" stroke={SERIES[0]} strokeWidth={2} dot={{ r: 4, stroke: '#fff', strokeWidth: 2 }} isAnimationActive={false} />
                <Line dataKey="collisions" name="Parking collisions" stroke={SERIES[7]} strokeWidth={2} dot={{ r: 4, stroke: '#fff', strokeWidth: 2 }} isAnimationActive={false} />
              </LineChart>
            </ResponsiveContainer>
          ) : (
            <Empty>Model versions get parking results when they are evaluated (train a model, or press "Practise parking").</Empty>
          )}
        </Card>
      </div>

      <div className="grid gap-5 xl:grid-cols-3">
        <Card title="Fleet parking" subtitle="Live cars park in the town lots with their AI driver" className="xl:col-span-2">
          <Table>
            <thead>
              <tr>
                <Th>Vehicle</Th>
                <Th>AI model</Th>
                <Th>Now</Th>
                <Th>Lot · bay</Th>
                <Th className="text-right">Parked</Th>
                <Th className="text-right">Assisted</Th>
                <Th className="text-right">Collisions</Th>
                <Th></Th>
              </tr>
            </thead>
            <tbody>
              {fleet.map((v) => {
                const ps = statusOf(v.id);
                const phase = v.parking?.phase ?? 'driving';
                return (
                  <tr key={v.id}>
                    <Td>
                      <Link to={`/vehicles/${v.id}`} className="font-semibold text-brand-700 hover:underline">
                        {v.id}
                      </Link>
                    </Td>
                    <Td>
                      <Badge tone="brand">{v.modelVersion}</Badge>
                    </Td>
                    <Td>
                      <Badge tone={PHASE_TONE[phase] ?? 'slate'}>{PHASE_LABEL[phase] ?? phase}</Badge>
                      {v.parking?.maneuver && phase !== 'heading' && <div className="mt-0.5 text-[11px] text-slate-500">{v.parking.maneuver}</div>}
                    </Td>
                    <Td className="text-xs">{v.parking ? `${v.parking.lot}${v.parking.bay ? ` · ${v.parking.bay}` : ''}` : '-'}</Td>
                    <Td className="text-right tabular">{ps?.stats.parked ?? 0}</Td>
                    <Td className="text-right tabular">{ps?.stats.failed ?? 0}</Td>
                    <Td className={cx('text-right tabular', ps?.stats.collisions ? 'font-semibold text-red-700' : '')}>{ps?.stats.collisions ?? 0}</Td>
                    <Td className="text-right whitespace-nowrap">
                      {!v.parking ? (
                        <PermButton perm="dispatch" size="sm" variant="secondary" onClick={() => act(() => api('/parking/request', { body: { vehicle: v.id } }), 'Parking requested')}>
                          Park now
                        </PermButton>
                      ) : phase === 'parked' || phase === 'heading' ? (
                        <PermButton perm="dispatch" size="sm" variant="ghost" onClick={() => act(() => api('/parking/leave', { body: { vehicle: v.id } }), phase === 'parked' ? 'Leaving the lot' : 'Trip cancelled')}>
                          {phase === 'parked' ? 'Leave now' : 'Cancel'}
                        </PermButton>
                      ) : null}
                    </Td>
                  </tr>
                );
              })}
            </tbody>
          </Table>
        </Card>
        <Card title="Live parking settings">
          <div className="space-y-4">
            <Toggle checked={!!settings?.parking.autoPark} disabled={!canSettings} onChange={(v) => updateParking({ autoPark: v })} label="Automatic parking breaks" description="Cars visit a lot from time to time" />
            <Field label="Time parked before leaving">
              <Slider value={settings?.parking.dwellSeconds ?? 30} min={5} max={180} step={5} onChange={(v) => canSettings && updateParking({ dwellSeconds: v })} format={(v) => `${v} s`} />
            </Field>
            <Field label="Time between parking breaks (per car)">
              <Slider value={settings?.parking.intervalMinutes ?? 6} min={2} max={30} onChange={(v) => canSettings && updateParking({ intervalMinutes: v })} format={(v) => `${v} min`} />
            </Field>
            {!canSettings && <div className="text-xs text-slate-500">Only the ML Engineer / Safety Reviewer role can change these.</div>}
          </div>
        </Card>
      </div>

      <SectionNote>
        <b>How parking works.</b> Inside the lot the AI driver gets the lot route, the target bay's position, its gear, the ultrasonic parking sensors and the 360° roof LiDAR as inputs - the same feature vector as on the road. It outputs steering, accelerator / brake and the gear (D / R / P). The parking instructor (a fixed reversing manoeuvre) only labels training data. An <b>ultrasonic safety stop</b> (Path B for parking) brakes the car if anything comes closer than 0.2 m, whatever the AI commands. With the AI switched off, nothing drives the car.
      </SectionNote>
    </div>
  );
}
