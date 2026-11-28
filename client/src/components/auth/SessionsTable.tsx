import type { SessionRow } from '../../../../shared/accounts';
import { dateTime, timeAgo } from '../../lib/format';
import { Badge, Button, Empty, Table, Td, Th } from '../ui';

/** "Chrome on macOS" from a user-agent string (good enough to recognise your devices). */
export function deviceLabel(ua: string): string {
  if (!ua) return 'Unknown device';
  const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : /curl|node|undici/i.test(ua) ? 'Script' : 'Browser';
  const os = /iPhone|iPad/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Mac OS X|Macintosh/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : '';
  return os ? `${browser} on ${os}` : browser;
}

export function SessionsTable({ sessions, onRevoke, busy }: { sessions: SessionRow[]; onRevoke?: (id: number) => void; busy?: boolean }) {
  if (!sessions.length) return <Empty>No active sessions.</Empty>;
  return (
    <Table>
      <thead>
        <tr>
          <Th>Device</Th>
          <Th>IP address</Th>
          <Th>Last active</Th>
          <Th>Expires</Th>
          {onRevoke && <Th />}
        </tr>
      </thead>
      <tbody>
        {sessions.map((s) => (
          <tr key={s.id}>
            <Td>
              <span className="font-semibold text-slate-900">{deviceLabel(s.userAgent)}</span>
              <span className="ml-2 inline-flex gap-1">
                {s.current && <Badge tone="green">This device</Badge>}
                {s.remember && <Badge tone="slate">Remembered</Badge>}
              </span>
            </Td>
            <Td className="font-mono text-xs">{s.ip || '-'}</Td>
            <Td className="text-xs" title={dateTime(s.lastSeenAt)}>
              {timeAgo(s.lastSeenAt)}
            </Td>
            <Td className="text-xs">{dateTime(s.expiresAt)}</Td>
            {onRevoke && (
              <Td className="text-right">
                {!s.current && (
                  <Button size="sm" variant="secondary" disabled={busy} onClick={() => onRevoke(s.id)}>
                    Sign out
                  </Button>
                )}
              </Td>
            )}
          </tr>
        ))}
      </tbody>
    </Table>
  );
}
