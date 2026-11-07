import type { VehicleStatus } from '../../../shared/types';
import { HealthDot } from './ui';

const ROWS: { key: keyof VehicleStatus['sensors']; label: string }[] = [
  { key: 'camera', label: 'Camera' },
  { key: 'lidar', label: 'LiDAR' },
  { key: 'radar', label: 'Radar' },
  { key: 'gps', label: 'GPS / localisation' },
  { key: 'map', label: 'HD map version' },
];

export default function SensorHealth({ v }: { v: VehicleStatus }) {
  return (
    <div className="divide-y divide-slate-100">
      {ROWS.map((r) => (
        <div key={r.key} className="flex items-center justify-between gap-3 py-2">
          <HealthDot status={v.sensors[r.key]} label={r.label} />
          <span className="truncate text-right text-xs text-slate-600" title={v.sensorDetail[r.key]}>
            {r.key === 'map' ? `${v.mapVersion}${v.sensors.map !== 'ok' ? ` · ${v.sensorDetail.map}` : ''}` : v.sensorDetail[r.key]}
          </span>
        </div>
      ))}
    </div>
  );
}
