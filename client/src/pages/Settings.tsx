import { useEffect, useRef, useState } from 'react';
import { FLEET_IDS } from '../../../shared/constants';
import type { Settings } from '../../../shared/settings';
import { Card, Field, inputCls, PermButton, SectionNote, Select, Toggle, useCan } from '../components/ui';
import { api, downloadFile } from '../lib/api';
import { pushToast, useLive } from '../lib/store';

function Num({ label, value, onChange, step = 1, hint, disabled }: { label: string; value: number; onChange: (v: number) => void; step?: number; hint?: string; disabled?: boolean }) {
  return (
    <Field label={label} hint={hint}>
      <input type="number" step={step} disabled={disabled} className={inputCls} value={value} onChange={(e) => onChange(Number(e.target.value))} />
    </Field>
  );
}

export default function SettingsPage() {
  const saved = useLive((s) => s.settings);
  const canEdit = useCan('settings.edit');
  const canBundle = useCan('bundle');
  const [s, setS] = useState<Settings | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (saved && !s) setS(structuredClone(saved));
  }, [saved, s]);
  if (!s) return <div className="text-sm text-slate-500">Loading...</div>;
  const up = (patch: Partial<Settings>) => setS({ ...s, ...patch });
  const st = (patch: Partial<Settings['selfTraining']>) => setS({ ...s, selfTraining: { ...s.selfTraining, ...patch } });
  const save = async () => {
    try {
      const r = await api('/settings', { method: 'PUT', body: s });
      setS(structuredClone(r));
      pushToast({ severity: 'success', title: 'Settings saved', message: 'Applied immediately to the live fleet' });
    } catch (e: any) {
      pushToast({ severity: 'warning', title: 'Not saved', message: e.message });
    }
  };
  const importBundle = async (f: File) => {
    try {
      const json = JSON.parse(await f.text());
      const r = await api('/import-bundle', { body: json });
      pushToast({ severity: 'success', title: 'Bundle imported', message: `${r.models} models, settings ${r.settings ? 'restored' : 'unchanged'}` });
    } catch (e: any) {
      pushToast({ severity: 'warning', title: 'Import failed', message: e.message });
    }
  };
  const d = !canEdit;
  return (
    <div className="space-y-5">
      {!canEdit && <SectionNote>Only the <b>ML Engineer / Safety Reviewer</b> role can change settings. Values are shown read-only.</SectionNote>}
      <div className="grid gap-5 xl:grid-cols-2">
        <Card title="Safety decision & Path B" actions={<PermButton perm="settings.edit" size="sm" onClick={save}>Save all</PermButton>}>
          <div className="grid grid-cols-2 gap-3">
            <Num disabled={d} label="Confidence threshold (safe to proceed)" step={0.01} value={s.confidenceThreshold} onChange={(v) => up({ confidenceThreshold: v })} />
            <Num disabled={d} label="Path B: brake if TTC below (s)" step={0.1} value={s.pathBTtcS} onChange={(v) => up({ pathBTtcS: v })} />
            <Num disabled={d} label="Low collision risk: TTC above (s)" step={0.1} value={s.lowRiskTtcS} onChange={(v) => up({ lowRiskTtcS: v })} />
            <Num disabled={d} label="DEGRADED speed cap (km/h)" value={s.degradedSpeedKmh} onChange={(v) => up({ degradedSpeedKmh: v })} />
            <Num disabled={d} label="GPS drift limit (m)" step={0.5} value={s.gpsDriftLimitM} onChange={(v) => up({ gpsDriftLimitM: v })} />
          </div>
        </Card>
        <Card title="Driving">
          <Toggle disabled={d} checked={s.driving.codeAssist} onChange={(v) => up({ driving: { ...s.driving, codeAssist: v } })} label="Code assist driving" />
          <p className="mt-2 text-xs text-slate-500">
            <b>On:</b> rule-based code steers and works the pedals (lanes, traffic lights, following distance, turns, parking). The AI perception model still decides proceed / slow / brake for hazards, and Path B still overrides. With AI model OFF the car keeps driving slowly on code.
            <br />
            <b>Off:</b> the AI driver network drives everything. With AI model OFF nothing drives the car. Training and the evaluation gate always test the AI driver, whichever you pick.
          </p>
        </Card>
        <Card title="Data quality & timeliness (Dependency 1)">
          <div className="grid grid-cols-2 gap-3">
            <Num disabled={d} label="Latency budget (ms)" value={s.latencyBudgetMs} onChange={(v) => up({ latencyBudgetMs: v })} />
            <Num disabled={d} label="Clock skew budget (ms)" value={s.clockSkewBudgetMs} onChange={(v) => up({ clockSkewBudgetMs: v })} />
            <Num disabled={d} label="Pass-rate alert below (%)" value={s.qualityPassRateMin} onChange={(v) => up({ qualityPassRateMin: v })} />
            <Num disabled={d} label="Camera degraded alert above (%)" value={s.cameraDegradedMaxPct} onChange={(v) => up({ cameraDegradedMaxPct: v })} />
            <Num disabled={d} label="Drift threshold (PSI)" step={0.05} value={s.driftThreshold} onChange={(v) => up({ driftThreshold: v })} />
            <Num disabled={d} label="Vehicle offline after (s)" value={s.offlineAfterS} onChange={(v) => up({ offlineAfterS: v })} />
          </div>
        </Card>
        <Card title="Evaluation gate & OTA">
          <div className="grid grid-cols-2 gap-3">
            <Num disabled={d} label="Gate tolerance for rate metrics" step={0.005} value={s.gateTolerance} onChange={(v) => up({ gateTolerance: v })} hint="0.02 = 2 percentage points; collisions always must be 0" />
            <Num disabled={d} label="OTA soak time per stage (s)" value={s.otaSoakSeconds} onChange={(v) => up({ otaSoakSeconds: v })} hint="The 'N minutes' between stages (short for class demos)" />
          </div>
          <div className="mt-3 space-y-2">
            <Toggle disabled={d} checked={s.otaAutoRollback} onChange={(v) => up({ otaAutoRollback: v })} label="Automatic rollback on a safety alert during a rollout" />
            <Toggle disabled={d} checked={s.autoDeployMaps} onChange={(v) => up({ autoDeployMaps: v })} label="Auto-deploy signed HD map updates from the cloud" />
          </div>
        </Card>
        <Card title="Self-training loop">
          <div className="mb-3">
            <Toggle disabled={d} checked={s.selfTraining.enabled} onChange={(v) => st({ enabled: v })} label="Autonomous self-training enabled" />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <Num disabled={d} label="Trigger: N new hard cases" value={s.selfTraining.hardCaseTrigger} onChange={(v) => st({ hardCaseTrigger: v })} />
            <Num disabled={d} label="Recall target (children / pets)" step={0.01} value={s.selfTraining.recallTarget} onChange={(v) => st({ recallTarget: v })} />
            <Num disabled={d} label="Scheduled every (min)" value={s.selfTraining.scheduleMinutes} onChange={(v) => st({ scheduleMinutes: v })} />
            <Num disabled={d} label="Min minutes between runs" value={s.selfTraining.minMinutesBetweenRuns} onChange={(v) => st({ minMinutesBetweenRuns: v })} />
            <Num disabled={d} label="Epochs" value={s.selfTraining.epochs} onChange={(v) => st({ epochs: v })} />
            <Num disabled={d} label="Oversample factor" value={s.selfTraining.oversampleFactor} onChange={(v) => st({ oversampleFactor: v })} />
            <Num disabled={d} label="Shadow mode duration (s)" value={s.selfTraining.shadowSeconds} onChange={(v) => st({ shadowSeconds: v })} />
            <Num disabled={d} label="Canary duration (s)" value={s.selfTraining.canarySeconds} onChange={(v) => st({ canarySeconds: v })} />
            <Field label="Canary vehicle">
              <Select value={s.selfTraining.canaryVehicle} onChange={(v) => st({ canaryVehicle: v })} options={FLEET_IDS} className="w-full" />
            </Field>
          </div>
          <div className="mt-3 space-y-2">
            <Toggle disabled={d} checked={s.selfTraining.driftTrigger} onChange={(v) => st({ driftTrigger: v })} label="Trigger on drift above threshold" />
            <Toggle disabled={d} checked={s.selfTraining.recallTrigger} onChange={(v) => st({ recallTrigger: v })} label="Trigger when children / pets recall is below target" />
            <Toggle disabled={d} checked={s.selfTraining.pathBRateTrigger} onChange={(v) => st({ pathBRateTrigger: v })} label="Trigger when the Path B intervention rate is rising" />
          </div>
        </Card>
      </div>
      <Card title="Export / import" subtitle="JSON bundle with model weights, the registry, HD map versions and settings">
        <div className="flex flex-wrap gap-2">
          <PermButton perm="bundle" variant="secondary" onClick={() => downloadFile('/export-bundle', `av-platform-bundle-${new Date().toISOString().slice(0, 10)}.json`).catch((e) => pushToast({ severity: 'warning', title: 'Export failed', message: e.message }))}>
            ⇩ Export bundle
          </PermButton>
          <input ref={fileRef} type="file" accept="application/json,.json" className="hidden" onChange={(e) => e.target.files?.[0] && importBundle(e.target.files[0])} />
          <PermButton perm="bundle" variant="secondary" disabled={!canBundle} onClick={() => fileRef.current?.click()}>
            ⇪ Import bundle...
          </PermButton>
        </div>
        <p className="mt-2 text-xs text-slate-500">Everything is also persisted in SQLite (data/av_platform.sqlite) and survives server restarts.</p>
      </Card>
    </div>
  );
}
