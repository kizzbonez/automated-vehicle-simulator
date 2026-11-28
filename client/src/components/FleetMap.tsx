// Live map (Leaflet + OpenStreetMap). Markers are coloured by the safety
// decision; clicking a vehicle opens its detail page.

import { useEffect, useRef } from 'react';
import { CircleMarker, MapContainer, Polyline, TileLayer, Tooltip, useMap } from 'react-leaflet';
import { useNavigate } from 'react-router-dom';
import type { VehicleStatus } from '../../../shared/types';
import { DECISION_COLOR } from '../lib/format';

function FitOnce({ vehicles }: { vehicles: VehicleStatus[] }) {
  const map = useMap();
  const done = useRef(false);
  useEffect(() => {
    if (done.current || vehicles.length < 2) return;
    done.current = true;
    map.fitBounds(vehicles.map((v) => [v.lat, v.lon]) as [number, number][], { padding: [50, 50], maxZoom: 13 });
  }, [vehicles, map]);
  return null;
}

export default function FleetMap({ vehicles, height = 520, focus }: { vehicles: VehicleStatus[]; height?: number; focus?: string }) {
  const nav = useNavigate();
  const trails = useRef<Record<string, [number, number][]>>({});
  for (const v of vehicles) {
    const t = (trails.current[v.id] ??= []);
    const last = t[t.length - 1];
    if (!last || Math.abs(last[0] - v.lat) + Math.abs(last[1] - v.lon) > 0.00003) t.push([v.lat, v.lon]);
    if (t.length > 90) t.shift();
  }
  const center: [number, number] = focus ? (() => {
    const v = vehicles.find((x) => x.id === focus);
    return v ? [v.lat, v.lon] : [14.57, 121.03];
  })() : [14.57, 121.03];
  return (
    <div className="relative overflow-hidden rounded-xl ring-1 ring-slate-200" style={{ height }}>
      <MapContainer center={center} zoom={focus ? 16 : 12} style={{ height: '100%', width: '100%' }} scrollWheelZoom>
        <TileLayer attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors' url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png" referrerPolicy="strict-origin-when-cross-origin" />
        {!focus && <FitOnce vehicles={vehicles} />}
        {vehicles.map((v) => (
          <Polyline key={`t-${v.id}`} positions={trails.current[v.id] ?? []} pathOptions={{ color: '#0f172a', weight: 2, opacity: 0.35 }} />
        ))}
        {vehicles.map((v) => (
          <CircleMarker
            key={v.id}
            center={[v.lat, v.lon]}
            radius={v.id === focus ? 11 : 9}
            pathOptions={{ color: '#ffffff', weight: 2.5, fillColor: v.online ? DECISION_COLOR[v.decision] : '#94a3b8', fillOpacity: 1 }}
            eventHandlers={{ click: () => nav(`/vehicles/${v.id}`) }}
          >
            <Tooltip permanent direction="top" offset={[0, -10]} className="vehicle-label">
              {v.id} · {v.online ? v.decision : 'OFFLINE'}
            </Tooltip>
          </CircleMarker>
        ))}
      </MapContainer>
      <div className="pointer-events-none absolute bottom-3 left-3 z-[500] flex gap-3 rounded-lg bg-white/95 px-3 py-1.5 text-[11px] font-semibold text-slate-700 shadow ring-1 ring-slate-200">
        {(['PROCEED', 'DEGRADED', 'EMERGENCY'] as const).map((d) => (
          <span key={d} className="flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-full ring-2 ring-white" style={{ background: DECISION_COLOR[d] }} />
            {d}
          </span>
        ))}
        <span className="flex items-center gap-1.5">
          <span className="h-2.5 w-2.5 rounded-full bg-slate-400" />
          Offline
        </span>
      </div>
    </div>
  );
}
