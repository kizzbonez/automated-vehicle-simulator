// Small design-system primitives used by every page (Tailwind).

import { useEffect, useState, type ReactNode } from 'react';
import { hasPerm, PERMISSIONS, type Permission } from '../../../shared/constants';
import type { Health } from '../../../shared/types';
import { DECISION_COLOR, STATUS } from '../lib/format';
import { useLive } from '../lib/store';

export function cx(...c: (string | false | null | undefined)[]): string {
  return c.filter(Boolean).join(' ');
}

export function Card({ title, subtitle, actions, children, className, bodyClass, id }: { title?: ReactNode; subtitle?: ReactNode; actions?: ReactNode; children?: ReactNode; className?: string; bodyClass?: string; id?: string }) {
  return (
    <section id={id} className={cx('rounded-2xl border border-slate-200/80 bg-white shadow-[0_1px_2px_rgba(15,23,42,0.04),0_4px_16px_-8px_rgba(15,23,42,0.08)]', className)}>
      {(title || actions) && (
        <header className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-100 px-5 py-3.5">
          <div className="min-w-0">
            {title && <h2 className="text-[0.95rem] font-semibold tracking-tight text-slate-900">{title}</h2>}
            {subtitle && <p className="mt-0.5 text-xs text-slate-500">{subtitle}</p>}
          </div>
          {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
        </header>
      )}
      <div className={cx('p-5', bodyClass)}>{children}</div>
    </section>
  );
}

export function Kpi({ label, value, sub, tone = 'default', icon }: { label: string; value: ReactNode; sub?: ReactNode; tone?: 'default' | 'ok' | 'warn' | 'crit' | 'brand'; icon?: ReactNode }) {
  const ring = { default: 'bg-slate-100 text-slate-600', ok: 'bg-emerald-50 text-emerald-700', warn: 'bg-amber-50 text-amber-700', crit: 'bg-red-50 text-red-700', brand: 'bg-brand-50 text-brand-700' }[tone];
  return (
    <div className="rounded-2xl border border-slate-200/80 bg-white p-4 shadow-[0_1px_2px_rgba(15,23,42,0.04)]">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-slate-500">{label}</span>
        {icon && <span className={cx('grid h-7 w-7 place-items-center rounded-lg text-sm', ring)}>{icon}</span>}
      </div>
      <div className="mt-2 text-2xl font-semibold tracking-tight text-slate-900">{value}</div>
      {sub && <div className="mt-1 text-xs text-slate-500">{sub}</div>}
    </div>
  );
}

export function Badge({ children, tone = 'slate', className }: { children: ReactNode; tone?: 'slate' | 'green' | 'amber' | 'red' | 'blue' | 'violet' | 'brand' | 'orange'; className?: string }) {
  const t = {
    slate: 'bg-slate-100 text-slate-700 ring-slate-200',
    green: 'bg-emerald-50 text-emerald-800 ring-emerald-200',
    amber: 'bg-amber-50 text-amber-800 ring-amber-200',
    red: 'bg-red-50 text-red-800 ring-red-200',
    blue: 'bg-blue-50 text-blue-800 ring-blue-200',
    violet: 'bg-violet-50 text-violet-800 ring-violet-200',
    brand: 'bg-brand-50 text-brand-800 ring-brand-200',
    orange: 'bg-orange-50 text-orange-800 ring-orange-200',
  }[tone];
  return <span className={cx('inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-semibold ring-1 ring-inset', t, className)}>{children}</span>;
}

const DECISION_ICON: Record<string, string> = { PROCEED: '●', DEGRADED: '▲', EMERGENCY: '■' };

/** Decision badge: status colour + icon + label (never colour alone). */
export function DecisionBadge({ decision, size = 'sm' }: { decision: string | null | undefined; size?: 'sm' | 'lg' }) {
  if (!decision) return <span className="text-slate-400">-</span>;
  const color = DECISION_COLOR[decision] ?? '#64748b';
  const big = size === 'lg';
  return (
    <span className={cx('inline-flex items-center gap-1.5 rounded-full font-semibold ring-1 ring-inset', big ? 'px-3 py-1 text-sm' : 'px-2 py-0.5 text-[11px]')} style={{ backgroundColor: `${color}1a`, color: '#0f172a', boxShadow: `inset 0 0 0 1px ${color}66` }}>
      <span style={{ color }} className={big ? 'text-sm' : 'text-[10px]'}>
        {DECISION_ICON[decision]}
      </span>
      {decision}
    </span>
  );
}

export function HealthDot({ status, label }: { status: Health; label?: string }) {
  const color = status === 'ok' ? STATUS.ok : status === 'warn' ? STATUS.warn : STATUS.crit;
  const icon = status === 'ok' ? '✓' : status === 'warn' ? '!' : '✕';
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className="grid h-4 w-4 place-items-center rounded-full text-[9px] font-bold text-white" style={{ backgroundColor: color, color: status === 'warn' ? '#0b0b0b' : '#fff' }}>
        {icon}
      </span>
      {label && <span className="text-sm text-slate-700">{label}</span>}
    </span>
  );
}

