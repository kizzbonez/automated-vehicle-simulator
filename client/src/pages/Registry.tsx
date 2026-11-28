import { Fragment, useEffect, useMemo, useState } from 'react';
import { SCENARIOS_LABELS } from './scenarioLabels';
import type { GateCheck, ModelInfo } from '../../../shared/types';
import { Badge, Button, Card, cx, Empty, Field, inputCls, Mono, Modal, PermButton, Select, Table, Td, Th, Toggle, useCan } from '../components/ui';
import { api } from '../lib/api';
import { dateTime, shortHash } from '../lib/format';
import { pushToast, useLive } from '../lib/store';

const STATUS_TONE: Record<string, 'green' | 'amber' | 'red' | 'slate' | 'blue' | 'violet'> = {
  deployed: 'green',
  approved: 'blue',
  candidate: 'amber',
  rejected: 'red',
  rolled_back: 'red',
  superseded: 'slate',
};

const fmt = (c: GateCheck, v: number | null) => (v === null ? '-' : c.metric.startsWith('Recall') || c.metric.toLowerCase().includes('rate') || c.metric.startsWith('Accuracy') ? `${(v * 100).toFixed(1)}%` : String(v));

export function useApprove() {
  const user = useLive((s) => s.user)!;
  const [target, setTarget] = useState<ModelInfo | null>(null);
  const reviewer = user.name;
  const canDeploy = useCan('deploy');
  const [deployWanted, setDeploy] = useState(true);
  const deploy = deployWanted && canDeploy;
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (!target) return;
    setBusy(true);
    try {
      const r = await api(`/models/${target.version}/approve`, { body: { deploy } });
      pushToast({ severity: 'success', title: `${target.version} approved by ${reviewer}`, message: r.deploymentId ? `Staged OTA rollout #${r.deploymentId} started (20% → 60% → 100%)` : 'Deploy it from the OTA page' });
      setTarget(null);
    } catch (e: any) {
      pushToast({ severity: 'warning', title: 'Approval refused', message: e.message });
    } finally {
      setBusy(false);
    }
  };
  const modal = (
    <Modal
      open={!!target}
      onClose={() => setTarget(null)}
      title={`Approve ${target?.version} for fleet rollout`}
      footer={
        <>
          <Button variant="secondary" onClick={() => setTarget(null)}>
            Cancel
          </Button>
          <Button disabled={busy || reviewer.trim().length < 2} onClick={submit}>
            Approve as {reviewer || '...'}
          </Button>
        </>
      }
    >
      <div className="space-y-3 text-sm">
        <p className="text-slate-600">You confirm that you reviewed the evaluation gate{target?.shadow ? ', the shadow-mode comparison' : ''}{target?.canary ? ' and the simulation canary' : ''}. Your name is stored in the registry and the audit log.</p>
        {target?.gate && <div className={cx('rounded-lg px-3 py-2', target.gate.pass ? 'bg-emerald-50 text-emerald-900' : 'bg-red-50 text-red-900')}>Gate {target.gate.pass ? 'PASS' : 'FAIL'}: {target.gate.reasons[0]}</div>}
        <Field label="Safety Reviewer">
          <div className="rounded-lg bg-slate-50 px-3 py-1.5 text-sm text-slate-700">{reviewer} (your account)</div>
        </Field>
        <Toggle checked={deploy} disabled={!canDeploy} onChange={setDeploy} label="Start the staged OTA rollout now" description={canDeploy ? '20% → 60% → 100% of the fleet, each stage only if no new safety alerts' : 'Needs the "Deploy OTA updates" permission; someone who has it can deploy from the OTA page.'} />
      </div>
    </Modal>
  );
  return { open: setTarget, modal };
}

