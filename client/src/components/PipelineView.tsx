// Data-dependency pipeline for the latest frame of one vehicle. Each stage
// lights green / amber / red. Path B runs in parallel and can brake directly.

import type { Health, PipelineStatus } from '../../../shared/types';
import { STATUS } from '../lib/format';
import { cx } from './ui';

const STAGES: { key: keyof PipelineStatus; label: string; icon: string }[] = [
  { key: 'sources', label: 'Data sources', icon: '◉' },
  { key: 'validation', label: 'Validation, time sync & fusion', icon: '✓' },
  { key: 'features', label: 'Perception features', icon: '≋' },
  { key: 'model', label: 'AI model (Path A)', icon: '◈' },
  { key: 'decision', label: 'Safety decision', icon: '⚖' },
  { key: 'control', label: 'Vehicle control', icon: '⎈' },
  { key: 'log', label: 'Event log & monitoring', icon: '☰' },
];

const color = (h: Health) => (h === 'ok' ? STATUS.ok : h === 'warn' ? STATUS.warn : STATUS.crit);
const icon = (h: Health) => (h === 'ok' ? '✓' : h === 'warn' ? '!' : '✕');

function Stage({ label, glyph, status, detail }: { label: string; glyph: string; status: Health; detail: string }) {
  const c = color(status);
  return (
    <div className="relative min-w-0 flex-1 rounded-xl border bg-white p-2.5 shadow-sm transition-colors" style={{ borderColor: `${c}88`, backgroundColor: `${c}0f` }}>
      <div className="flex items-center justify-between gap-1">
        <span className="text-[13px] text-slate-500">{glyph}</span>
        <span className="grid h-4.5 w-4.5 place-items-center rounded-full px-1 text-[10px] font-bold" style={{ backgroundColor: c, color: status === 'warn' ? '#0b0b0b' : '#fff' }}>
          {icon(status)}
        </span>
      </div>
      <div className="mt-1 text-[12px] leading-tight font-semibold text-slate-900">{label}</div>
      <div className="mt-1 line-clamp-3 text-[11px] leading-snug text-slate-600" title={detail}>
        {detail}
      </div>
    </div>
  );
}

export default function PipelineView({ pipeline, pathB, pathBDetail, compact }: { pipeline: PipelineStatus | null; pathB: boolean; pathBDetail?: string; compact?: boolean }) {
  if (!pipeline) return <div className="text-sm text-slate-500">Waiting for the first frame...</div>;
  if (compact) {
    return (
      <div className="space-y-1">
        {STAGES.map((s) => {
          const st = pipeline[s.key];
          return (
            <div key={s.key} className="flex items-start gap-2 rounded-lg px-2 py-1.5" style={{ backgroundColor: `${color(st.status)}12` }}>
              <span className="mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded-full text-[9px] font-bold" style={{ backgroundColor: color(st.status), color: st.status === 'warn' ? '#0b0b0b' : '#fff' }}>
                {icon(st.status)}
              </span>
              <span className="w-36 shrink-0 text-xs font-semibold text-slate-800">{s.label}</span>
              <span className="min-w-0 truncate text-xs text-slate-600" title={st.detail}>
                {st.detail}
              </span>
            </div>
          );
        })}
        <div className={cx('flex items-center gap-2 rounded-lg px-2 py-1.5 text-xs', pathB ? 'bg-red-50' : 'bg-slate-50')}>
          <span className="grid h-4 w-4 place-items-center rounded-full text-[9px] font-bold text-white" style={{ backgroundColor: pathB ? STATUS.crit : STATUS.ok }}>
            B
          </span>
          <span className="w-36 shrink-0 font-semibold text-slate-800">Path B monitor</span>
          <span className="text-slate-600">{pathB ? 'EMERGENCY BRAKING' : 'armed'}</span>
        </div>
      </div>
    );
  }
  return (
    <div>
      <div className="flex items-stretch gap-1.5 overflow-x-auto pb-1">
        {STAGES.map((s, i) => (
          <div key={s.key} className="flex min-w-[118px] flex-1 items-stretch gap-1.5">
            <Stage label={s.label} glyph={s.icon} status={pipeline[s.key].status} detail={pipeline[s.key].detail} />
            {i < STAGES.length - 1 && <div className="flex items-center text-slate-300">›</div>}
          </div>
        ))}
      </div>
      <div className={cx('mt-2 flex items-center gap-3 rounded-xl border px-3 py-2 text-sm', pathB ? 'border-red-300 bg-red-50' : 'border-slate-200 bg-slate-50')}>
        <span className="grid h-6 w-6 place-items-center rounded-full text-xs font-bold text-white" style={{ backgroundColor: pathB ? STATUS.crit : STATUS.ok }}>
          B
        </span>
        <div className="min-w-0">
          <div className="font-semibold text-slate-900">Independent Safety Monitor (Path B) {pathB ? '- EMERGENCY BRAKING' : '- armed'}</div>
          <div className="text-xs text-slate-600">{pathBDetail ?? 'Raw radar + LiDAR → time-to-collision → brakes directly if TTC is below the threshold, without waiting for the AI model, for any obstacle class.'}</div>
        </div>
      </div>
    </div>
  );
}
