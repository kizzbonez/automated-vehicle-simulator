import { Fragment, useEffect, useMemo, useState } from 'react';
import type { AlertRecord } from '../../../shared/types';
import { Badge, Button, Card, Field, inputCls, Kpi, Modal, PermButton, Select, Table, Td, Th, Toggle, useCan } from '../components/ui';
import { api } from '../lib/api';
import { dateTime, timeAgo } from '../lib/format';
import { pushToast, useLive } from '../lib/store';

const SEV: Record<string, { tone: 'red' | 'amber' | 'blue'; icon: string }> = {
  critical: { tone: 'red', icon: '■' },
  warning: { tone: 'amber', icon: '▲' },
  info: { tone: 'blue', icon: 'i' },
};

export default function Alerts() {
  const alerts = useLive((s) => s.alerts);
  const [status, setStatus] = useState('open');
  const [sev, setSev] = useState('all');
  const [expanded, setExpanded] = useState<number | null>(null);
  const [trail, setTrail] = useState<any[]>([]);
  const [resolving, setResolving] = useState<AlertRecord | null>(null);
  const [note, setNote] = useState('');
  const rows = useMemo(() => alerts.filter((a) => (status === 'all' ? true : a.status === status)).filter((a) => (sev === 'all' ? true : a.severity === sev)), [alerts, status, sev]);
  const count = (st: string) => alerts.filter((a) => a.status === st).length;

  useEffect(() => {
    if (expanded !== null) api(`/alerts/${expanded}/trail`).then(setTrail).catch(() => setTrail([]));
  }, [expanded, alerts]);

  const ack = async (a: AlertRecord) => {
    try {
      await api(`/alerts/${a.id}/ack`, { body: {} });
    } catch (e: any) {
      pushToast({ severity: 'warning', title: 'Not possible', message: e.message });
    }
  };
  const resolve = async () => {
    if (!resolving) return;
    try {
      await api(`/alerts/${resolving.id}/resolve`, { body: { note } });
      setResolving(null);
      setNote('');
    } catch (e: any) {
      pushToast({ severity: 'warning', title: 'Not possible', message: e.message });
    }
  };
  const ackAll = async () => {
    try {
      const r = await api('/alerts/ack-all', { body: {} });
      pushToast({ severity: 'info', title: 'Acknowledged', message: `${r.acknowledged} alerts acknowledged` });
    } catch (e: any) {
      pushToast({ severity: 'warning', title: 'Not possible', message: e.message });
    }
  };

  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Kpi label="Open" value={count('open')} tone={count('open') ? 'crit' : 'ok'} icon="!" />
        <Kpi label="Acknowledged" value={count('acknowledged')} tone="warn" icon="✓" />
        <Kpi label="Resolved" value={count('resolved')} tone="ok" icon="✔" />
        <Kpi label="Critical (open)" value={alerts.filter((a) => a.status === 'open' && a.severity === 'critical').length} tone="crit" icon="■" />
      </div>
      <div className="grid gap-5 2xl:grid-cols-[1fr_380px]">
        <Card
          title="Alerts & incidents"
          subtitle="Repeated alerts are grouped (count + last seen). Every acknowledge / resolve is audited."
          actions={
            <>
              <Select value={status} onChange={setStatus} options={[{ value: 'open', label: 'Open' }, { value: 'acknowledged', label: 'Acknowledged' }, { value: 'resolved', label: 'Resolved' }, { value: 'all', label: 'All' }]} />
              <Select value={sev} onChange={setSev} options={[{ value: 'all', label: 'All severities' }, 'critical', 'warning', 'info']} />
              <PermButton perm="alerts.ack" size="sm" variant="secondary" onClick={ackAll}>
                Acknowledge all
              </PermButton>
            </>
          }
        >
          <Table maxHeight={700}>
            <thead>
              <tr>
                <Th>Severity</Th>
                <Th>Alert</Th>
                <Th>Vehicle</Th>
                <Th className="text-right">Count</Th>
                <Th>First / last seen</Th>
                <Th>Status</Th>
                <Th className="text-right">Actions</Th>
              </tr>
            </thead>
            <tbody>
              {rows.map((a) => (
                <Fragment key={a.id}>
                  <tr className="cursor-pointer hover:bg-slate-50" onClick={() => setExpanded(expanded === a.id ? null : a.id)}>
                    <Td>
                      <Badge tone={SEV[a.severity].tone}>
                        {SEV[a.severity].icon} {a.severity}
                      </Badge>
                    </Td>
                    <Td className="min-w-[320px]">
                      <div className="font-semibold text-slate-900">{a.title}</div>
                      <div className="text-xs text-slate-600">{a.message}</div>
                    </Td>
                    <Td>{a.vehicle_id ?? 'fleet'}</Td>
                    <Td className="text-right tabular">{a.count}</Td>
                    <Td className="text-xs whitespace-nowrap text-slate-500">
                      {dateTime(a.created_at)}
                      <br />
                      {timeAgo(a.last_seen)}
                    </Td>
                    <Td>
                      <Badge tone={a.status === 'open' ? 'red' : a.status === 'acknowledged' ? 'amber' : 'green'}>{a.status}</Badge>
                      {a.acknowledged_by && <div className="mt-0.5 text-[11px] text-slate-500">ack: {a.acknowledged_by}</div>}
                      {a.resolved_by && <div className="text-[11px] text-slate-500">resolved: {a.resolved_by}</div>}
                    </Td>
                    <Td className="text-right whitespace-nowrap" >
                      <div className="flex justify-end gap-1" onClick={(e) => e.stopPropagation()}>
                        <PermButton perm="alerts.ack" size="sm" variant="secondary" disabled={a.status !== 'open'} onClick={() => ack(a)}>
                          Acknowledge
                        </PermButton>
                        <PermButton perm="alerts.ack" size="sm" disabled={a.status === 'resolved'} onClick={() => setResolving(a)}>
                          Resolve
                        </PermButton>
                      </div>
                    </Td>
                  </tr>
                  {expanded === a.id && (
                    <tr>
                      <Td colSpan={7} className="bg-slate-50">
                        <div className="text-xs font-semibold text-slate-600">Audit trail</div>
                        {trail.length ? (
                          <ul className="mt-1 space-y-0.5 text-xs text-slate-700">
                            <li>
                              {dateTime(a.created_at)} · system · raised ({a.rule})
                            </li>
                            {trail.map((t, i) => (
                              <li key={i}>
                                {dateTime(t.ts)} · <b>{t.actor}</b> ({t.role}) · {t.action.replace('alert.', '')}
                                {(() => {
                                  try {
                                    const d = JSON.parse(t.details);
                                    return d.note ? ` - "${d.note}"` : '';
                                  } catch {
                                    return '';
                                  }
                                })()}
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <div className="mt-1 text-xs text-slate-500">Raised by the system {dateTime(a.created_at)}; no human action yet.</div>
                        )}
                      </Td>
                    </tr>
                  )}
                </Fragment>
              ))}
              {!rows.length && (
                <tr>
                  <Td colSpan={7} className="py-10 text-center text-slate-500">
                    No alerts in this view.
                  </Td>
                </tr>
              )}
            </tbody>
          </Table>
        </Card>
        <AlertRules />
      </div>
      <Modal
        open={!!resolving}
        onClose={() => setResolving(null)}
        title={`Resolve: ${resolving?.title}`}
        footer={
          <>
            <Button variant="secondary" onClick={() => setResolving(null)}>
              Cancel
            </Button>
            <Button onClick={resolve}>Resolve</Button>
          </>
        }
      >
        <Field label="Resolution note (goes to the audit trail)">
          <input className={inputCls} value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. camera cleaned, vehicle back to normal" />
        </Field>
      </Modal>
    </div>
  );
}

function AlertRules() {
  const settings = useLive((s) => s.settings);
  const canEdit = useCan('alerts.rules');
  const labels = ((window as any).__bootstrap?.alertRuleLabels ?? {}) as Record<string, string>;
  const [rules, setRules] = useState<Record<string, boolean>>({});
  const [th, setTh] = useState({ qualityPassRateMin: 95, cameraDegradedMaxPct: 30, driftThreshold: 0.25, offlineAfterS: 5 });
  useEffect(() => {
    if (!settings) return;
    setRules(settings.alertRules as any);
    setTh({ qualityPassRateMin: settings.qualityPassRateMin, cameraDegradedMaxPct: settings.cameraDegradedMaxPct, driftThreshold: settings.driftThreshold, offlineAfterS: settings.offlineAfterS });
  }, [settings]);
  const save = async () => {
    try {
      await api('/alert-rules', { method: 'PUT', body: { rules, thresholds: th } });
      pushToast({ severity: 'success', title: 'Alert rules saved', message: 'Changes apply immediately' });
    } catch (e: any) {
      pushToast({ severity: 'warning', title: 'Not saved', message: e.message });
    }
  };
  return (
    <Card title="Alert rules" subtitle="Configurable (Operator / Safety Reviewer)" actions={<PermButton perm="alerts.rules" size="sm" onClick={save}>Save</PermButton>}>
      <div className="space-y-2.5">
        {Object.keys(rules).map((k) => (
          <Toggle key={k} checked={!!rules[k]} disabled={!canEdit} onChange={(v) => setRules({ ...rules, [k]: v })} label={labels[k] ?? k} />
        ))}
      </div>
      <div className="mt-4 grid grid-cols-2 gap-3">
        <Field label="Pass rate below (%)">
          <input type="number" className={inputCls} disabled={!canEdit} value={th.qualityPassRateMin} onChange={(e) => setTh({ ...th, qualityPassRateMin: Number(e.target.value) })} />
        </Field>
        <Field label="Camera degraded above (%)">
          <input type="number" className={inputCls} disabled={!canEdit} value={th.cameraDegradedMaxPct} onChange={(e) => setTh({ ...th, cameraDegradedMaxPct: Number(e.target.value) })} />
        </Field>
        <Field label="Drift threshold (PSI)">
          <input type="number" step="0.05" className={inputCls} disabled={!canEdit} value={th.driftThreshold} onChange={(e) => setTh({ ...th, driftThreshold: Number(e.target.value) })} />
        </Field>
        <Field label="Offline after (s)">
          <input type="number" className={inputCls} disabled={!canEdit} value={th.offlineAfterS} onChange={(e) => setTh({ ...th, offlineAfterS: Number(e.target.value) })} />
        </Field>
      </div>
    </Card>
  );
}