export function GateTable({ m }: { m: ModelInfo }) {
  if (!m.gate) return <Empty>Not evaluated yet.</Empty>;
  return (
    <div className="space-y-3">
      <div className={cx('flex items-start gap-3 rounded-xl px-4 py-3', m.gate.pass ? 'bg-emerald-50 text-emerald-900 ring-1 ring-emerald-200' : 'bg-red-50 text-red-900 ring-1 ring-red-200')}>
        <span className="text-2xl font-black">{m.gate.pass ? 'PASS' : 'FAIL'}</span>
        <div className="text-sm">
          <div className="font-semibold">{m.gate.pass ? 'Eligible for approval and deployment' : 'Automatically rejected - cannot be deployed'}</div>
          <ul className="mt-0.5 list-disc pl-5">
            {m.gate.reasons.map((r, i) => (
              <li key={i}>{r}</li>
            ))}
          </ul>
        </div>
      </div>
      <Table>
        <thead>
          <tr>
            <Th>Metric</Th>
            <Th className="text-right">Candidate {m.version}</Th>
            <Th className="text-right">Production {m.gate.comparedTo ?? ''}</Th>
            <Th>Rule</Th>
            <Th>Result</Th>
          </tr>
        </thead>
        <tbody className="tabular">
          {m.gate.checks.map((c) => (
            <tr key={c.metric} className={!c.pass ? 'bg-red-50/60' : ''}>
              <Td className={c.gated ? 'font-medium text-slate-900' : 'text-slate-500'}>{c.metric}</Td>
              <Td className="text-right font-semibold">{fmt(c, c.candidate)}</Td>
              <Td className="text-right">{fmt(c, c.production)}</Td>
              <Td className="text-xs text-slate-500">{c.rule}</Td>
              <Td>{!c.gated ? <Badge>info</Badge> : c.pass ? <Badge tone="green">✓ pass</Badge> : <Badge tone="red">✕ fail</Badge>}</Td>
            </tr>
          ))}
        </tbody>
      </Table>
    </div>
  );
}

