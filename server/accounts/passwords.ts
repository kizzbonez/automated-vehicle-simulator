// Password hashing with scrypt (Node's built-in crypto). Stored as
//   scrypt$<N>$<r>$<p>$<salt base64>$<hash base64>
// Asynchronous, so hashing never blocks the 10 Hz fleet simulation.
// An "unusable" password (invited users, or set unusable by an admin) starts with "!".

import crypto from 'node:crypto';

const N = 2 ** 15;
const R = 8;
const P = 1;
const KEYLEN = 32;
const MAXMEM = 128 * N * R * 2;

function scrypt(password: string, salt: Buffer, n: number, r: number, p: number, keylen: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password.normalize('NFKC'), salt, keylen, { N: n, r, p, maxmem: Math.max(MAXMEM, 128 * n * r * 2) }, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, N, R, P, KEYLEN);
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64')}$${key.toString('base64')}`;
}

export function unusablePassword(): string {
  return `!${crypto.randomBytes(18).toString('base64url')}`;
}

export function isUsable(stored: string | null | undefined): boolean {
  return !!stored && stored.startsWith('scrypt$');
}

/** Constant-time check. Unknown / unusable hashes still cost one scrypt run (no timing hint). */
export async function verifyPassword(password: string, stored: string | null | undefined): Promise<boolean> {
  const parts = (stored ?? '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') {
    await scrypt(password, crypto.randomBytes(16), N, R, P, KEYLEN);
    return false;
  }
  const [, n, r, p, saltB64, hashB64] = parts;
  const expected = Buffer.from(hashB64, 'base64');
  const key = await scrypt(password, Buffer.from(saltB64, 'base64'), Number(n), Number(r), Number(p), expected.length);
  return key.length === expected.length && crypto.timingSafeEqual(key, expected);
}

/** True when the stored hash uses weaker parameters than today's (re-hash after a login). */
export function needsRehash(stored: string): boolean {
  const parts = stored.split('$');
  return parts[0] === 'scrypt' && (Number(parts[1]) < N || Number(parts[2]) < R);
}

/** Random URL-safe token and its SHA-256 (only the hash is stored). */
export function newToken(bytes = 32): { token: string; hash: string } {
  const token = crypto.randomBytes(bytes).toString('base64url');
  return { token, hash: sha256(token) };
}

export function sha256(s: string): string {
  return crypto.createHash('sha256').update(s).digest('hex');
}

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
