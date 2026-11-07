import { useEffect, useState } from 'react';
import { CLASS_PROPS, FLEET_IDS, OBJECT_CLASSES } from '../../../shared/constants';
import Cockpit from '../components/Cockpit';
import Scene3D from '../components/Scene3D';
import { Badge, Card, Field, inputCls, PermButton, Select, Slider, Tabs, Toggle, useCan } from '../components/ui';
import { api } from '../lib/api';
import { pushToast, useLive } from '../lib/store';

export default function Scenarios() {
  const settings = useLive((s) => s.settings);
  const notice = useLive((s) => s.scenarioNotice);
  const fleet = useLive((s) => s.fleet);
  const canRun = useCan('scenarios');
  const [vid, setVid] = useState('V001');
  const [seed, setSeed] = useState('');
  const [scenarios, setScenarios] = useState<any[]>([]);
  useEffect(() => {
    api('/scenarios').then(setScenarios).catch(() => {});
  }, []);
  const v = fleet.find((x) => x.id === vid);
  const env = settings?.environment;
  const sc = settings?.scenario;

  const patchEnv = async (body: any) => {
    try {
      await api('/environment', { method: 'PATCH', body });
    } catch (e: any) {
      pushToast({ severity: 'warning', title: 'Not possible', message: e.message });
    }
  };
  const run = async (id: string) => {
    try {
      const r = await api('/scenarios/start', { body: { id, vehicle: vid, seed: seed === '' ? null : Number(seed) } });
      pushToast({ severity: 'info', title: 'Scenario started', message: r.message });
    } catch (e: any) {
      pushToast({ severity: 'warning', title: 'Scenario not started', message: e.message });
    }
  };
  const random = async () => {
    const r = await api('/scenarios/random', { body: { vehicle: vid } });
    pushToast({ severity: 'info', title: 'Random encounter', message: r.message });
  };
  const reseed = async () => {
    if (seed === '') return pushToast({ severity: 'warning', title: 'Enter a seed', message: 'Type a number in the seed box first' });
    const r = await api('/scenarios/reseed', { body: { seed: Number(seed) } });
    pushToast({ severity: 'info', title: 'Worlds reseeded', message: r.message });
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Tabs value={vid} onChange={setVid} tabs={FLEET_IDS.map((x) => ({ value: x, label: x }))} />
        {notice && <Badge tone="blue">{notice}</Badge>}
      </div>
      <div className="grid gap-5 2xl:grid-cols-[1.5fr_1fr]">
        <Card title={`3D world - ${vid}`} subtitle={v ? `${v.street} · ${v.zone} · ${v.district}` : ''} bodyClass="p-3">
          <Scene3D vehicleId={vid} height={540} />
          <Cockpit vehicleId={vid} />
        </Card>
        <div className="space-y-5">
          <Card title="Scenario generator" subtitle="Scripted encounters are placed ahead of the selected vehicle (it is moved to a matching street)">
            <div className="mb-4 grid grid-cols-2 gap-3">
              <Field label="Difficulty" hint="Encounter rate and how late people / pets step out (always physically avoidable)">
                <Slider value={sc?.difficulty ?? 0.5} min={0} max={1} step={0.05} onChange={(d) => patchEnv({ scenario: { difficulty: d } })} format={(d) => `${Math.round(d * 100)}%`} />
              </Field>
              <Field label="Fixed random seed (optional)" hint="Same seed = same spawn positions. 900000-999999 are reserved for the held-out test suite.">
                <input className={inputCls} value={seed} onChange={(e) => setSeed(e.target.value.replace(/[^0-9]/g, ''))} placeholder="random" />
              </Field>
            </div>
            <div className="mb-4 flex flex-wrap items-center gap-3">
              <Toggle checked={sc?.randomEncounters ?? true} disabled={!canRun} onChange={(x) => patchEnv({ scenario: { randomEncounters: x } })} label="Random encounters" />
              <PermButton perm="scenarios" size="sm" variant="secondary" onClick={random}>
                Spawn random encounter now
              </PermButton>
              <PermButton perm="scenarios" size="sm" variant="secondary" onClick={reseed}>
                Recreate all worlds from seed
              </PermButton>
            </div>
            <div className="max-h-[430px] space-y-2 overflow-auto pr-1">
              {scenarios.map((s) => (
                <div key={s.id} className="flex items-start justify-between gap-3 rounded-xl border border-slate-200 px-3 py-2.5 hover:border-brand-300">
                  <div className="min-w-0">
                    <div className="text-sm font-semibold text-slate-900">{s.label}</div>
                    <div className="text-xs text-slate-500">{s.description}</div>
                    <div className="mt-1 flex flex-wrap gap-1">
                      <Badge>{s.zone}</Badge>
                      {s.light && s.light !== 'day' && <Badge tone="violet">{s.light}</Badge>}
                      {s.weather && s.weather !== 'clear' && <Badge tone="blue">{s.weather}</Badge>}
                    </div>
                  </div>
                  <PermButton perm="scenarios" size="sm" onClick={() => run(s.id)}>
                    Run on {vid}
                  </PermButton>
                </div>
              ))}
            </div>
          </Card>
          <Card title="Conditions" subtitle="Day/night, rain, fog and glare change sensor quality for the whole fleet">
            <div className="grid grid-cols-2 gap-3">
              <Field label="Light">
                <Select value={env?.light ?? 'auto'} onChange={(x) => patchEnv({ light: x })} options={[{ value: 'auto', label: 'Auto (day/night cycle)' }, 'day', 'night', 'glare']} className="w-full" />
              </Field>
              <Field label="Weather">
                <Select value={env?.weather ?? 'auto'} onChange={(x) => patchEnv({ weather: x })} options={[{ value: 'auto', label: 'Auto (random + advisories)' }, 'clear', 'rain', 'fog']} className="w-full" />
              </Field>
              <Field label="Simulated day length">
                <Slider value={env?.dayLengthMinutes ?? 20} min={4} max={60} onChange={(x) => patchEnv({ dayLengthMinutes: x })} format={(x) => `${x} min`} />
              </Field>
            </div>
          </Card>
        </div>
      </div>
      <Card title="Object classes and sensor realism" subtitle="Small objects return few LiDAR points and weak radar echoes; cameras miss more at night and in rain/fog; occluded objects are invisible until they appear">
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-5">
          {OBJECT_CLASSES.map((c) => {
            const p = CLASS_PROPS[c];
            return (
              <div key={c} className="flex items-center gap-3 rounded-xl border border-slate-200 px-3 py-2">
                <span className="h-3.5 w-3.5 shrink-0 rounded-full ring-2 ring-white" style={{ background: p.color, boxShadow: '0 0 0 1px #cbd5e1' }} />
                <div className="min-w-0 text-xs">
                  <div className="font-semibold text-slate-900">{p.label}</div>
                  <div className="text-slate-500">
                    LiDAR area {p.lidarArea} m² · radar {p.rcs} · camera ≤{p.camRange} m
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </Card>
    </div>
  );
}
