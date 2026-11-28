// Accounts -> Groups: list, add, change (name, description, permissions, members), delete.

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import type { GroupRow, UserRow } from '../../../../shared/accounts';
import { PERMISSIONS, type Permission } from '../../../../shared/constants';
import { FormError, Label, TextInput } from '../../components/auth/AuthShell';
import { PermissionPicker, useGrantable } from '../../components/auth/PermissionPicker';
import { Badge, Button, Card, cx, Empty, inputCls, Modal, PermButton, Table, Td, Th, useCan } from '../../components/ui';
import { api } from '../../lib/api';
import { pushToast, useLive } from '../../lib/store';

export function GroupList() {
  const nav = useNavigate();
  const [groups, setGroups] = useState<GroupRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<GroupRow[]>('/admin/groups').then(setGroups).catch((e) => setError(e.message));
  }, []);
  return (
    <Card
      title="Groups"
      subtitle="A group is a set of permissions. Put users in groups instead of giving permissions one by one."
      actions={
        <PermButton perm="auth.add_group" size="sm" onClick={() => nav('/admin/groups/new')}>
          + Add group
        </PermButton>
      }
    >
      {error && <div className="mb-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800">{error}</div>}
      {groups === null ? (
        <p className="text-sm text-slate-500">Loading...</p>
      ) : groups.length === 0 ? (
        <Empty>No groups yet.</Empty>
      ) : (
        <Table>
          <thead>
            <tr>
              <Th>Name</Th>
              <Th>Description</Th>
              <Th>Permissions</Th>
              <Th>Members</Th>
            </tr>
          </thead>
          <tbody>
            {groups.map((g) => (
              <tr key={g.id} className="hover:bg-slate-50">
                <Td>
                  <Link to={`/admin/groups/${g.id}`} className="font-semibold text-brand-700 hover:underline">
                    {g.name}
                  </Link>
                </Td>
                <Td className="text-xs text-slate-600">{g.description}</Td>
                <Td className="tabular">{g.perms.length}</Td>
                <Td className="text-xs">{g.members.length ? g.members.map((m) => m.username).join(', ') : <span className="text-slate-400">none</span>}</Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </Card>
  );
}

export function GroupEdit() {
  const { id } = useParams();
  const isNew = id === 'new';
  const nav = useNavigate();
  const canEdit = useCan(isNew ? 'auth.add_group' : 'auth.change_group');
  const canDelete = useCan('auth.delete_group');
  const canChangeUsers = useCan('auth.change_user');
  const canViewUsers = useCan('auth.view_user');
  const canMembers = canChangeUsers && canViewUsers;
  const grantable = useGrantable();
  const me = useLive((s) => s.user)!;
  const [group, setGroup] = useState<GroupRow | null>(null);
  const [form, setForm] = useState({ name: '', description: '', perms: [] as Permission[], members: [] as number[] });
  const [users, setUsers] = useState<UserRow[]>([]);
  const [filter, setFilter] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [delModal, setDelModal] = useState(false);

  const load = useCallback(() => {
    if (isNew) return;
    api<GroupRow>(`/admin/groups/${id}`)
      .then((g) => {
        setGroup(g);
        setForm({ name: g.name, description: g.description, perms: g.perms, members: g.members.map((m) => m.id) });
      })
      .catch((e) => setError(e.message));
  }, [id, isNew]);
  useEffect(load, [load]);
  useEffect(() => {
    if (canMembers) api<UserRow[]>('/admin/users').then(setUsers).catch(() => {});
  }, [canMembers]);

  const allGrantable = form.perms.every(grantable);
  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const body = { name: form.name, description: form.description, perms: form.perms, ...(canMembers ? { members: form.members } : {}) };
      const g: GroupRow = isNew ? await api('/admin/groups', { body }) : await api(`/admin/groups/${id}`, { method: 'PATCH', body });
      pushToast({ severity: 'success', title: isNew ? 'Group created' : 'Group saved', message: g.name });
      if (isNew) nav(`/admin/groups/${g.id}`, { replace: true });
      else load();
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    setBusy(true);
    try {
      await api(`/admin/groups/${id}`, { method: 'DELETE' });
      pushToast({ severity: 'success', title: 'Group deleted', message: group?.name ?? '' });
      nav('/admin/groups', { replace: true });
    } catch (e: any) {
      setError(e.message);
      setDelModal(false);
    } finally {
      setBusy(false);
    }
  };

  if (!isNew && !group && !error) return <p className="text-sm text-slate-500">Loading...</p>;
  const shownUsers = users.filter((u) => !filter.trim() || `${u.username} ${u.firstName} ${u.lastName} ${u.email}`.toLowerCase().includes(filter.trim().toLowerCase()));

  return (
    <form onSubmit={save} className="space-y-5">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Link to="/admin/groups" className="font-semibold text-brand-700 hover:underline">
          ← Groups
        </Link>
        <span className="text-slate-400">/</span>
        <span className="font-semibold text-slate-900">{isNew ? 'New group' : group?.name}</span>
      </div>
      <FormError>{error}</FormError>
      <Card title="Group">
        <fieldset disabled={!canEdit} className="grid gap-3 sm:grid-cols-2">
          <div>
            <Label htmlFor="gname">Name</Label>
            <TextInput id="gname" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required />
          </div>
          <div>
            <Label htmlFor="gdesc">Description</Label>
            <TextInput id="gdesc" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
          </div>
        </fieldset>
      </Card>
      <Card title="Permissions" subtitle={`${form.perms.length} of ${Object.keys(PERMISSIONS).length} selected`}>
        <PermissionPicker value={form.perms} onChange={(perms) => setForm({ ...form, perms })} disabled={!canEdit} />
      </Card>
      <Card title="Members" subtitle={canMembers ? 'Tick the users who belong to this group.' : 'Changing members needs the permissions “View users” and “Change users”.'}>
        {!canMembers ? (
          <div className="flex flex-wrap gap-1.5">
            {group?.members.length ? group.members.map((m) => <Badge key={m.id} tone="brand">{m.username}</Badge>) : <span className="text-sm text-slate-500">No members.</span>}
          </div>
        ) : (
          <>
            <input className={`${inputCls} mb-3 max-w-xs`} placeholder="Filter users" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Filter users" />
            {!allGrantable && <p className="mb-2 text-xs text-amber-700">This group has permissions you do not have, so you cannot add new members to it.</p>}
            <div className="grid max-h-80 gap-1.5 overflow-auto sm:grid-cols-2 xl:grid-cols-3">
              {shownUsers.map((u) => {
                const on = form.members.includes(u.id);
                // Only a superuser can change a superuser's memberships.
                const manageable = me.isSuperuser || !u.isSuperuser;
                const disabled = !canEdit || !manageable || (!on && !allGrantable);
                return (
                  <label key={u.id} className={cx('flex items-center gap-2 rounded-lg border px-3 py-2 text-sm', on ? 'border-brand-300 bg-brand-50/50' : 'border-slate-200', disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer')}>
                    <input type="checkbox" checked={on} disabled={disabled} onChange={(e) => setForm({ ...form, members: e.target.checked ? [...form.members, u.id] : form.members.filter((x) => x !== u.id) })} className="h-4 w-4 rounded border-slate-300 text-brand-600" />
                    <span className="min-w-0 truncate">
                      <b className="text-slate-900">{u.username}</b> <span className="text-slate-500">{`${u.firstName} ${u.lastName}`.trim()}</span>
                    </span>
                    {!u.isActive && <Badge tone="slate">Disabled</Badge>}
                  </label>
                );
              })}
            </div>
          </>
        )}
      </Card>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" disabled={!canEdit || busy || form.name.trim().length < 2}>
          {busy ? 'Saving...' : isNew ? 'Create group' : 'Save changes'}
        </Button>
        <Button variant="secondary" onClick={() => nav('/admin/groups')}>
          Cancel
        </Button>
        <div className="flex-1" />
        {!isNew && canDelete && (
          <Button variant="danger" disabled={busy} onClick={() => setDelModal(true)}>
            Delete group
          </Button>
        )}
      </div>
      <Modal
        open={delModal}
        onClose={() => setDelModal(false)}
        title={`Delete the group ${group?.name}?`}
        footer={
          <>
            <Button variant="secondary" onClick={() => setDelModal(false)}>
              Cancel
            </Button>
            <Button variant="danger" disabled={busy} onClick={remove}>
              Delete group
            </Button>
          </>
        }
      >
        <p className="text-sm text-slate-600">{group?.members.length ? `${group.members.length} member(s) lose the permissions of this group. ` : ''}The users themselves are not deleted.</p>
      </Modal>
    </form>
  );
}
