// Package signing for OTA updates. The "cloud" holds an Ed25519 private key;
// every vehicle holds the matching public key. A vehicle installs a package
// only if (1) the SHA-256 of the payload it received equals the hash in the
// manifest, (2) the manifest signature is valid, and (3) the version is newer
// than what it runs (unless the signed manifest says it is an authorised rollback).

import crypto from 'node:crypto';
import { kvGet, kvSet } from '../db';

interface KeyPair {
  publicKey: string;
  privateKey: string;
}

let keys: KeyPair | null = null;

function getKeys(): KeyPair {
  if (keys) return keys;
  const saved = kvGet<KeyPair | null>('signing_keys', null);
  if (saved) {
    keys = saved;
    return keys;
  }
  const kp = crypto.generateKeyPairSync('ed25519');
  keys = {
    publicKey: kp.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKey: kp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
  kvSet('signing_keys', keys);
  return keys;
}

export interface Manifest {
  type: 'model' | 'map' | 'parking';
  version: string;
  sha256: string;
  size: number;
  created_at: number;
  rollback: boolean;
  description: string;
}

export function canonical(m: Manifest): string {
  return JSON.stringify({ type: m.type, version: m.version, sha256: m.sha256, size: m.size, created_at: m.created_at, rollback: m.rollback, description: m.description });
}

export function sha256(data: string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function signManifest(m: Manifest): string {
  return crypto.sign(null, Buffer.from(canonical(m)), getKeys().privateKey).toString('base64');
}

export function verifyManifest(m: Manifest, signature: string): boolean {
  try {
    return crypto.verify(null, Buffer.from(canonical(m)), getKeys().publicKey, Buffer.from(signature, 'base64'));
  } catch {
    return false;
  }
}

export function publicKeyFingerprint(): string {
  return sha256(getKeys().publicKey).slice(0, 16);
}
