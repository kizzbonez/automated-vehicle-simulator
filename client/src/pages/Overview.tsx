import { Link } from 'react-router-dom';
import EventFeed from '../components/EventFeed';
import FleetMap from '../components/FleetMap';
import { Badge, Card, DecisionBadge, Kpi, cx } from '../components/ui';
import { clock } from '../lib/format';
import { useLive } from '../lib/store';

export default function Overview() {
  const fleet = useLive((s) => s.fleet);
  const eps = useLive((s) => s.eps);
  const metrics = useLive((s) => s.metrics);
  const models = useLive((s) => s.models);
  const alerts = useLive((s) => s.alerts);
  const events = useLive((s) => s.events);
  const cloud = useLive((s) => s.cloud);
  const online = fleet.filter((v) => v.online).length;
  const prod = models.find((m) => m.status === 'deployed');
  const versions = [...new Set(fleet.map((v) => v.modelVersion))];
  const openAlerts = alerts.filter((a) => a.status === 'open');
  const critical = openAlerts.filter((a) => a.severity === 'critical').length;
  const passRate = metrics?.passRate?.rate as number | undefined;
  const conf = metrics?.avgConfidence as number | null | undefined;

  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-7">
        <Kpi label="Vehicles online" value={`${online} / ${fleet.length || 5}`} tone={online === fleet.length ? 'ok' : 'crit'} icon="⛟" sub={online === fleet.length ? 'All vehicles reporting' : `${fleet.length - online} offline`} />
        <Kpi label="Events / second" value={eps.toFixed(1)} tone="brand" icon="⇅" sub="Live WebSocket stream" />
        <Kpi label="Passing quality gate" value={passRate === undefined ? '-' : `${passRate.toFixed(1)}%`} tone={passRate === undefined || passRate >= 95 ? 'ok' : 'warn'} icon="✓" sub="Live events, last 60 s" />
        <Kpi label="Current model" value={prod?.version ?? '-'} tone="brand" icon="◈" sub={versions.length > 1 ? `Rollout in progress: ${versions.join(', ')}` : `On all vehicles`} />
        <Kpi label="Active alerts" value={openAlerts.length} tone={critical ? 'crit' : openAlerts.length ? 'warn' : 'ok'} icon="!" sub={critical ? `${critical} critical` : 'Open, not yet acknowledged'} />
        <Kpi label="Path B interventions today" value={metrics?.totals?.today?.pathB ?? 0} tone="warn" icon="B" sub="Independent Safety Monitor braked" />
        <Kpi label="Average AI confidence" value={conf == null ? '-' : conf.toFixed(2)} tone={conf == null || conf >= 0.7 ? 'ok' : 'warn'} icon="◔" sub="Last 60 s (threshold 0.70)" />
      </div>

      <div className="grid gap-5 xl:grid-cols-3">
        <Card title="Live fleet map" subtitle="Metro Manila operating area · marker colour = safety decision · click a vehicle for details" className="xl:col-span-2" bodyClass="p-3">
          <FleetMap vehicles={fleet} height={540} />
        </Card>
        <Card title="Vehicles" subtitle="Decision, speed and active faults" bodyClass="p-3">
          <div className="space-y-2">
            {fleet.map((v) => (
              <Link key={v.id} to={`/vehicles/${v.id}`} className={cx('block rounded-xl border px-3 py-2.5 transition hover:border-brand-300 hover:bg-brand-50/30', v.online ? 'border-slate-200' : 'border-slate-200 bg-slate-50 opacity-70')}>
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="font-bold text-slate-900">{v.id}</span>
                    <span className="text-xs text-slate-500">{v.district}</span>
                  </div>
                  {v.online ? <DecisionBadge decision={v.decision} /> : <Badge tone="slate">OFFLINE</Badge>}
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-600">
                  <span className="font-semibold text-slate-800 tabular">{v.speedKmh.toFixed(0)} km/h</span>
                  <span>{v.street}</span>
                  <span className="text-slate-400">·</span>
                  <span>{v.zone}</span>
                  <span className="text-slate-400">·</span>
                  <span>
                    {v.env.light === 'night' ? '☾ night' : v.env.light === 'glare' ? '☀ glare' : '☀ day'}
                    {v.env.weather !== 'clear' ? `, ${v.env.weather}` : ''}
                  </span>
                </div>
                <div className="mt-1.5 flex flex-wrap gap-1">
                  <Badge tone="brand">model {v.modelVersion}</Badge>
                  {v.canary && <Badge tone="violet">canary</Badge>}
                  {v.pathB && <Badge tone="red">Path B braking</Badge>}
                  {v.scenario && <Badge tone="blue">{v.scenario}</Badge>}
                  {v.faults.map((f) => (
                    <Badge key={f} tone="orange">
                      ⚡ {f}
                    </Badge>
                  ))}
                </div>
              </Link>
            ))}
          </div>
        </Card>
      </div>

      <div className="grid gap-5 xl:grid-cols-3">
        <Card title="Live event feed" subtitle="Every telemetry event after the data-quality gate" className="xl:col-span-2">
          <EventFeed events={events} />
        </Card>
        <Card title="Cloud & OTA messages" subtitle="Map updates, traffic and weather advisories">
          <div className="max-h-[520px] space-y-2 overflow-auto">
            {cloud.map((m, i) => (
              <div key={i} className="rounded-lg border border-slate-100 px-3 py-2">
                <div className="flex items-center justify-between">
                  <Badge tone={m.kind === 'map' ? 'brand' : m.kind === 'weather' ? 'blue' : m.kind === 'traffic' ? 'amber' : 'slate'}>{m.kind}</Badge>
                  <span className="text-[11px] text-slate-400">{clock(m.at)}</span>
                </div>
                <div className="mt-1 text-sm text-slate-700">{m.text}</div>
              </div>
            ))}
            {!cloud.length && <div className="text-sm text-slate-500">No messages yet.</div>}
          </div>

        </Card>
      </div>
    </div>
  );
}
