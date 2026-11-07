import { useMemo, useState } from 'react';
import { FLEET_IDS } from '../../../shared/constants';
import type { EventRecord } from '../../../shared/types';
import { classLabel, clock, num } from '../lib/format';
import { DecisionBadge, QualityBadge, Select, Table, Td, Th } from './ui';

export default function EventFeed({ events, maxRows = 60, height = 460, fixedVehicle }: { events: (EventRecord & { failures?: any[] })[]; maxRows?: number; height?: number; fixedVehicle?: string }) {
  const [vehicle, setVehicle] = useState(fixedVehicle ?? 'all');
  const [decision, setDecision] = useState('all');
  const [quality, setQuality] = useState('all');
  const rows = useMemo(
    () =>
      events
        .filter((e) => (vehicle === 'all' ? true : (e.source_vehicle ?? e.vehicle_id) === vehicle))
        .filter((e) => (decision === 'all' ? true : e.decision === decision))
        .filter((e) => (quality === 'all' ? true : quality === 'failed' ? !['pass', 'corrected'].includes(e.quality_status) : e.quality_status === quality))
        .slice(0, maxRows),
    [events, vehicle, decision, quality, maxRows],
  );
  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        {!fixedVehicle && <Select value={vehicle} onChange={setVehicle} options={[{ value: 'all', label: 'All vehicles' }, ...FLEET_IDS]} />}
        <Select value={decision} onChange={setDecision} options={[{ value: 'all', label: 'All decisions' }, 'PROCEED', 'DEGRADED', 'EMERGENCY']} />
        <Select value={quality} onChange={setQuality} options={[{ value: 'all', label: 'All quality' }, { value: 'pass', label: 'Pass' }, { value: 'failed', label: 'Failed (any)' }, 'corrected', 'investigate', 'quarantine', 'reject']} />
        <span className="ml-auto text-xs text-slate-500">Newest first · showing {rows.length}</span>
      </div>
      <Table maxHeight={height}>
        <thead>
          <tr>
            <Th>Time</Th>
            <Th>Event</Th>
            <Th>Vehicle</Th>
            <Th className="text-right">Speed</Th>
            <Th className="text-right">Radar</Th>
            <Th className="text-right">TTC</Th>
            <Th className="text-right">Conf.</Th>
            <Th>Decision</Th>
            <Th>Object (AI)</Th>
            <Th>Quality</Th>
          </tr>
        </thead>
        <tbody className="tabular">
          {rows.map((e) => (
            <tr key={e.id ?? `${e.event_id}-${e.received_at}`} className="flash-row hover:bg-slate-50">
              <Td className="whitespace-nowrap text-xs text-slate-500">{clock(e.received_at)}</Td>
              <Td className="font-mono text-[12px]">{e.event_id}</Td>
              <Td className={e.vehicle_id !== (e.source_vehicle ?? e.vehicle_id) ? 'font-semibold text-red-700' : ''}>{e.vehicle_id || <span className="text-red-600">blank</span>}</Td>
              <Td className="text-right">{num(e.speed_kmh, 1)}</Td>
              <Td className="text-right">{e.radar_distance_m === null ? <span className="text-red-600">blank</span> : e.radar_distance_m >= 150 ? '—' : num(e.radar_distance_m, 1)}</Td>
              <Td className="text-right">{e.time_to_collision_s != null && e.time_to_collision_s < 99 ? num(e.time_to_collision_s, 1) : '—'}</Td>
              <Td className="text-right">{e.ai_confidence != null ? e.ai_confidence.toFixed(2) : '—'}</Td>
              <Td>
                <div className="flex items-center gap-1">
                  <DecisionBadge decision={e.decision} />
                  {e.path_b_triggered && <span className="rounded bg-red-600 px-1 text-[10px] font-bold text-white" title="Path B intervention">B</span>}
                  {e.operator_takeover && <span className="rounded bg-violet-600 px-1 text-[10px] font-bold text-white" title="Operator takeover">OP</span>}
                  {e.horn && <span title="Automatic horn">📯</span>}
                </div>
              </Td>
              <Td className="text-xs whitespace-nowrap">{classLabel(e.object_class)}</Td>
              <Td title={e.failures?.map((f: any) => f.reason).join('\n')}>
                <QualityBadge status={e.quality_status} />
              </Td>
            </tr>
          ))}
          {!rows.length && (
            <tr>
              <Td colSpan={10} className="py-8 text-center text-slate-500">
                Waiting for events...
              </Td>
            </tr>
          )}
        </tbody>
      </Table>
    </div>
  );
}
