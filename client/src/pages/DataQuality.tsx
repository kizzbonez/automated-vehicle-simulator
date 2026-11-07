import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CartesianGrid, Line, LineChart, ReferenceLine, ResponsiveContainer, XAxis, YAxis } from 'recharts';
import { DISCLAIMER, FLEET_IDS, QUALITY_DIMENSIONS } from '../../../shared/constants';
import type { QuarantineItem } from '../../../shared/types';
import { axisProps, ChartTooltip, SimpleBars } from '../components/charts';
import { Badge, Button, Card, Empty, Field, inputCls, Kpi, Modal, PermButton, QualityBadge, SectionNote, Select, Table, Tabs, Td, Th, useCan } from '../components/ui';
import { api, downloadFile, saveBlob } from '../lib/api';
import { CHART, DIMENSION_LABEL, SERIES, clock, dateTime } from '../lib/format';
import { pushToast, useLive } from '../lib/store';

export default function DataQuality() {
  const [tab, setTab] = useState<'live' | 'queue' | 'report'>('live');
  return (
    <div className="space-y-5">
      <QualityKpis />
      <Tabs
        value={tab}
        onChange={setTab}
        tabs={[
          { value: 'live', label: 'Live monitor & failed records' },
          { value: 'queue', label: 'Quarantine queue' },
          { value: 'report', label: 'CSV data-quality profile report' },
        ]}
      />
      {tab === 'live' && <LiveMonitor />}
      {tab === 'queue' && <QuarantineQueue />}
      {tab === 'report' && <ProfileReport />}
    </div>
  );
}

function QualityKpis() {
  const metrics = useLive((s) => s.metrics);
  const report = useLive((s) => s.csvReport);
  const tick = useLive((s) => s.quarantineTick);
  const [counts, setCounts] = useState<any[]>([]);
  useEffect(() => {
    const t = setTimeout(() => api('/quarantine?status=open&limit=1').then((r) => setCounts(r.counts)).catch(() => {}), 300);
    return () => clearTimeout(t);
  }, [tick]);
  const open = (src: string) => counts.filter((c) => c.source === src && c.status === 'open').reduce((s, c) => s + c.n, 0);
  const pr = metrics?.passRate?.rate as number | undefined;
  const dims = metrics?.series ? metrics.series.reduce((s: number, b: any) => s + b.failed, 0) : 0;
  return (
    <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
      <Kpi label="Live pass rate (60 s)" value={pr === undefined ? '-' : `${pr.toFixed(1)}%`} tone={pr === undefined || pr >= 95 ? 'ok' : 'warn'} icon="✓" sub="Alert below 95%" />
      <Kpi label="Failed live events (30 min)" value={dims} tone={dims ? 'warn' : 'ok'} icon="✕" sub="Never reach the model or training data" />
      <Kpi label="Open quarantine items" value={`${open('csv')} CSV · ${open('live')} live`} tone="warn" icon="⧗" sub="Waiting for a Data Steward" />
      <Kpi label="CSV import" value={report ? `${report.summary.cleanForTraining}/${report.rows} clean` : '-'} tone="brand" icon="⇪" sub={report ? `${report.issues.length} issues found in ${report.filename}` : 'No import yet'} />
    </div>
  );
}

