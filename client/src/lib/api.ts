// REST helper: adds the session token and turns error responses into exceptions.

import { setUser, useLive } from './store';

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function api<T = any>(path: string, opts: { method?: string; body?: unknown; text?: string } = {}): Promise<T> {
  const token = useLive.getState().user?.token;
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  let body: BodyInit | undefined;
  if (opts.text !== undefined) {
    headers['Content-Type'] = 'text/csv';
    body = opts.text;
  } else if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  const res = await fetch(`/api${path}`, { method: opts.method ?? (body ? 'POST' : 'GET'), headers, body });
  if (res.status === 401 && token) {
    // The session ended (expired, signed out elsewhere, password changed, account disabled).
    setUser(null);
    throw new ApiError(401, 'Your session ended. Please sign in again.');
  }
  const ct = res.headers.get('content-type') ?? '';
  const data = ct.includes('application/json') ? await res.json() : await res.text();
  if (!res.ok) throw new ApiError(res.status, (data as any)?.error ?? res.statusText);
  return data as T;
}

/** Sign out on the server (ends this session) and forget it in the browser. */
export async function signOut(): Promise<void> {
  try {
    await api('/auth/logout', { body: {} });
  } catch {
    /* already signed out */
  }
  setUser(null);
}

/** Reload the signed-in user (groups / permissions may have changed). */
export async function refreshMe(): Promise<void> {
  const cur = useLive.getState().user;
  if (!cur) return;
  try {
    const me = await api('/auth/me');
    setUser({ ...me, remember: cur.remember });
  } catch {
    /* 401 already signed out */
  }
}

export async function downloadFile(path: string, filename: string): Promise<void> {
  const token = useLive.getState().user?.token;
  const res = await fetch(`/api${path}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  if (res.status === 401 && token) setUser(null);
  if (!res.ok) throw new Error(`Download failed (${res.status})`);
  const blob = await res.blob();
  saveBlob(blob, filename);
}

export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
