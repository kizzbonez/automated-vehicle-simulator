import { useMemo, useState } from 'react';
import { FLEET_IDS } from '../../../shared/constants';
import PipelineView from '../components/PipelineView';
import { Badge, Button, Card, DecisionBadge, PermButton, QualityBadge, Slider, Tabs, Toggle, cx, useCan } from '../components/ui';
import { api } from '../lib/api';
import { DIMENSION_LABEL, clock } from '../lib/format';
import { pushToast, useLive } from '../lib/store';

interface FaultDef {
  key: string;
  label: string;
  expect: string;
}

const GROUPS: { title: string; subtitle: string; faults: FaultDef[] }[] = [
  {
    title: 'Dependency 1 - sensors & timing',
    subtitle: 'Camera, LiDAR, latency and time synchronisation',
    faults: [
      { key: 'dirtyCamera', label: 'Dirty camera', expect: 'Camera health red · camera_status Degraded · DEGRADED decision · camera-degraded / drift alerts' },
      { key: 'lidarDropout', label: 'LiDAR dropout', expect: 'LiDAR red · DEGRADED (minimal-risk speed) · Path B falls back to radar' },
      { key: 'clockSkew', label: 'Clock skew between sensors', expect: 'Timeliness failures (quarantine) · Validation red · DEGRADED · pass-rate alert' },
    ],
  },
  {
    title: 'Dependency 2 - location, HD map & OTA',
    subtitle: 'GPS, map freshness and update delivery',
    faults: [
      { key: 'gpsDrift', label: 'GPS drift', expect: 'GPS health red (drift > limit) · marker jumps on the map · DEGRADED' },
      { key: 'outdatedMap', label: 'Outdated HD map', expect: 'Map health red · DEGRADED · map mismatch when meeting new roadworks' },
      { key: 'delayedMapUpdate', label: 'Delayed OTA map update', expect: 'Next map download stalls · "map update delayed" alert · drives on old map' },
      { key: 'tamperedUpdate', label: 'Tampered update (man-in-the-middle)', expect: 'Next OTA package to this vehicle fails SHA-256 check · rejected · critical alert' },
    ],
  },
  {
    title: 'Data errors in telemetry',
    subtitle: 'About 35% of records are corrupted while on',
    faults: [
      { key: 'injectBlanks', label: 'Blank fields', expect: 'Completeness → quarantine' },
      { key: 'injectOutOfRange', label: 'Out-of-range values', expect: 'Validity → reject (speed 250, lat 98.5, radar -4)' },
      { key: 'injectBadTimestamps', label: 'Wrong timestamp formats', expect: 'Validity → quarantine ("yesterday afternoon")' },
      { key: 'injectDuplicates', label: 'Duplicate events', expect: 'Uniqueness → duplicate dropped (reject)' },
      { key: 'injectUnknownVehicle', label: 'Unknown vehicle IDs', expect: 'Integrity → investigate (V999) · alert' },
      { key: 'injectUnknownClass', label: 'Unknown object class', expect: 'Consistency → investigate (flag for review)' },
    ],
  },
  {
    title: 'Safety paths & connectivity',
    subtitle: 'Prove what Path B does on its own',
    faults: [
      { key: 'aiModelOff', label: 'AI model OFF (no driver)', expect: 'The AI is the driver: with it off nothing steers or accelerates - the car brakes to a standstill and cannot drive (or park) until the AI is back' },
      { key: 'aiPerceptionOff', label: 'AI ignores hazards (worst case)', expect: 'The AI keeps driving but its perception silently reports "all clear": no slowing for people or pets · only Path B brakes · zero collisions expected' },
      { key: 'pathBOff', label: 'Disable Path B (demo only)', expect: 'Shows why the independent monitor exists: AI misses can now cause near misses / collisions' },
      { key: 'offline', label: 'Vehicle offline (comms loss)', expect: 'Vehicle-offline alert · grey marker · gap in event sequence when it returns' },
    ],
  },
];

