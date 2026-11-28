// Checkboxes for permissions, grouped by app (like Django admin's permission widget).

import { PERMISSION_CODES, PERMISSIONS, type Permission } from '../../../../shared/constants';
import { useLive } from '../../lib/store';
import { cx } from '../ui';

const APPS = [...new Set(PERMISSION_CODES.map((p) => PERMISSIONS[p].app))];

/** Can the signed-in user give this permission to someone? (only what they have themselves) */
export function useGrantable(): (p: Permission) => boolean {
  const me = useLive((s) => s.user);
  return (p) => !!me && (me.isSuperuser || me.perms.includes(p));
}

export function PermissionPicker({ value, onChange, inherited = [], disabled, inheritedLabel = 'via group' }: { value: Permission[]; onChange: (v: Permission[]) => void; inherited?: Permission[]; disabled?: boolean; inheritedLabel?: string }) {
  const grantable = useGrantable();
  const set = new Set(value);
  const toggle = (p: Permission, on: boolean) => onChange(on ? PERMISSION_CODES.filter((x) => set.has(x) || x === p) : value.filter((x) => x !== p));
  const toggleApp = (app: string, on: boolean) => {
    const codes = PERMISSION_CODES.filter((p) => PERMISSIONS[p].app === app && (!on || grantable(p) || set.has(p)));
    onChange(on ? PERMISSION_CODES.filter((x) => set.has(x) || codes.includes(x)) : value.filter((x) => !codes.includes(x) || (!grantable(x) && set.has(x))));
  };
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {APPS.map((app) => {
        const codes = PERMISSION_CODES.filter((p) => PERMISSIONS[p].app === app);
        const all = codes.every((p) => set.has(p));
        return (
          <fieldset key={app} className="rounded-xl border border-slate-200 p-3">
            <legend className="px-1 text-xs font-semibold text-slate-500 uppercase">{app}</legend>
            {!disabled && (
              <button type="button" onClick={() => toggleApp(app, !all)} className="mb-1 text-[11px] font-semibold text-brand-700 hover:underline">
                {all ? 'Clear all' : 'Select all'}
              </button>
            )}
            <ul className="space-y-1">
              {codes.map((p) => {
                const via = inherited.includes(p) && !set.has(p);
                const locked = disabled || (!grantable(p) && !set.has(p));
                return (
                  <li key={p}>
                    <label className={cx('flex items-start gap-2 text-sm', locked ? 'cursor-not-allowed text-slate-400' : 'cursor-pointer text-slate-700')} title={!grantable(p) ? 'You can only give permissions you have yourself' : p}>
                      <input type="checkbox" className="mt-0.5 h-4 w-4 rounded border-slate-300 text-brand-600" checked={set.has(p) || via} disabled={locked || via} onChange={(e) => toggle(p, e.target.checked)} />
                      <span>
                        {PERMISSIONS[p].label}
                        {via && <span className="ml-1 text-[11px] text-slate-400">({inheritedLabel})</span>}
                      </span>
                    </label>
                  </li>
                );
              })}
            </ul>
          </fieldset>
        );
      })}
    </div>
  );
}