export default function Registry() {
  const models = useLive((s) => s.models);
  const stage = useLive((s) => s.selftrain?.stage);
  const loopCandidate = useLive((s) => s.selftrain?.candidateVersion);
  const [sel, setSel] = useState<string>('');
  const [expanded, setExpanded] = useState<string | null>(null);
  const { open, modal } = useApprove();
  useEffect(() => {
    api('/models').then((m) => useLive.setState({ models: m })).catch(() => {});
  }, []);
  const evaluated = models.filter((m) => m.gate);
  const current = useMemo(() => models.find((m) => m.version === sel) ?? evaluated.find((m) => m.status !== 'deployed' || evaluated.length === 1) ?? evaluated[0], [models, sel, evaluated]);

  return (
    <div className="space-y-5">
      <Card
        title="Evaluation gate"
        subtitle="Candidate vs production on the SAME fixed held-out test set and scenario suite. Promotion rule: zero collisions and no worse on any safety metric."
        actions={
          <>
            <Select value={current?.version ?? ''} onChange={setSel} options={evaluated.map((m) => ({ value: m.version, label: `${m.version} (${m.status})` }))} />
            {current && (
              <PermButton perm="models.approve" disabled={current.status !== 'candidate' || !current.gate?.pass || (current.version === loopCandidate && (stage === 'shadow' || stage === 'canary'))} onClick={() => open(current)}>
                Approve (named reviewer)
              </PermButton>
            )}
          </>
        }
      >
        {current ? (
          <div className="space-y-5">
            {current.version === loopCandidate && stage === 'awaiting_approval' && <div className="rounded-xl bg-amber-50 px-4 py-3 text-sm font-semibold text-amber-900 ring-1 ring-amber-200">⧗ Awaiting approval: the self-training loop finished shadow mode and the simulation canary for {current.version}.</div>}
            <GateTable m={current} />
            {current.eval && (
              <div>
                <div className="mb-2 text-sm font-semibold text-slate-800">Held-out scenario suite (closed loop, Path B active)</div>
                <Table maxHeight={360}>
                  <thead>
                    <tr>
                      <Th>Scenario</Th>
                      <Th>Seed</Th>
                      <Th>Collision</Th>
                      <Th className="text-right">Near misses</Th>
                      <Th className="text-right">Emergency brakes</Th>
                      <Th className="text-right">Path B</Th>
                      <Th>AI reacted before Path B</Th>
                      <Th className="text-right">Min gap (m)</Th>
                    </tr>
                  </thead>
                  <tbody className="tabular">
                    {current.eval.suite.perScenario.map((r) => (
                      <tr key={r.scenario + r.seed}>
                        <Td>{SCENARIOS_LABELS[r.scenario] ?? r.scenario}</Td>
                        <Td className="text-xs text-slate-500">{r.seed}</Td>
                        <Td>{r.collision ? <Badge tone="red">✕ {r.collisionClass}</Badge> : <Badge tone="green">none</Badge>}</Td>
                        <Td className="text-right">{r.nearMisses}</Td>
                        <Td className="text-right">{r.emergencyBrakes}</Td>
                        <Td className={`text-right ${r.pathBInterventions ? 'font-semibold text-red-700' : ''}`}>{r.pathBInterventions}</Td>
                        <Td>{r.aiResponded ? '✓ yes' : <span className="text-red-700">✕ no</span>}</Td>
                        <Td className="text-right">{r.minGapM >= 0 ? r.minGapM.toFixed(1) : '-'}</Td>
                      </tr>
                    ))}
                  </tbody>
                </Table>
              </div>
            )}
          </div>
        ) : (
          <Empty>No evaluated models yet.</Empty>
        )}
      </Card>

      <Card title="Model registry" subtitle="Every version with its data, metrics, SHA-256 hash, status and approver. Click a row for full lineage.">
        <Table>
          <thead>
            <tr>
              <Th>Version</Th>
              <Th>Created</Th>
              <Th>Status</Th>
              <Th className="text-right">Training size</Th>
              <Th className="text-right">Accuracy</Th>
              <Th className="text-right">Child</Th>
              <Th className="text-right">Dog</Th>
              <Th className="text-right">Cat</Th>
              <Th className="text-right">Path B (suite)</Th>
              <Th>SHA-256</Th>
              <Th>Approver</Th>
              <Th />
            </tr>
          </thead>
          <tbody className="tabular">
            {models.map((m) => {
              const r = m.eval?.testSet.perClassRecall ?? {};
              const p = (k: string) => (r[k] ? `${(r[k].recall * 100).toFixed(0)}%` : '-');
              return (
                <Fragment key={m.version}>
                  <tr className="cursor-pointer hover:bg-slate-50" onClick={() => setExpanded(expanded === m.version ? null : m.version)}>
                    <Td className="font-semibold">{m.version}</Td>
                    <Td className="text-xs whitespace-nowrap">{dateTime(m.created_at)}</Td>
                    <Td>
                      <Badge tone={STATUS_TONE[m.status] ?? 'slate'}>{m.status.replace('_', ' ')}</Badge>
                      {m.stage && !['deployed', 'rejected', 'rolled_back', 'superseded', m.status].includes(m.stage) && <div className="mt-0.5 text-[11px] text-slate-500">{m.stage.replace('_', ' ')}</div>}
                    </Td>
                    <Td className="text-right">{m.train_size.toLocaleString()}</Td>
                    <Td className="text-right">{m.eval ? `${(m.eval.testSet.accuracy * 100).toFixed(1)}%` : '-'}</Td>
                    <Td className="text-right">{p('pedestrian_child')}</Td>
                    <Td className="text-right">{p('dog')}</Td>
                    <Td className="text-right">{p('cat')}</Td>
                    <Td className="text-right">{m.eval?.suite.pathBInterventions ?? '-'}</Td>
                    <Td>
                      <Mono className="text-slate-500">{shortHash(m.sha256)}</Mono>
                    </Td>
                    <Td className="text-xs">{m.approved_by ? `${m.approved_by}` : '-'}</Td>
                    <Td className="text-right" >
                      <span onClick={(e) => e.stopPropagation()}>
                        <PermButton perm="models.approve" size="sm" variant="secondary" disabled={m.status !== 'candidate' || !m.gate?.pass} onClick={() => open(m)}>
                          Approve
                        </PermButton>
                      </span>
                    </Td>
                  </tr>
                  {expanded === m.version && (
                    <tr>
                      <Td colSpan={12} className="bg-slate-50">
                        <Lineage m={m} />
                      </Td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </Table>
      </Card>
      {modal}
    </div>
  );
}

export function Lineage({ m }: { m: ModelInfo }) {
  const l = (m.lineage ?? {}) as any;
  const d = l.dataset ?? {};
  return (
    <div className="grid gap-4 text-xs text-slate-700 md:grid-cols-4">
      <div>
        <div className="mb-1 font-bold text-slate-900">Trigger</div>
        <div>
          <b>{l.trigger}</b> - {l.reason}
        </div>
        <div className="mt-1">Started by {l.startedBy}</div>
        <div>{l.method}</div>
        <div className="text-slate-500">{l.backend}</div>
      </div>
      <div>
        <div className="mb-1 font-bold text-slate-900">Data</div>
        <div>
          Total {d.total?.toLocaleString()} samples (train {l.trainSize?.toLocaleString()}, validation {l.valSize?.toLocaleString()})
        </div>
        <div>
          Synthetic {d.synthetic} · expert-sim {d['expert-sim']} · CSV {d.csv}
        </div>
        <div>
          Driving logs {d.logs} · hard cases {d.hardCases} · oversampled +{d.oversampledCopies}
        </div>
        <div>Held-out excluded: {d.heldOutExcluded}</div>
        {l.driver && (
          <div className="mt-1">
            AI driver ({l.driver.focus}): {l.driver.samples.total.toLocaleString()} samples · live fleet {l.driver.samples.liveLogs.toLocaleString()} · practice {(l.driver.samples.practiceRoad + l.driver.samples.practiceParking).toLocaleString()} · instructor demos {(l.driver.samples.instructorRoad + l.driver.samples.instructorParking).toLocaleString()}
          </div>
        )}
        {d.excludeClasses?.length > 0 && <div className="text-red-700">Excluded classes: {d.excludeClasses.join(', ')}</div>}
        {d.mislabelClasses?.length > 0 && <div className="text-red-700">Mislabelled (demo): {d.mislabelClasses.join(', ')}</div>}
      </div>
      <div>
        <div className="mb-1 font-bold text-slate-900">Metrics</div>
        {m.eval ? (
          <>
            <div>Accuracy {(m.eval.testSet.accuracy * 100).toFixed(1)}% · false brakes {(m.eval.testSet.falseBrakeRate * 100).toFixed(2)}%</div>
            <div>
              Suite: {m.eval.suite.collisions} collisions, {m.eval.suite.nearMisses} near misses, {m.eval.suite.pathBInterventions} Path B
            </div>
            {m.eval.driving && (
              <div>
                AI driver: {m.eval.driving.km} km, {m.eval.driving.collisions} collisions, {m.eval.driving.departures} kerb, {m.eval.driving.redLights} red lights
              </div>
            )}
            {m.eval.parking && (
              <div>
                Parking: {m.eval.parking.parked}/{m.eval.parking.tests} parked, {m.eval.parking.collisions} collisions
              </div>
            )}
            <div>Gate vs {m.gate?.comparedTo ?? '-'}: {m.gate?.pass ? 'PASS' : 'FAIL'}</div>
          </>
        ) : (
          '-'
        )}
        {m.shadow && (
          <div className="mt-1">
            Shadow: {m.shadow.frames} frames, {m.shadow.disagreements} disagreements (candidate right {m.shadow.candidateRight} / production right {m.shadow.productionRight})
          </div>
        )}
        {m.canary && (
          <div>
            Canary {m.canary.vehicle}: {m.canary.status}, {m.canary.collisions} collisions, {m.canary.pathB} Path B
          </div>
        )}
      </div>
      <div>
        <div className="mb-1 font-bold text-slate-900">Approval & deployment</div>
        <div>Approved by: {m.approved_by ?? '-'} {m.approved_at ? `(${dateTime(m.approved_at)})` : ''}</div>
        <div>Deployed: {dateTime(m.deployed_at)}</div>
        <div className="mt-1 break-all">
          SHA-256 <Mono>{m.sha256}</Mono>
        </div>
        {m.notes && <div className="mt-1 text-slate-500">{m.notes}</div>}
      </div>
    </div>
  );
}