function LiveMonitor() {
  const liveFailures = useLive((s) => s.liveFailures);
  const [data, setData] = useState<any>(null);
  const [filters, setFilters] = useState({ source: '', dimension: '', vehicle_id: '', record_action: '', q: '' });
  const load = useCallback(() => {
    const qs = new URLSearchParams(Object.entries(filters).filter(([, v]) => v) as [string, string][]);
    qs.set('limit', '300');
    api(`/quality?${qs}`).then(setData).catch(() => {});
  }, [filters]);
  useEffect(() => {
    load();
    const t = setInterval(load, 4000);
    return () => clearInterval(t);
  }, [load]);
  const last = useRef(0);
  useEffect(() => {
    if (Date.now() - last.current > 1500) {
      last.current = Date.now();
      load();
    }
  }, [liveFailures, load]);

  const dimData = useMemo(() => {
    if (!data) return [];
    const csv: Record<string, number> = {};
    for (const r of data.totalsBySource) if (r.source === 'csv') csv[r.dimension] = r.n;
    return QUALITY_DIMENSIONS.map((d) => ({ dim: DIMENSION_LABEL[d], live: data.byDimensionLive[d] ?? 0, csv: csv[d] ?? 0 }));
  }, [data]);
  // Skip the 10-second bucket still in progress (too few events to be meaningful).
  const series = (data?.series ?? []).filter((b: any) => b.passRate !== null && b.t + 10_000 <= Date.now() && b.events >= 5);
  const exportCsv = () => {
    const qs = new URLSearchParams(Object.entries(filters).filter(([, v]) => v) as [string, string][]);
    downloadFile(`/quality/failures.csv?${qs}`, 'failed_records.csv').catch((e) => pushToast({ severity: 'warning', title: 'Export failed', message: e.message }));
  };
  return (
    <div className="space-y-5">
      <div className="grid gap-5 xl:grid-cols-2">
        <Card title="Quality-gate pass rate over time" subtitle="Live events, 10-second buckets · alert threshold 95%">
          <ResponsiveContainer width="100%" height={240}>
            <LineChart data={series} margin={{ top: 8, right: 12, left: -12, bottom: 0 }}>
              <CartesianGrid stroke={CHART.grid} vertical={false} />
              <XAxis dataKey="t" type="number" domain={['dataMin', 'dataMax']} tickFormatter={(t) => clock(t).slice(0, 5)} {...axisProps} minTickGap={40} />
              <YAxis domain={[(min: number) => Math.max(0, Math.floor(Math.min(min, 90) / 10) * 10), 100]} {...axisProps} width={52} unit="%" />
              <ChartTooltip labelFormatter={(t) => clock(t)} formatter={(v: any) => [`${v}%`, 'Pass rate']} />
              <ReferenceLine y={95} stroke={CHART.muted} label={{ value: '95% threshold', position: 'insideBottomRight', fill: CHART.muted, fontSize: 10 }} />
              <Line type="monotone" dataKey="passRate" stroke={SERIES[0]} strokeWidth={2} dot={false} isAnimationActive={false} />
            </LineChart>
          </ResponsiveContainer>
        </Card>
        <Card title="Failures per quality dimension" subtitle="Live (last 30 min) and the imported CSV">
          <SimpleBars
            data={dimData}
            xKey="dim"
            height={240}
            bars={[
              { key: 'live', label: 'Live (30 min)', color: SERIES[0] },
              { key: 'csv', label: 'CSV import', color: SERIES[1] },
            ]}
          />
        </Card>
      </div>
      <Card
        title="Failed records"
        subtitle="Every failure with its dimension, rule, reason and the single action applied to the record"
        actions={
          <Button variant="secondary" size="sm" onClick={exportCsv}>
            ⇩ Export CSV
          </Button>
        }
      >
        <div className="mb-3 flex flex-wrap gap-2">
          <Select value={filters.source} onChange={(v) => setFilters({ ...filters, source: v })} options={[{ value: '', label: 'CSV + live' }, { value: 'csv', label: 'CSV import' }, { value: 'live', label: 'Live stream' }]} />
          <Select value={filters.dimension} onChange={(v) => setFilters({ ...filters, dimension: v })} options={[{ value: '', label: 'All dimensions' }, ...QUALITY_DIMENSIONS.map((d) => ({ value: d, label: DIMENSION_LABEL[d] }))]} />
          <Select value={filters.vehicle_id} onChange={(v) => setFilters({ ...filters, vehicle_id: v })} options={[{ value: '', label: 'All vehicles' }, ...FLEET_IDS, 'V999']} />
          <Select value={filters.record_action} onChange={(v) => setFilters({ ...filters, record_action: v })} options={[{ value: '', label: 'All actions' }, 'correct', 'investigate', 'quarantine', 'reject']} />
          <input className={`${inputCls} w-56`} placeholder="Search event id or reason..." value={filters.q} onChange={(e) => setFilters({ ...filters, q: e.target.value })} />
        </div>
        <Table maxHeight={520}>
          <thead>
            <tr>
              <Th>Event</Th>
              <Th>Vehicle</Th>
              <Th>Source</Th>
              <Th>Rule</Th>
              <Th>Dimension</Th>
              <Th>Record action</Th>
              <Th>Reason</Th>
              <Th>Time</Th>
            </tr>
          </thead>
          <tbody>
            {(data?.failures ?? []).map((f: any) => (
              <tr key={f.id} className="hover:bg-slate-50">
                <Td className="font-mono text-[12px]">{f.event_id}</Td>
                <Td>{f.vehicle_id || '-'}</Td>
                <Td>
                  <Badge tone={f.source === 'csv' ? 'violet' : 'blue'}>{f.source}</Badge>
                </Td>
                <Td className="font-mono text-[11px] text-slate-500">{f.rule}</Td>
                <Td>{DIMENSION_LABEL[f.dimension]}</Td>
                <Td>
                  <QualityBadge status={f.record_action} />
                </Td>
                <Td className="min-w-[320px] text-xs">{f.reason}</Td>
                <Td className="text-xs whitespace-nowrap text-slate-500">{dateTime(f.created_at)}</Td>
              </tr>
            ))}
          </tbody>
        </Table>
      </Card>
    </div>
  );
}