export default function Faults() {
  const faults = useLive((s) => s.faults);
  const fleet = useLive((s) => s.fleet);
  const failures = useLive((s) => s.liveFailures);
  const alerts = useLive((s) => s.alerts);
  const allowed = useCan('faults');
  const [scope, setScope] = useState<string>('fleet');
  const current: Record<string, any> = scope === 'fleet' ? (faults?.fleet ?? {}) : (faults?.vehicles?.[scope] ?? {});
  const set = async (patch: Record<string, unknown>) => {
    try {
      const f = await api('/faults', { body: { scope, patch } });
      useLive.setState({ faults: f });
    } catch (e: any) {
      pushToast({ severity: 'warning', title: 'Not possible', message: e.message });
    }
  };
  const clear = async () => {
    const f = await api('/faults/clear', { body: {} });
    useLive.setState({ faults: f });
    pushToast({ severity: 'success', title: 'All faults cleared', message: 'Fleet back to normal' });
  };
  const vehicles = scope === 'fleet' ? fleet : fleet.filter((v) => v.id === scope);
  const focus = vehicles[0];
  const recentFails = useMemo(() => failures.filter((f) => scope === 'fleet' || f.vehicle_id === scope || f.event_id.startsWith(scope)).slice(0, 14), [failures, scope]);
  const recentAlerts = alerts.filter((a) => a.status === 'open').slice(0, 6);
  const activeCount = (sc: Record<string, any>) => Object.entries(sc).filter(([k, v]) => (k === 'sensorLatencyMs' ? Number(v) > 0 : v)).length;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Tabs
          value={scope}
          onChange={setScope}
          tabs={[
            { value: 'fleet', label: <span>Fleet-wide {activeCount(faults?.fleet ?? {}) ? <Badge tone="orange">{activeCount(faults?.fleet ?? {})}</Badge> : null}</span> },
            ...FLEET_IDS.map((id) => ({ value: id, label: <span>{id} {activeCount(faults?.vehicles?.[id] ?? {}) ? <Badge tone="orange">{activeCount(faults?.vehicles?.[id] ?? {})}</Badge> : null}</span> })),
          ]}
        />
        <PermButton perm="faults" variant="secondary" onClick={clear}>
          Clear all faults
        </PermButton>
      </div>

      <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_440px]">
        <div className="grid content-start gap-5 md:grid-cols-2">
          {GROUPS.map((g) => (
            <Card key={g.title} title={g.title} subtitle={g.subtitle}>
              <div className="space-y-3.5">
                {g.faults.map((f) => (
                  <div key={f.key} className={cx('rounded-xl p-2.5 transition', current[f.key] ? 'bg-orange-50 ring-1 ring-orange-200' : '')}>
                    <Toggle checked={!!current[f.key]} disabled={!allowed} onChange={(v) => set({ [f.key]: v })} label={f.label} description={<span>Expected: {f.expect}</span>} />
                  </div>
                ))}
                {g.title.startsWith('Dependency 1') && (
                  <div className={cx('rounded-xl p-2.5', Number(current.sensorLatencyMs) > 0 ? 'bg-orange-50 ring-1 ring-orange-200' : '')}>
                    <div className="text-sm font-medium text-slate-800">Extra sensor latency</div>
                    <div className="mb-1 text-xs text-slate-500">Expected: above the 100 ms budget → timeliness quarantine, Validation red, DEGRADED</div>
                    <Slider value={Number(current.sensorLatencyMs) || 0} min={0} max={500} step={10} onChange={(v) => set({ sensorLatencyMs: v })} format={(v) => `${v} ms`} />
                  </div>
                )}
              </div>
            </Card>
          ))}
        </div>

        <div className="space-y-5">
          <Card title="Live effect" subtitle={scope === 'fleet' ? 'All vehicles' : `Vehicle ${scope}`}>
            <div className="space-y-2">
              {vehicles.map((v) => (
                <div key={v.id} className="flex flex-wrap items-center gap-2 rounded-lg bg-slate-50 px-3 py-2 text-sm">
                  <b className="w-10">{v.id}</b>
                  {v.online ? <DecisionBadge decision={v.decision} /> : <Badge>OFFLINE</Badge>}
                  <span className="text-xs text-slate-600 tabular">{v.speedKmh.toFixed(0)} km/h</span>
                  <span className="min-w-0 flex-1 truncate text-xs text-slate-500" title={v.pipeline?.decision.detail}>
                    {v.pipeline?.decision.detail}
                  </span>
                </div>
              ))}
            </div>
            {focus && (
              <div className="mt-4">
                <div className="mb-2 text-xs font-semibold text-slate-600">Pipeline - {focus.id}</div>
                <PipelineView pipeline={focus.pipeline} pathB={focus.pathB} compact />
              </div>
            )}
          </Card>
          <Card title="Detections (quality gate)" subtitle="Newest failed live records">
            <div className="max-h-72 space-y-1.5 overflow-auto">
              {recentFails.map((f, i) => (
                <div key={i} className="flex items-start gap-2 text-xs">
                  <span className="w-16 shrink-0 text-slate-400 tabular">{clock(f.created_at)}</span>
                  <QualityBadge status={f.record_action} />
                  <span className="w-20 shrink-0 font-semibold text-slate-700">{DIMENSION_LABEL[f.dimension]}</span>
                  <span className="text-slate-600">{f.reason}</span>
                </div>
              ))}
              {!recentFails.length && <div className="text-sm text-slate-500">No failures - inject a data or timing fault to see detections here.</div>}
            </div>
          </Card>
          <Card title="Open alerts">
            <div className="space-y-1.5">
              {recentAlerts.map((a) => (
                <div key={a.id} className="flex items-start gap-2 text-xs">
                  <Badge tone={a.severity === 'critical' ? 'red' : a.severity === 'warning' ? 'amber' : 'blue'}>{a.severity}</Badge>
                  <span>
                    <b>{a.title}</b> <span className="text-slate-500">×{a.count}</span>
                    <br />
                    <span className="text-slate-600">{a.message}</span>
                  </span>
                </div>
              ))}
              {!recentAlerts.length && <div className="text-sm text-slate-500">No open alerts.</div>}
            </div>
          </Card>
          {!allowed && <Button disabled>Your role cannot inject faults</Button>}
        </div>
      </div>
    </div>
  );
}
