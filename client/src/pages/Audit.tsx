import { useEffect, useState } from 'react';
import { Badge, Card, inputCls, Table, Td, Th } from '../components/ui';
import { api } from '../lib/api';
import { dateTime } from '../lib/format';
import { useLive } from '../lib/store';

export default function Audit() {
  const tick = useLive((s) => s.auditTick);
  const [rows, setRows] = useState<any[]>([]);
  const [actor, setActor] = useState('');
  const [action, setAction] = useState('');
  useEffect(() => {
    const t = setTimeout(() => {
      const qs = new URLSearchParams({ limit: '400', ...(actor ? { actor } : {}), ...(action ? { action } : {}) });
      api(`/audit?${qs}`).then(setRows).catch(() => {});
    }, 300);
    return () => clearTimeout(t);
  }, [tick, actor, action]);
  return (
    <Card title="Audit log" subtitle="Who did what, when - every human and system action">
      <div className="mb-3 flex flex-wrap gap-2">
        <input className={`${inputCls} w-56`} placeholder="Filter by actor..." value={actor} onChange={(e) => setActor(e.target.value)} />
        <input className={`${inputCls} w-56`} placeholder="Filter by action (e.g. ota, model)..." value={action} onChange={(e) => setAction(e.target.value)} />
      </div>
      <Table maxHeight={720}>
        <thead>
          <tr>
            <Th>When</Th>
            <Th>Who</Th>
            <Th>Role</Th>
            <Th>Action</Th>
            <Th>Target</Th>
            <Th>Details</Th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id} className="hover:bg-slate-50">
              <Td className="text-xs whitespace-nowrap text-slate-500">{dateTime(r.ts)}</Td>
              <Td className="font-semibold">{r.actor}</Td>
              <Td>
                <Badge tone={r.role === 'system' ? 'slate' : r.role === 'ml_engineer' ? 'violet' : r.role === 'data_steward' ? 'blue' : 'brand'}>{r.role}</Badge>
              </Td>
              <Td className="font-mono text-[12px]">{r.action}</Td>
              <Td className="font-mono text-[12px] text-slate-500">{r.target}</Td>
              <Td className="max-w-[520px] truncate font-mono text-[11px] text-slate-500" title={JSON.stringify(r.details)}>
                {JSON.stringify(r.details)}
              </Td>
            </tr>
          ))}
        </tbody>
      </Table>
    </Card>
  );
}
