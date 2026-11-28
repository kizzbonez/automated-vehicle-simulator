// The AI driver network's outputs for the vehicle shown in the 3D view.

import { useLive } from '../lib/store';
import { Badge, cx } from './ui';

export default function AiDriverPanel({ vehicleId }: { vehicleId: string }) {
  const scene = useLive((s) => s.scene);
  const s = scene && scene.vid === vehicleId ? scene : null;
  const ai = s?.ai;
  if (!s || !ai) return <div className="text-sm text-slate-500">Waiting for the {vehicleId} AI stream...</div>;
  if (ai.driver === 'none') return <div className="rounded-lg bg-orange-50 px-3 py-2 text-sm font-semibold text-orange-900 ring-1 ring-orange-200">AI model OFF: there is no driver. The car is stopped in P.</div>;
  const c = s.ego.controls;
  const lightTone = ai.light?.state === 'red' ? 'red' : ai.light?.state === 'yellow' ? 'amber' : ai.light?.state === 'green' ? 'green' : 'slate';
  const nearest = ai.lidar.length ? Math.min(...ai.lidar) : null;
  const nearestK = nearest !== null ? ai.lidar.indexOf(nearest) : 0;
  const rows: [string, React.ReactNode][] = [
    ['Steering', `${c.steerDeg > 0 ? 'left' : c.steerDeg < 0 ? 'right' : 'straight'} ${Math.abs(c.steerDeg).toFixed(1)}° (wheel ${Math.abs(c.wheelDeg).toFixed(0)}°)`],
    ['Pedals', c.brake > 0.02 ? `brake ${Math.round(c.brake * 100)}%` : `accelerator ${Math.round(c.throttle * 100)}%`],
    ['Gear', <b key="g">{ai.gear}</b>],
    ['Lane decision', ai.laneDecision ? <span key="l" className="font-semibold text-cyan-700">move {ai.laneDecision.move} ({Math.round(ai.laneDecision.p * 100)}%)</span> : 'keep lane'],
    ['Traffic light', ai.light ? <Badge key="t" tone={lightTone as any}>{ai.light.state} · {Math.round(ai.light.p * 100)}%</Badge> : <span className="text-slate-400">none seen</span>],
    ['Speed sign', ai.sign ? `${ai.sign.value} km/h (${Math.round(ai.sign.p * 100)}%)` : <span className="text-slate-400">none seen</span>],
    ['Believed limit', `${ai.rememberedLimit ?? s.speedLimit} km/h`],
    ['Lane offset', ai.laneOffset !== null ? `${ai.laneOffset > 0 ? '+' : ''}${ai.laneOffset.toFixed(2)} m` : <span className="text-slate-400">no lane lines</span>],
    ['LiDAR 360°', nearest !== null ? `nearest ${nearest.toFixed(1)} m at ${nearestK * 30}°` : '-'],
    ['Forecasts', `${ai.objects.length} road user${ai.objects.length === 1 ? '' : 's'} tracked`],
  ];
  // Code assist: the network is not in control, so only show what the car actually does.
  const code = ai.driver === 'instructor';
  const shown = code ? rows.filter(([k]) => k === 'Steering' || k === 'Pedals' || k === 'LiDAR 360°') : rows;
  return (
    <div className="space-y-1.5 text-sm">
      {code && <div className="rounded-lg bg-sky-50 px-3 py-2 text-sm text-sky-900 ring-1 ring-sky-200"><b>Code assist driving:</b> rule-based code steers and works the pedals. The AI driver network is not in control; the AI perception model still decides proceed / slow / brake.</div>}
      {shown.map(([k, v]) => (
        <div key={k} className={cx('flex items-center justify-between gap-3 border-b border-slate-100 pb-1.5 last:border-0')}>
          <span className="text-slate-500">{k}</span>
          <span className="text-right text-slate-900 tabular">{v}</span>
        </div>
      ))}
    </div>
  );
}
