// ============================================================================
// Mizan client-owned deployment — credential encryption (slice 1)
// ============================================================================
// AES-256-GCM with a unique 12-byte nonce per secret and associated data
// (AAD) binding every ciphertext to this installation and its credential
// type. Losing MASTER_KEY means stored credentials cannot be recovered; the
// documented recovery is to reconnect each channel with fresh credentials.
//
// MASTER_KEY must be a 32-byte key: 64 hex digits or 24-char padded base64
// (`openssl rand -base64 32` output). It is stored as a Worker secret in the
// CLIENT's own hosting account and is never sent anywhere, never logged.

import type { DBLike } from "./db";

const encoder = new TextEncoder();

export const CREDENTIAL_AAD_VERSION = "mizan-client-owned:v1";

function base64Encode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64Decode(value: string): Uint8Array {
  return Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
}

export function credentialAad(installationId: string, credentialType: string): Uint8Array {
  return encoder.encode(`${CREDENTIAL_AAD_VERSION}:${installationId}:${credentialType}`);
}

/** MASTER_KEY (64 hex digits or base64 32-byte) → raw 32 bytes, shared with credential encryption. */
export async function importMasterKeyBytes(masterKey: string): Promise<Uint8Array> {
  const trimmed = masterKey.trim();
  let raw: Uint8Array;
  if (/^[0-9a-fA-F]{64}$/u.test(trimmed)) {
    raw = Uint8Array.from(trimmed.match(/.{2}/gu)!, (pair) => parseInt(pair, 16));
  } else {
    raw = base64Decode(trimmed);
  }
  if (raw.length !== 32) throw new Error("MASTER_KEY must decode to exactly 32 bytes (openssl rand -base64 32)");
  return raw;
}

/** Import MASTER_KEY (64 hex digits or base64 32-byte) as an AES-GCM key. */
export async function importMasterKey(masterKey: string): Promise<CryptoKey> {
  const raw = await importMasterKeyBytes(masterKey);
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

/** Encrypt a credential; returns base64(nonce || ciphertext) with AAD binding. */
export async function encryptCredential(
  plaintext: string,
  masterKey: string,
  installationId: string,
  credentialType: string,
): Promise<string> {
  const key = await importMasterKey(masterKey);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce, additionalData: credentialAad(installationId, credentialType) },
    key,
    encoder.encode(plaintext),
  );
  const combined = new Uint8Array(nonce.length + ciphertext.byteLength);
  combined.set(nonce, 0);
  combined.set(new Uint8Array(ciphertext), nonce.length);
  return base64Encode(combined);
}

/** Decrypt a credential envelope; fails on wrong key, wrong AAD, or tampering. */
export async function decryptCredential(
  envelope: string,
  masterKey: string,
  installationId: string,
  credentialType: string,
): Promise<string> {
  const key = await importMasterKey(masterKey);
  const combined = base64Decode(envelope);
  if (combined.length <= 12) throw new Error("Invalid credential envelope");
  const nonce = combined.slice(0, 12);
  const ciphertext = combined.slice(12);
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: nonce, additionalData: credentialAad(installationId, credentialType) },
    key,
    ciphertext,
  );
  return new TextDecoder().decode(plaintext);
}

/** Store or update one credential row, fully encrypted. Never logs plaintext. */
export async function storeCredential(
  env: { DB: DBLike; MASTER_KEY: string },
  installationId: string,
  credentialType: string,
  plaintext: string,
): Promise<void> {
  const ciphertext = await encryptCredential(plaintext, env.MASTER_KEY, installationId, credentialType);
  const now = Math.floor(Date.now() / 1000);
  await env.DB.prepare(
    `INSERT INTO encrypted_credentials (id, installation_id, credential_type, ciphertext, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (installation_id, credential_type)
     DO UPDATE SET ciphertext = excluded.ciphertext, updated_at = excluded.updated_at`,
  ).bind(crypto.randomUUID(), installationId, credentialType, ciphertext, now, now).run();
}

/** Read back one credential. Wrong MASTER_KEY or corrupted rows throw. */
export async function readCredential(
  env: { DB: DBLike; MASTER_KEY: string },
  installationId: string,
  credentialType: string,
): Promise<string | null> {
  const row = await env.DB.prepare(
    `SELECT ciphertext FROM encrypted_credentials WHERE installation_id = ? AND credential_type = ?`,
  ).bind(installationId, credentialType).first<{ ciphertext: string }>();
  if (!row) return null;
  return decryptCredential(row.ciphertext, env.MASTER_KEY, installationId, credentialType);
}