function QuarantineQueue() {
  const user = useLive((s) => s.user)!;
  const tick = useLive((s) => s.quarantineTick);
  const allowed = useCan('quarantine.decide');
  const [status, setStatus] = useState('open');
  const [source, setSource] = useState('csv');
  const [items, setItems] = useState<QuarantineItem[]>([]);
  const [active, setActive] = useState<QuarantineItem | null>(null);
  const [reviewer, setReviewer] = useState(user.name);
  const [note, setNote] = useState('');
  const [corr, setCorr] = useState('');
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => {
    api(`/quarantine?status=${status}&source=${source}&limit=300`).then((r) => setItems(r.items)).catch(() => {});
  }, [status, source]);
  useEffect(() => {
    const t = setTimeout(load, 250);
    return () => clearTimeout(t);
  }, [load, tick]);

  const openDialog = (it: QuarantineItem) => {
    setActive(it);
    setNote('');
    const sug = it.suggested ? Object.entries(it.suggested).map(([k, v]) => `${k}=${v}`) : [];
    const blanks = Object.entries(it.raw)
      .filter(([, v]) => v === '' || v === null)
      .map(([k]) => `${k}=`);
    setCorr([...sug, ...blanks].join('\n'));
  };
  const decide = async (it: QuarantineItem, action: 'approve' | 'reject' | 'investigated') => {
    setBusy(true);
    try {
      const correction: Record<string, string> = {};
      if (action === 'approve') {
        for (const line of corr.split('\n')) {
          const m = /^\s*([a-z_]+)\s*=\s*(.*)$/.exec(line);
          if (m && m[2].trim() !== '') correction[m[1]] = m[2].trim();
        }
      }
      await api(`/quarantine/${it.id}`, { body: { action, reviewer, note, correction } });
      pushToast({ severity: 'success', title: `Record ${it.event_id}: ${action === 'approve' ? 'correction approved' : action}`, message: `Reviewer: ${reviewer}` });
      setActive(null);
      load();
    } catch (e: any) {
      pushToast({ severity: 'warning', title: 'Not possible', message: e.message });
    } finally {
      setBusy(false);
    }
  };
  const bulk = async () => {
    try {
      const r = await api('/quarantine-bulk', { body: { source: 'live', action: 'reject' } });
      pushToast({ severity: 'info', title: 'Bulk reject', message: `${r.changed} live items rejected` });
      load();
    } catch (e: any) {
      pushToast({ severity: 'warning', title: 'Not possible', message: e.message });
    }
  };
  return (
    <Card
      title="Quarantine queue"
      subtitle="Records that need a human decision. Quarantined records never reach the model or the training data until approved."
      actions={
        <>
          <Select value={source} onChange={setSource} options={[{ value: 'csv', label: 'CSV import' }, { value: 'live', label: 'Live stream' }, { value: '', label: 'All sources' }]} />
          <Select value={status} onChange={setStatus} options={[{ value: 'open', label: 'Open' }, { value: 'all', label: 'All' }, 'approved', 'rejected', 'investigated']} />
          {source === 'live' && (
            <PermButton perm="quarantine.decide" size="sm" variant="secondary" onClick={bulk}>
              Reject all open live items
            </PermButton>
          )}
        </>
      }
    >
      {!allowed && <div className="mb-3"><SectionNote>Only the <b>Data Steward</b> role can decide on quarantined records. Switch role from the user menu (top right) to try it.</SectionNote></div>}
      {items.length === 0 ? (
        <Empty>No items.</Empty>
      ) : (
        <Table maxHeight={620}>
          <thead>
            <tr>
              <Th>Event</Th>
              <Th>Vehicle</Th>
              <Th>Action</Th>
              <Th>Reasons</Th>
              <Th>Status</Th>
              <Th>Reviewer</Th>
              <Th className="text-right">Decide</Th>
            </tr>
          </thead>
          <tbody>
            {items.map((it) => (
              <tr key={it.id} className="hover:bg-slate-50">
                <Td className="font-mono text-[12px]">{it.event_id}</Td>
                <Td>{it.vehicle_id || '-'}</Td>
                <Td>
                  <QualityBadge status={it.action} />
                </Td>
                <Td className="min-w-[300px] text-xs">
                  {it.reasons.map((r, i) => (
                    <div key={i}>• {r}</div>
                  ))}
                  {it.suggested && <div className="mt-1 text-blue-700">Suggested: {Object.entries(it.suggested).map(([k, v]) => `${k} → ${v}`).join(', ')}</div>}
                </Td>
                <Td>
                  <Badge tone={it.status === 'open' ? 'amber' : it.status === 'approved' ? 'green' : it.status === 'rejected' ? 'red' : 'slate'}>{it.status}</Badge>
                </Td>
                <Td className="text-xs">{it.reviewer ? `${it.reviewer} · ${dateTime(it.reviewed_at)}` : '-'}</Td>
                <Td className="text-right whitespace-nowrap">
                  <div className="flex justify-end gap-1">
                    <PermButton perm="quarantine.decide" size="sm" disabled={it.status !== 'open' || !it.event_ref} onClick={() => openDialog(it)}>
                      Approve correction
                    </PermButton>
                    <PermButton perm="quarantine.decide" size="sm" variant="danger" disabled={it.status !== 'open'} onClick={() => decide(it, 'reject')}>
                      Reject
                    </PermButton>
                    <PermButton perm="quarantine.decide" size="sm" variant="secondary" onClick={() => decide(it, 'investigated')}>
                      Mark investigated
                    </PermButton>
                  </div>
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
      <Modal
        open={!!active}
        onClose={() => setActive(null)}
        title={`Approve correction - ${active?.event_id}`}
        footer={
          <>
            <Button variant="secondary" onClick={() => setActive(null)}>
              Cancel
            </Button>
            <Button disabled={busy || reviewer.trim().length < 2} onClick={() => active && decide(active, 'approve')}>
              Approve & release
            </Button>
          </>
        }
      >
        {active && (
          <div className="space-y-3 text-sm">
            <div className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900">
              {active.reasons.map((r, i) => (
                <div key={i}>• {r}</div>
              ))}
            </div>
            <div className="grid grid-cols-2 gap-x-3 gap-y-0.5 rounded-lg bg-slate-50 p-3 font-mono text-[11px]">
              {Object.entries(active.raw)
                .filter(([k]) => !['features', 'source_vehicle'].includes(k))
                .slice(0, 26)
                .map(([k, v]) => (
                  <div key={k} className="flex justify-between gap-2">
                    <span className="text-slate-500">{k}</span>
                    <span className={v === '' || v === null ? 'text-red-600' : 'text-slate-900'}>{v === '' || v === null ? '(blank)' : String(v)}</span>
                  </div>
                ))}
            </div>
            <Field label="Corrections (one per line, field=value)" hint="Approval re-runs the quality gate; it must pass. Accuracy flags (possible near miss) are confirmed by your approval.">
              <textarea className={`${inputCls} h-24 font-mono text-xs`} value={corr} onChange={(e) => setCorr(e.target.value)} />
            </Field>
            <Field label="Reviewer name (required)">
              <input className={inputCls} value={reviewer} onChange={(e) => setReviewer(e.target.value)} />
            </Field>
            <Field label="Note">
              <input className={inputCls} value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. confirmed with vehicle team" />
            </Field>
          </div>
        )}
      </Modal>
    </Card>
  );
}

function ProfileReport() {
  const report = useLive((s) => s.csvReport);
  const fileRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const reimport = async (text?: string, name?: string) => {
    setBusy(true);
    try {
      const r = await api('/import-csv', text ? { body: { csv: text, filename: name } } : { method: 'POST', body: {} });
      useLive.setState({ csvReport: r });
      pushToast({ severity: 'success', title: 'CSV imported', message: `${r.rows} rows, ${r.summary.cleanForTraining} clean, ${r.issues.length} issues` });
    } catch (e: any) {
      pushToast({ severity: 'warning', title: 'Import failed', message: e.message });
    } finally {
      setBusy(false);
    }
  };
  const onFile = async (f: File) => reimport(await f.text(), f.name);

  const pdf = async () => {
    if (!report) return;
    const { jsPDF } = await import('jspdf');
    const autoTable = (await import('jspdf-autotable')).default;
    const doc = new jsPDF({ orientation: 'landscape', unit: 'pt', format: 'a4' });
    doc.setFontSize(16);
    doc.text('Data-quality profile report', 40, 44);
    doc.setFontSize(10);
    doc.text(`File: ${report.filename}   Imported: ${new Date(report.importedAt).toLocaleString()} by ${report.importedBy}`, 40, 62);
    const s = report.summary;
    autoTable(doc, {
      startY: 76,
      head: [['Rows', 'Unique IDs', 'Pass', 'Corrected', 'Quarantine', 'Investigate', 'Reject', 'Duplicates', 'ID gaps', 'Clean for training']],
      body: [[s.total, s.uniqueIds, s.pass, s.corrected, s.quarantine, s.investigate, s.reject, s.duplicates, s.gaps, `${s.cleanForTraining} (${s.passRate}%)`]],
      styles: { fontSize: 9 },
      headStyles: { fillColor: [13, 148, 136] },
    });
    autoTable(doc, {
      startY: (doc as any).lastAutoTable.finalY + 14,
      head: [['Dimension', ...QUALITY_DIMENSIONS.map((d) => DIMENSION_LABEL[d])]],
      body: [['Records failing', ...QUALITY_DIMENSIONS.map((d) => report.byDimension[d] ?? 0)]],
      styles: { fontSize: 9 },
      headStyles: { fillColor: [13, 148, 136] },
    });
    autoTable(doc, {
      startY: (doc as any).lastAutoTable.finalY + 14,
      head: [['Event', 'Vehicle', 'Field', 'Value', 'Dimension', 'Record action', 'Reason', 'Recommendation']],
      body: report.issues.map((i: any) => [i.event_id, i.vehicle_id, i.field, i.value, DIMENSION_LABEL[i.dimension], i.recordAction, i.reason, i.recommendation]),
      styles: { fontSize: 7.5, cellPadding: 3 },
      columnStyles: { 6: { cellWidth: 200 }, 7: { cellWidth: 170 } },
      headStyles: { fillColor: [13, 148, 136] },
    });
    autoTable(doc, {
      startY: (doc as any).lastAutoTable.finalY + 14,
      head: [['Column', 'Blanks', 'Distinct', 'Min', 'Max', 'Mean', 'Issues']],
      body: report.columns.map((c: any) => [c.name, c.blanks, c.distinct, c.min ?? '-', c.max ?? '-', c.mean ?? '-', c.invalid]),
      styles: { fontSize: 8 },
      headStyles: { fillColor: [13, 148, 136] },
    });
    let y = (doc as any).lastAutoTable.finalY + 20;
    doc.setFontSize(11);
    doc.text('Recommended actions', 40, y);
    doc.setFontSize(9);
    for (const r of report.recommendations) {
      y += 14;
      if (y > 560) {
        doc.addPage();
        y = 40;
      }
      doc.text(`• ${r}`, 46, y, { maxWidth: 760 });
    }
    doc.setFontSize(8);
    doc.text(DISCLAIMER, 40, 580);
    doc.save('data_quality_report.pdf');
  };
  const csv = () => {
    if (!report) return;
    const esc = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const lines = ['event_id,vehicle_id,field,value,dimension,rule,rule_action,record_action,reason,recommendation', ...report.issues.map((i: any) => [i.event_id, i.vehicle_id, i.field, i.value, i.dimension, i.rule, i.action, i.recordAction, i.reason, i.recommendation].map(esc).join(','))];
    saveBlob(new Blob([lines.join('\n')], { type: 'text/csv' }), 'data_quality_report.csv');
  };

  if (!report) return <Empty>No CSV import yet.</Empty>;
  const s = report.summary;
  return (
    <div className="space-y-5">
      <Card
        title={`Profile report: ${report.filename}`}
        subtitle={`Imported ${dateTime(report.importedAt)} by ${report.importedBy}`}
        actions={
          <>
            <Button variant="secondary" size="sm" onClick={pdf}>
              ⇩ PDF
            </Button>
            <Button variant="secondary" size="sm" onClick={csv}>
              ⇩ CSV
            </Button>
            <input ref={fileRef} type="file" accept=".csv,text/csv" className="hidden" onChange={(e) => e.target.files?.[0] && onFile(e.target.files[0])} />
            <PermButton perm="csv.import" size="sm" variant="secondary" disabled={busy} onClick={() => fileRef.current?.click()}>
              Upload CSV...
            </PermButton>
            <PermButton perm="csv.import" size="sm" disabled={busy} onClick={() => reimport()}>
              Re-import seed CSV
            </PermButton>
          </>
        }
      >
        <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
          {[
            ['Rows', s.total],
            ['Unique event IDs', s.uniqueIds],
            ['Clean for training', `${s.cleanForTraining} (${s.passRate}%)`],
            ['Rejected', s.reject],
            ['Quarantine / investigate', `${s.quarantine} / ${s.investigate}`],
            ['Auto-corrected', s.corrected],
            ['Duplicates', s.duplicates],
            ['Gaps in ID sequence', s.gaps],
            ['Issues found', report.issues.length],
          ].map(([k, v]) => (
            <div key={k as string} className="rounded-xl bg-slate-50 px-3 py-2">
              <div className="text-[11px] text-slate-500">{k}</div>
              <div className="text-lg font-semibold">{v}</div>
            </div>
          ))}
        </div>
      </Card>
      <Card title="Issues found" subtitle="Each record gets exactly one action: correct, quarantine, investigate or reject">
        <Table maxHeight={520}>
          <thead>
            <tr>
              <Th>Event</Th>
              <Th>Vehicle</Th>
              <Th>Field</Th>
              <Th>Value</Th>
              <Th>Dimension</Th>
              <Th>Record action</Th>
              <Th>Reason</Th>
              <Th>Recommendation</Th>
            </tr>
          </thead>
          <tbody>
            {report.issues.map((i: any, k: number) => (
              <tr key={k} className="hover:bg-slate-50">
                <Td className="font-mono text-[12px]">{i.event_id}</Td>
                <Td>{i.vehicle_id || '-'}</Td>
                <Td className="font-mono text-[11px]">{i.field}</Td>
                <Td className="font-mono text-[11px] text-red-700">{i.value}</Td>
                <Td>{DIMENSION_LABEL[i.dimension]}</Td>
                <Td>
                  <QualityBadge status={i.recordAction} />
                </Td>
                <Td className="min-w-[260px] text-xs">{i.reason}</Td>
                <Td className="min-w-[220px] text-xs text-slate-500">{i.recommendation}</Td>
              </tr>
            ))}
          </tbody>
        </Table>
      </Card>
      <div className="grid gap-5 xl:grid-cols-2">
        <Card title="Column profile">
          <Table>
            <thead>
              <tr>
                <Th>Column</Th>
                <Th className="text-right">Blanks</Th>
                <Th className="text-right">Distinct</Th>
                <Th className="text-right">Min</Th>
                <Th className="text-right">Max</Th>
                <Th className="text-right">Mean</Th>
                <Th className="text-right">Issues</Th>
              </tr>
            </thead>
            <tbody className="tabular">
              {report.columns.map((c: any) => (
                <tr key={c.name}>
                  <Td className="font-mono text-[12px]">{c.name}</Td>
                  <Td className={`text-right ${c.blanks ? 'font-semibold text-red-700' : ''}`}>{c.blanks}</Td>
                  <Td className="text-right">{c.distinct}</Td>
                  <Td className="text-right">{c.min ?? '-'}</Td>
                  <Td className="text-right">{c.max ?? '-'}</Td>
                  <Td className="text-right">{c.mean ?? '-'}</Td>
                  <Td className={`text-right ${c.invalid ? 'font-semibold text-amber-700' : ''}`}>{c.invalid}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Card>
        <Card title="Recommended actions">
          <ul className="space-y-2 text-sm text-slate-700">
            {report.recommendations.map((r: string, i: number) => (
              <li key={i} className="flex gap-2">
                <span className="text-brand-600">→</span>
                {r}
              </li>
            ))}
          </ul>
          <div className="mt-4">
            <SimpleBars data={QUALITY_DIMENSIONS.map((d) => ({ dim: DIMENSION_LABEL[d], n: report.byDimension[d] ?? 0 }))} xKey="dim" height={200} bars={[{ key: 'n', label: 'Records failing', color: SERIES[1] }]} />
          </div>
        </Card>
      </div>
    </div>
  );
}
