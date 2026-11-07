// REST helper: adds the session token and turns error responses into exceptions.

import { setUser, useLive } from './store';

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
  if (res.status === 401) {
    setUser(null);
    throw new Error('Your session expired. Please log in again.');
  }
  const ct = res.headers.get('content-type') ?? '';
  const data = ct.includes('application/json') ? await res.json() : await res.text();
  if (!res.ok) throw new Error((data as any)?.error ?? res.statusText);
  return data as T;
}

export async function downloadFile(path: string, filename: string): Promise<void> {
  const token = useLive.getState().user?.token;
  const res = await fetch(`/api${path}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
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
