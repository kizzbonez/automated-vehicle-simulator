import { useEffect, useMemo, useState } from 'react';
import { FLEET_IDS } from '../../../shared/constants';
import type { Deployment } from '../../../shared/types';
import { Badge, Card, cx, Empty, Mono, PermButton, ProgressBar, SectionNote, Select, Table, Td, Th, useNow } from '../components/ui';
import { api } from '../lib/api';
import { dateTime, shortHash } from '../lib/format';
import { pushToast, useLive } from '../lib/store';

const V_TONE: Record<string, 'slate' | 'blue' | 'violet' | 'green' | 'red'> = { pending: 'slate', downloading: 'blue', verified: 'violet', installed: 'green', failed: 'red', rejected: 'red' };
const D_TONE: Record<string, 'amber' | 'blue' | 'green' | 'red' | 'slate'> = { in_progress: 'blue', soaking: 'amber', completed: 'green', failed: 'red', halted: 'red', rolled_back: 'slate' };

function DeploymentCard({ d }: { d: Deployment }) {
  const now = useNow(500);
  const stages = [...new Set(d.vehicles.map((v) => v.stage))].sort();
  const soakLeft = d.soak_until ? Math.max(0, Math.round((d.soak_until - now) / 1000)) : null;
  return (
    <div className={cx('rounded-xl border p-4', d.simulation ? 'border-red-200 bg-red-50/30' : 'border-slate-200')}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold text-slate-900">
            #{d.id} · {d.package_type === 'model' ? 'Model' : d.package_type === 'parking' ? 'Parking skill' : 'HD map'} {d.package_version}
          </span>
          <Badge tone={D_TONE[d.status] ?? 'slate'}>{d.status.replace('_', ' ')}</Badge>
          {d.is_rollback && <Badge tone="violet">authorised rollback</Badge>}
          {d.simulation && <Badge tone="red">simulation: {d.simulation}</Badge>}
        </div>
        <span className="text-xs text-slate-500">
          by {d.started_by} · {dateTime(d.started_at)}
        </span>
      </div>
      <div className="mt-1 text-xs text-slate-500">
        SHA-256 <Mono>{shortHash(d.package_hash)}</Mono> {d.notes && <>· {d.notes}</>}
      </div>
      {stages.length > 1 && (
        <div className="mt-3 flex items-center gap-2">
          {stages.map((s, i) => {
            const vs = d.vehicles.filter((v) => v.stage === s);
            const done = vs.every((v) => v.status === 'installed');
            const bad = vs.some((v) => v.status === 'failed' || v.status === 'rejected');
            const activeStage = d.stage === s && (d.status === 'in_progress' || d.status === 'soaking');
            return (
              <div key={s} className="flex flex-1 items-center gap-2">
                <div className={cx('flex-1 rounded-lg px-3 py-1.5 text-center text-xs font-semibold ring-1', bad ? 'bg-red-50 text-red-800 ring-red-200' : done ? 'bg-emerald-50 text-emerald-800 ring-emerald-200' : activeStage ? 'bg-blue-50 text-blue-800 ring-blue-200' : 'bg-slate-50 text-slate-500 ring-slate-200')}>
                  {['20%', '60%', '100%'][i] ?? `Stage ${i + 1}`} · {vs.map((v) => v.vehicle_id).join(', ')}
                </div>
                {i < stages.length - 1 && <span className="text-slate-300">→</span>}
              </div>
            );
          })}
        </div>
      )}
      {d.status === 'soaking' && soakLeft !== null && (
        <div className="mt-2 rounded-lg bg-amber-50 px-3 py-1.5 text-xs text-amber-900">
          Soaking: watching updated vehicles for new safety alerts · next stage in <b>{soakLeft}s</b>
        </div>
      )}
      <div className="mt-3 space-y-1.5">
        {d.vehicles.map((v) => (
          <div key={v.vehicle_id} className="grid grid-cols-[52px_92px_1fr] items-center gap-3 text-xs md:grid-cols-[52px_92px_160px_1fr]">
            <span className="font-semibold">{v.vehicle_id}</span>
            <Badge tone={V_TONE[v.status]}>{v.status}</Badge>
            <div className="hidden md:block">
              <ProgressBar value={v.progress} tone={v.status === 'failed' || v.status === 'rejected' ? 'crit' : v.status === 'installed' ? 'ok' : 'brand'} />
            </div>
            <span className={cx('truncate', v.status === 'rejected' || v.status === 'failed' ? 'font-semibold text-red-700' : 'text-slate-600')} title={v.message}>
              {v.message}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

export default function Ota() {
  const deployments = useLive((s) => s.deployments);
  const models = useLive((s) => s.models);
  const packages = useLive((s) => s.packages);
  const fleet = useLive((s) => s.fleet);
  const [maps, setMaps] = useState<any>(null);
  const [modelSel, setModelSel] = useState('');
  const [delayVehicle, setDelayVehicle] = useState('V003');
  useEffect(() => {
    api('/maps').then(setMaps).catch(() => {});
    api('/packages').then((p) => useLive.setState({ packages: p })).catch(() => {});
    api('/deployments').then((ds: Deployment[]) => useLive.setState((s) => ({ deployments: { ...Object.fromEntries(ds.map((d) => [d.id, d])), ...s.deployments } }))).catch(() => {});
  }, [packages.length]);
  const list = useMemo(() => Object.values(deployments).sort((a, b) => b.id - a.id), [deployments]);
  const approved = models.filter((m) => m.status === 'approved');
  const prod = models.find((m) => m.status === 'deployed');
  const pick = modelSel || approved[0]?.version || '';

  const act = async (fn: () => Promise<any>, ok: string) => {
    try {
      const r = await fn();
      pushToast({ severity: 'info', title: ok, message: r?.message ?? (r?.id ? `Deployment #${r.id}` : '') });
    } catch (e: any) {
      pushToast({ severity: 'warning', title: 'Not possible', message: e.message });
    }
  };

  return (
    <div className="space-y-5">
      <div className="grid gap-5 xl:grid-cols-3">
        <Card title="Deploy a model" subtitle="Only approved models can be deployed. Staged: 20% → 60% → 100%.">
          <div className="space-y-3">
            <div className="text-sm">
              Production: <b>{prod?.version ?? '-'}</b>
            </div>
            {approved.length ? (
              <div className="flex gap-2">
                <Select value={pick} onChange={setModelSel} options={approved.map((m) => ({ value: m.version, label: `${m.version} (approved by ${m.approved_by})` }))} className="flex-1" />
                <PermButton perm="deploy" onClick={() => act(() => api('/deployments', { body: { type: 'model', version: pick } }), `Rollout of ${pick} started`)}>
                  Deploy
                </PermButton>
              </div>
            ) : (
              <div className="rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600">No approved model waiting. Approve a candidate on the Evaluation & Registry page (or approve with "start rollout now").</div>
            )}
            <PermButton perm="deploy" variant="danger" onClick={() => act(() => api('/rollback', { body: {} }), 'Rollback started')}>
              ↺ One-click rollback
            </PermButton>
            <p className="text-xs text-slate-500">Rollback re-deploys the previous production model as a signed, authorised rollback package (also halts a rollout in progress).</p>
          </div>
        </Card>
        <Card title="HD map updates" subtitle="Published by the cloud map service, signed and deployed over the air">
          <div className="space-y-2 text-sm">
            <div>
              Latest map: <b>{maps?.latest ?? '-'}</b>
            </div>
            <div className="max-h-40 space-y-1 overflow-auto text-xs">
              {[...(maps?.versions ?? [])].reverse().map((m: any) => (
                <div key={m.version} className="flex justify-between gap-2 rounded bg-slate-50 px-2 py-1">
                  <span className="font-mono">{m.version}</span>
                  <span className="truncate text-slate-500">{m.notes}</span>
                </div>
              ))}
            </div>
            <PermButton perm="deploy" variant="secondary" size="sm" onClick={() => act(() => api('/deployments', { body: { type: 'map' } }), 'Map deployment started')}>
              Re-deploy latest map
            </PermButton>
          </div>
        </Card>
        <Card title="Attack & failure simulations" subtitle="For the class demo">
          <div className="space-y-3">
            <PermButton perm="deploy" variant="danger" onClick={() => act(() => api('/deployments/simulate-tamper', { body: {} }), 'Tampered package sent to all vehicles')}>
              Simulate tampered package
            </PermButton>
            <p className="text-xs text-slate-500">The payload is modified after signing. Every vehicle recomputes the SHA-256, finds a mismatch and refuses to install.</p>
            <PermButton perm="deploy" variant="secondary" onClick={() => act(() => api('/deployments/simulate-downgrade', { body: {} }), 'Downgrade package sent')}>
              Simulate downgrade attack
            </PermButton>
            <div className="flex items-center gap-2">
              <Select value={delayVehicle} onChange={setDelayVehicle} options={FLEET_IDS} />
              <PermButton perm="deploy" variant="warn" onClick={() => act(() => api('/deployments/simulate-delayed-map', { body: { vehicle: delayVehicle } }), 'Delayed map update')}>
                Simulate delayed map update
              </PermButton>
            </div>
          </div>
        </Card>
      </div>

      <Card title="Rollouts" subtitle="Live per-vehicle status: pending → downloading → verified (signature + SHA-256 + version) → installed">
        {list.length ? (
          <div className="space-y-3">
            {list.slice(0, 12).map((d) => (
              <DeploymentCard key={d.id} d={d} />
            ))}
          </div>
        ) : (
          <Empty>No deployments yet.</Empty>
        )}
      </Card>

      <div className="grid gap-5 xl:grid-cols-2">
        <Card title="Installed versions per vehicle">
          <Table>
            <thead>
              <tr>
                <Th>Vehicle</Th>
                <Th>Model</Th>
                <Th>HD map</Th>
                <Th>Notes</Th>
              </tr>
            </thead>
            <tbody>
              {fleet.map((v) => (
                <tr key={v.id}>
                  <Td className="font-semibold">{v.id}</Td>
                  <Td>
                    <Badge tone="brand">{v.modelVersion}</Badge>
                  </Td>
                  <Td className="font-mono text-xs">{v.mapVersion}</Td>
                  <Td className="text-xs text-slate-500">
                    {v.canary && 'canary · '}
                    {v.faults.filter((f) => /map|Tampered|offline/i.test(f)).join(', ')}
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Card>
        <Card title="Signed packages" subtitle={`Ed25519 signing key fingerprint ${(window as any).__bootstrap?.publicKey ?? ''}`}>
          <Table maxHeight={320}>
            <thead>
              <tr>
                <Th>#</Th>
                <Th>Type</Th>
                <Th>Version</Th>
                <Th>SHA-256</Th>
                <Th>Signature</Th>
                <Th>Created</Th>
              </tr>
            </thead>
            <tbody>
              {packages.map((p) => (
                <tr key={p.id}>
                  <Td>{p.id}</Td>
                  <Td>{p.type}</Td>
                  <Td className="font-semibold">{p.version}</Td>
                  <Td>
                    <Mono className="text-slate-500">{shortHash(p.sha256)}</Mono>
                  </Td>
                  <Td>
                    <Mono className="text-slate-500">{p.signature.slice(0, 14)}...</Mono>
                  </Td>
                  <Td className="text-xs whitespace-nowrap">{dateTime(p.created_at)}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Card>
      </div>
      <SectionNote>
        Each stage only continues if no new safety alerts appear on the updated vehicles during the soak window (collision, or Path B interventions clearly above the not-yet-updated vehicles). Otherwise the rollout halts and, with auto-rollback on, the previous model is restored automatically.
      </SectionNote>
    </div>
  );
}
