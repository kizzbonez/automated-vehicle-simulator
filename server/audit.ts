// Audit log: who did what, when. System actions (self-training loop, OTA
// stages, automatic rollbacks) are logged with actor "system".

import { db } from './db';
import { broadcast } from './hub';

export interface Actor {
  name: string;
  role: string;
}

export const SYSTEM: Actor = { name: 'system', role: 'system' };

const insert = db.prepare('INSERT INTO audit_log (ts, actor, role, action, target, details) VALUES (?, ?, ?, ?, ?, ?)');

export function audit(actor: Actor, action: string, target: string, details: Record<string, unknown> = {}): void {
  const ts = Date.now();
  const info = insert.run(ts, actor.name, actor.role, action, target, JSON.stringify(details));
  broadcast('audit', { id: Number(info.lastInsertRowid), ts, actor: actor.name, role: actor.role, action, target, details });
}
