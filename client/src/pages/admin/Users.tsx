// Accounts -> Users: search, filter and open users (like Django admin's user list).

import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import type { GroupRow, UserRow } from '../../../../shared/accounts';
import { Badge, Card, Empty, inputCls, PermButton, Select, Table, Td, Th, useCan } from '../../components/ui';
import { api } from '../../lib/api';
import { dateTime, timeAgo } from '../../lib/format';

export function UserStatus({ u }: { u: UserRow }) {
  return (
    <span className="inline-flex flex-wrap gap-1">
      {u.isActive ? <Badge tone="green">Active</Badge> : <Badge tone="slate">Disabled</Badge>}
      {u.isSuperuser && <Badge tone="violet">Superuser</Badge>}
      {u.lockedUntil && <Badge tone="red">Locked</Badge>}
      {!u.hasPassword && <Badge tone="amber">No password yet</Badge>}
    </span>
  );
}

export default function Users() {
  const nav = useNavigate();
  const canGroups = useCan('auth.view_group');
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('');
  const [group, setGroup] = useState('');
  const [users, setUsers] = useState<UserRow[] | null>(null);
  const [groups, setGroups] = useState<GroupRow[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (canGroups) api<GroupRow[]>('/admin/groups').then(setGroups).catch(() => {});
  }, [canGroups]);
  useEffect(() => {
    const t = setTimeout(() => {
      const params = new URLSearchParams({ q, status, group });
      api<UserRow[]>(`/admin/users?${params}`)
        .then((u) => {
          setUsers(u);
          setError(null);
        })
        .catch((e) => setError(e.message));
    }, 200);
    return () => clearTimeout(t);
  }, [q, status, group]);

  return (
    <Card
      title="Users"
      subtitle="Accounts that can sign in. Permissions come from groups and from permissions given directly."
      actions={
        <PermButton perm="auth.add_user" size="sm" onClick={() => nav('/admin/users/new')}>
          + Add user
        </PermButton>
      }
    >
      <div className="mb-4 flex flex-wrap gap-2">
        <input className={`${inputCls} max-w-xs`} placeholder="Search username, name, email" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search users" />
        <Select
          value={status}
          onChange={setStatus}
          options={[
            { value: '', label: 'All users' },
            { value: 'active', label: 'Active' },
            { value: 'inactive', label: 'Disabled' },
            { value: 'superuser', label: 'Superusers' },
            { value: 'locked', label: 'Locked out' },
          ]}
        />
        {canGroups && <Select value={group} onChange={setGroup} options={[{ value: '', label: 'Any group' }, ...groups.map((g) => ({ value: String(g.id), label: g.name }))]} />}
      </div>
      {error && <div className="mb-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800">{error}</div>}
      {users === null ? (
        <p className="text-sm text-slate-500">Loading...</p>
      ) : users.length === 0 ? (
        <Empty>No users match.</Empty>
      ) : (
        <Table>
          <thead>
            <tr>
              <Th>Username</Th>
              <Th>Name</Th>
              <Th>Email</Th>
              <Th>Groups</Th>
              <Th>Status</Th>
              <Th>Last sign-in</Th>
            </tr>
          </thead>
          <tbody>
            {users.map((u) => (
              <tr key={u.id} className="hover:bg-slate-50">
                <Td>
                  <Link to={`/admin/users/${u.id}`} className="font-semibold text-brand-700 hover:underline">
                    {u.username}
                  </Link>
                </Td>
                <Td>{`${u.firstName} ${u.lastName}`.trim() || <span className="text-slate-400">-</span>}</Td>
                <Td className="text-xs">{u.email || <span className="text-slate-400">no email</span>}</Td>
                <Td>
                  <span className="inline-flex flex-wrap gap-1">
                    {u.groups.map((g) => (
                      <Badge key={g.id} tone="brand">
                        {g.name}
                      </Badge>
                    ))}
                  </span>
                </Td>
                <Td>
                  <UserStatus u={u} />
                </Td>
                <Td className="text-xs whitespace-nowrap" title={dateTime(u.lastLogin)}>
                  {u.lastLogin ? timeAgo(u.lastLogin) : 'never'}
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </Card>
  );
}
