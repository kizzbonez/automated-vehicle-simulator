import { useEffect, useMemo } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { FLEET_IDS } from '../../../shared/constants';
import { TimeLine } from '../components/charts';
import EventFeed from '../components/EventFeed';
import AiDriverPanel from '../components/AiDriverPanel';
import Cockpit from '../components/Cockpit';
import ModelOutput from '../components/ModelOutput';
import PipelineView from '../components/PipelineView';
import Scene3D from '../components/Scene3D';
import SensorHealth from '../components/SensorHealth';
import { Badge, Card, DecisionBadge, PermButton, Tabs } from '../components/ui';
import { api } from '../lib/api';
import { SERIES, timeAgo } from '../lib/format';
import { mergeVehicleEvents, pushToast, useLive } from '../lib/store';

const PARK_PHASE: Record<string, string> = { heading: 'Heading to', enter: 'Entering', park: 'Parking in', parked: 'Parked in', exit: 'Leaving', done: 'Leaving' };

async function dispatch(path: string, body: object, title: string) {
  try {
    const r = await api(path, { body });
    pushToast({ severity: 'success', title, message: r.message ?? '' });
  } catch (e: any) {
    pushToast({ severity: 'warning', title: 'Not possible', message: e.message });
  }
}

export default function VehicleDetail() {
  const { id = 'V001' } = useParams();
  const nav = useNavigate();
  const v = useLive((s) => s.fleet.find((x) => x.id === id));
  const evs = useLive((s) => s.vehicleEvents[id]);
  const allEvents = useLive((s) => s.events);
  const settings = useLive((s) => s.settings);

  // Back-fill the last 5 minutes from the database when the page opens.
  useEffect(() => {
    api(`/events?vehicle=${id}&source=live&since=${Date.now() - 5 * 60_000}&limit=3000`)
      .then((rows: any[]) => {
        useLive.setState((s) => {
          const have = new Set((s.vehicleEvents[id] ?? []).map((e) => e.event_id + e.received_at));
          const missing = rows.filter((r) => !have.has(r.event_id + r.received_at)).reverse();
          const merged = mergeVehicleEvents({ ...s.vehicleEvents, [id]: [] }, [...missing, ...(s.vehicleEvents[id] ?? [])].sort((a, b) => a.received_at - b.received_at));
          return { vehicleEvents: merged };
        });
      })
      .catch(() => {});
  }, [id]);

  const series = useMemo(
    () =>
      (evs ?? [])
        .filter((e) => (e.source_vehicle ?? e.vehicle_id) === id)
        .map((e) => ({
          t: e.received_at,
          speed: e.speed_kmh,
          radar: e.radar_distance_m != null && e.radar_distance_m < 150 ? e.radar_distance_m : null,
          ttc: e.time_to_collision_s != null && e.time_to_collision_s < 20 ? e.time_to_collision_s : null,
          conf: e.ai_confidence,
          latency: e.sensor_latency_ms,
        })),
    [evs, id],
  );
  const lastWithFeatures = useMemo(() => [...(evs ?? [])].reverse().find((e) => e.features && e.features.length), [evs]);
  const vehicleFeed = useMemo(() => allEvents.filter((e) => (e.source_vehicle ?? e.vehicle_id) === id), [allEvents, id]);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Tabs value={id} onChange={(x) => nav(`/vehicles/${x}`)} tabs={FLEET_IDS.map((x) => ({ value: x, label: x }))} />
        {v && (
          <div className="text-xs text-slate-500">
            Last event {timeAgo(v.lastEventAt)} · {v.eventsPerSec.toFixed(1)} events/s
          </div>
        )}
      </div>

      {v ? (
        <Card bodyClass="p-4">
          <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
            <div>
              <div className="text-xs text-slate-500">{v.district}</div>
              <div className="text-2xl font-bold tracking-tight">
                {v.id} <span className="text-base font-medium text-slate-500">{v.name}</span>
              </div>
            </div>
            <DecisionBadge decision={v.online ? v.decision : null} size="lg" />
            <div className="min-w-[220px] flex-1 text-sm text-slate-600">{v.online ? v.pipeline?.decision.detail : 'Vehicle offline - no telemetry'}</div>
            <div className="grid grid-cols-3 gap-x-6 gap-y-1 text-sm">
              <div>
                <div className="text-xs text-slate-500">Speed</div>
                <div className="font-semibold tabular">{v.speedKmh.toFixed(0)} km/h</div>
              </div>
              <div>
                <div className="text-xs text-slate-500">AI action</div>
                <div className="font-semibold">
                  {v.aiAction ?? '-'} {v.confidence != null && <span className="text-slate-500">({v.confidence.toFixed(2)})</span>}
                </div>
              </div>
              <div>
                <div className="text-xs text-slate-500">TTC</div>
                <div className="font-semibold tabular">{v.ttc != null ? `${v.ttc.toFixed(1)} s` : '-'}</div>
              </div>
            </div>
          </div>
          <div className="mt-3 flex flex-wrap gap-1.5">
            <Badge tone="brand">model {v.modelVersion}</Badge>
            <Badge tone="slate">map {v.mapVersion}</Badge>
            <Badge tone="slate">
              {v.street} · {v.zone}
            </Badge>
            <Badge tone="slate">
              {v.env.light} · {v.env.weather}
            </Badge>
            {v.canary && <Badge tone="violet">Simulation canary: candidate model in control</Badge>}
            {v.shadowVersion && <Badge tone="violet">Shadow: {v.shadowVersion} predicting</Badge>}
            {v.scenario && <Badge tone="blue">Scenario: {v.scenario}</Badge>}
            {v.faults.map((f) => (
              <Badge key={f} tone="orange">
                ⚡ {f}
              </Badge>
            ))}
            <Badge tone="red">Path B today: {v.pathBCount}</Badge>
            {v.collisions > 0 && <Badge tone="red">Collisions: {v.collisions}</Badge>}
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-slate-100 pt-3">
            <span className="text-xs font-semibold text-slate-500">Parking</span>
            {v.parking ? (
              <>
                <Badge tone={v.parking.phase === 'parked' ? 'green' : 'blue'}>
                  P {PARK_PHASE[v.parking.phase] ?? v.parking.phase} {v.parking.lot}
                  {v.parking.bay && ` · bay ${v.parking.bay}`}
                </Badge>
                {v.parking.maneuver && v.parking.phase !== 'heading' && <span className="text-xs text-slate-600">{v.parking.maneuver}</span>}
                {(v.parking.phase === 'parked' || v.parking.phase === 'heading') && (
                  <PermButton perm="dispatch" size="sm" variant="ghost" onClick={() => dispatch('/parking/leave', { vehicle: v.id }, v.parking!.phase === 'parked' ? 'Leaving the lot' : 'Parking trip cancelled')}>
                    {v.parking.phase === 'parked' ? 'Leave now' : 'Cancel'}
                  </PermButton>
                )}
              </>
            ) : (
              <>
                <PermButton perm="dispatch" size="sm" variant="secondary" onClick={() => dispatch('/parking/request', { vehicle: v.id }, 'Parking requested')}>
                  P Park at the nearest lot
                </PermButton>
                <span className="text-xs text-slate-500">The same AI driver network drives and parks ({v.modelVersion}).</span>
              </>
            )}
          </div>
        </Card>
      ) : (
        <Card>Waiting for {id}...</Card>
      )}

      <Card title="Pipeline - latest frame" subtitle="Sources → Validation → Features → AI model → Safety decision → Vehicle control → Event log, with the independent Path B">
        <PipelineView pipeline={v?.pipeline ?? null} pathB={!!v?.pathB} />
      </Card>

      <div className="grid gap-5 xl:grid-cols-3">
        <Card title="3D view & cockpit" subtitle="Live sensor picture, and below it what the controller commands: steering, pedals, gear, indicators, horn" className="xl:col-span-2" bodyClass="p-3">
          <Scene3D vehicleId={id} height={500} />
          <Cockpit vehicleId={id} />
        </Card>
        <div className="space-y-5">
          <Card title="AI driver outputs" subtitle="One network: steering, pedals, gear, lanes, what it detected">
            <AiDriverPanel vehicleId={id} />
          </Card>
          <Card title="Sensor health">{v && <SensorHealth v={v} />}</Card>
          <Card title="Model output" subtitle="The current model re-run in this browser">
            {v?.parking && v.parking.phase !== 'heading' && (
              <div className="mb-3 rounded-lg bg-sky-50 px-3 py-2 text-xs text-sky-900 ring-1 ring-sky-200">
                In the parking lot the same <b>AI driver {v.modelVersion}</b> steers, shifts and works the pedals. Below: the perception network's last road frame.
              </div>
            )}
            {v && <ModelOutput version={v.modelVersion} features={lastWithFeatures?.features} serverAction={lastWithFeatures?.ai_action} threshold={settings?.confidenceThreshold ?? 0.7} />}
          </Card>
        </div>
      </div>

      <Card title="Live charts - last 5 minutes" subtitle={`${series.length} events`}>
        <div className="grid gap-x-6 gap-y-4 md:grid-cols-2 xl:grid-cols-3">
          <div>
            <div className="mb-1 text-xs font-semibold text-slate-600">Speed (km/h)</div>
            <TimeLine data={series} dataKey="speed" color={SERIES[0]} unit=" km/h" domain={[0, 'auto']} />
          </div>
          <div>
            <div className="mb-1 text-xs font-semibold text-slate-600">Radar distance to nearest object in path (m)</div>
            <TimeLine data={series} dataKey="radar" color={SERIES[2]} unit=" m" domain={[0, 'auto']} />
          </div>
          <div>
            <div className="mb-1 text-xs font-semibold text-slate-600">Time-to-collision (s)</div>
            <TimeLine data={series} dataKey="ttc" color={SERIES[7]} unit=" s" domain={[0, 20]} refLine={settings?.pathBTtcS ?? 2} refLabel="Path B threshold" />
          </div>
          <div>
            <div className="mb-1 text-xs font-semibold text-slate-600">AI confidence</div>
            <TimeLine data={series} dataKey="conf" color={SERIES[6]} domain={[0, 1]} refLine={settings?.confidenceThreshold ?? 0.7} refLabel="threshold" digits={2} />
          </div>
          <div>
            <div className="mb-1 text-xs font-semibold text-slate-600">Sensor latency (ms)</div>
            <TimeLine data={series} dataKey="latency" color={SERIES[1]} unit=" ms" domain={[0, 'auto']} refLine={settings?.latencyBudgetMs ?? 100} refLabel="budget" digits={0} />
          </div>
        </div>
      </Card>

      <Card title={`Event feed - ${id}`}>
        <EventFeed events={vehicleFeed} fixedVehicle={id} height={380} />
      </Card>
    </div>
  );
}