export function QualityBadge({ status }: { status: string }) {
  const map: Record<string, ['green' | 'blue' | 'amber' | 'orange' | 'red', string]> = {
    pass: ['green', 'pass'],
    corrected: ['blue', 'corrected'],
    investigate: ['amber', 'investigate'],
    quarantine: ['orange', 'quarantine'],
    reject: ['red', 'reject'],
    correct: ['blue', 'correct'],
  };
  const [tone, label] = map[status] ?? ['slate' as any, status];
  return <Badge tone={tone}>{label}</Badge>;
}

export function Button({ children, onClick, variant = 'primary', size = 'md', disabled, title, type = 'button', className }: { children: ReactNode; onClick?: () => void; variant?: 'primary' | 'secondary' | 'danger' | 'ghost' | 'warn'; size?: 'sm' | 'md'; disabled?: boolean; title?: string; type?: 'button' | 'submit'; className?: string }) {
  const v = {
    primary: 'bg-brand-600 text-white hover:bg-brand-700 shadow-sm',
    secondary: 'bg-white text-slate-800 ring-1 ring-inset ring-slate-300 hover:bg-slate-50',
    danger: 'bg-red-600 text-white hover:bg-red-700 shadow-sm',
    warn: 'bg-amber-500 text-slate-900 hover:bg-amber-400 shadow-sm',
    ghost: 'text-slate-600 hover:bg-slate-100',
  }[variant];
  return (
    <button type={type} title={title} disabled={disabled} onClick={onClick} className={cx('inline-flex items-center justify-center gap-1.5 rounded-lg font-semibold transition disabled:cursor-not-allowed disabled:opacity-45', size === 'sm' ? 'px-2.5 py-1 text-xs' : 'px-3.5 py-2 text-sm', v, className)}>
      {children}
    </button>
  );
}

/** Button that is disabled (with an explanation) when the user lacks a permission. */
export function PermButton(props: Parameters<typeof Button>[0] & { perm: Permission }) {
  const allowed = useCan(props.perm);
  const { perm: _perm, ...rest } = props;
  return <Button {...rest} disabled={props.disabled || !allowed} title={allowed ? props.title : `You need the permission "${PERMISSIONS[props.perm].label}" (ask an administrator)`} />;
}

export function useCan(perm: Permission): boolean {
  const user = useLive((s) => s.user);
  return hasPerm(user, perm);
}

export function Toggle({ checked, onChange, label, description, disabled }: { checked: boolean; onChange: (v: boolean) => void; label?: ReactNode; description?: ReactNode; disabled?: boolean }) {
  return (
    <label className={cx('flex items-start gap-3', disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer')}>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className={cx('relative mt-0.5 inline-flex h-5 w-9 shrink-0 rounded-full transition', checked ? 'bg-brand-600' : 'bg-slate-300')}
      >
        <span className={cx('absolute top-0.5 h-4 w-4 rounded-full bg-white shadow transition', checked ? 'left-[18px]' : 'left-0.5')} />
      </button>
      {(label || description) && (
        <span className="min-w-0">
          {label && <span className="block text-sm font-medium text-slate-800">{label}</span>}
          {description && <span className="block text-xs text-slate-500">{description}</span>}
        </span>
      )}
    </label>
  );
}

export function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1 block text-xs font-semibold text-slate-600">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-[11px] text-slate-500">{hint}</span>}
    </label>
  );
}

const fieldBase = 'rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900 shadow-sm outline-none focus:border-brand-500 focus:ring-2 focus:ring-brand-100';
export const inputCls = 'w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900 shadow-sm outline-none focus:border-brand-500 focus:ring-2 focus:ring-brand-100';

