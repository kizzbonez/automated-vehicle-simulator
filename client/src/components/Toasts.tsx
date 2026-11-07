import { useLive } from '../lib/store';
import { cx } from './ui';

const STYLE = {
  critical: { bar: 'bg-[#d03b3b]', icon: '■', label: 'Critical' },
  warning: { bar: 'bg-[#fab219]', icon: '▲', label: 'Warning' },
  info: { bar: 'bg-[#2a78d6]', icon: 'i', label: 'Info' },
  success: { bar: 'bg-[#0ca30c]', icon: '✓', label: 'Success' },
};

export default function Toasts() {
  const toasts = useLive((s) => s.toasts);
  return (
    <div className="pointer-events-none fixed right-4 bottom-4 z-[2000] flex w-[380px] max-w-[calc(100vw-2rem)] flex-col gap-2">
      {toasts.map((t) => {
        const s = STYLE[t.severity];
        return (
          <div key={t.id} className="toast-in pointer-events-auto flex overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xl">
            <div className={cx('w-1.5 shrink-0', s.bar)} />
            <div className="min-w-0 flex-1 px-3.5 py-2.5">
              <div className="flex items-center gap-2 text-[11px] font-bold tracking-wide text-slate-500 uppercase">
                <span>{s.icon}</span> {s.label}
              </div>
              <div className="text-sm font-semibold text-slate-900">{t.title}</div>
              <div className="line-clamp-2 text-xs text-slate-600">{t.message}</div>
            </div>
            <button className="px-3 text-slate-400 hover:text-slate-700" onClick={() => useLive.setState((st) => ({ toasts: st.toasts.filter((x) => x.id !== t.id) }))}>
              ×
            </button>
          </div>
        );
      })}
    </div>
  );
}