export function Select({ value, onChange, options, className }: { value: string; onChange: (v: string) => void; options: (string | { value: string; label: string })[]; className?: string }) {
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} className={cx(fieldBase, 'pr-8', className)}>
      {options.map((o) => {
        const opt = typeof o === 'string' ? { value: o, label: o } : o;
        return (
          <option key={opt.value} value={opt.value}>
            {opt.label}
          </option>
        );
      })}
    </select>
  );
}

export function Slider({ value, min, max, step = 1, onChange, format }: { value: number; min: number; max: number; step?: number; onChange: (v: number) => void; format?: (v: number) => string }) {
  return (
    <div className="flex items-center gap-3">
      <input type="range" min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} className="w-full accent-[#0d9488]" />
      <span className="w-20 shrink-0 text-right text-sm font-semibold tabular text-slate-800">{format ? format(value) : value}</span>
    </div>
  );
}

export function Modal({ open, onClose, title, children, footer }: { open: boolean; onClose: () => void; title: ReactNode; children: ReactNode; footer?: ReactNode }) {
  useEffect(() => {
    const h = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [onClose]);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-[1000] grid place-items-center bg-slate-900/40 p-4 backdrop-blur-[2px]" onMouseDown={onClose}>
      <div className="w-full max-w-lg rounded-2xl bg-white shadow-2xl" onMouseDown={(e) => e.stopPropagation()}>
        <div className="border-b border-slate-100 px-5 py-4 text-base font-semibold">{title}</div>
        <div className="max-h-[70vh] overflow-auto px-5 py-4">{children}</div>
        {footer && <div className="flex justify-end gap-2 border-t border-slate-100 px-5 py-3">{footer}</div>}
      </div>
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50/50 px-4 py-8 text-center text-sm text-slate-500">{children}</div>;
}

export function Tabs<T extends string>({ value, onChange, tabs }: { value: T; onChange: (v: T) => void; tabs: { value: T; label: ReactNode }[] }) {
  return (
    <div className="inline-flex rounded-xl bg-slate-100 p-1">
      {tabs.map((t) => (
        <button key={t.value} onClick={() => onChange(t.value)} className={cx('rounded-lg px-3 py-1.5 text-sm font-semibold transition', value === t.value ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-800')}>
          {t.label}
        </button>
      ))}
    </div>
  );
}

export function Table({ children, className, maxHeight }: { children: ReactNode; className?: string; maxHeight?: number }) {
  return (
    <div className={cx('overflow-auto rounded-xl border border-slate-200', className)} style={maxHeight ? { maxHeight } : undefined}>
      <table className="w-full border-collapse text-left text-sm">{children}</table>
    </div>
  );
}

export function Th({ children, className }: { children?: ReactNode; className?: string }) {
  return <th className={cx('sticky top-0 z-[1] whitespace-nowrap border-b border-slate-200 bg-slate-50 px-3 py-2 text-[11px] font-semibold tracking-wide text-slate-500 uppercase', className)}>{children}</th>;
}

export function Td({ children, className, colSpan, title }: { children?: ReactNode; className?: string; colSpan?: number; title?: string }) {
  return (
    <td colSpan={colSpan} title={title} className={cx('border-b border-slate-100 px-3 py-2 align-top text-slate-700', className)}>
      {children}
    </td>
  );
}

export function ProgressBar({ value, tone = 'brand' }: { value: number; tone?: 'brand' | 'ok' | 'warn' | 'crit' }) {
  const c = { brand: 'bg-brand-500', ok: 'bg-[#0ca30c]', warn: 'bg-[#fab219]', crit: 'bg-[#d03b3b]' }[tone];
  return (
    <div className="h-2 w-full overflow-hidden rounded-full bg-slate-100">
      <div className={cx('h-full rounded-full transition-all', c)} style={{ width: `${Math.max(0, Math.min(100, value * 100))}%` }} />
    </div>
  );
}

/** Re-render every `ms` (for "updated 2s ago" style text). */
export function useNow(ms = 1000): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

export function SectionNote({ children }: { children: ReactNode }) {
  return <div className="rounded-xl border border-blue-100 bg-blue-50/60 px-4 py-3 text-sm text-blue-900">{children}</div>;
}

export function Mono({ children, className }: { children: ReactNode; className?: string }) {
  return <span className={cx('font-mono text-[12px]', className)}>{children}</span>;
}
