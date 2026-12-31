#!/usr/bin/env node
// ============================================================================
// Mizan vendor-side release key generator — OFFLINE ONLY (slice 3)
// ============================================================================
// Run this on the VENDOR's air-gapped machine. It creates an Ed25519 release
// signing keypair. The PUBLIC key (base64 SPKI) is what clients pin as
// MIZAN_RELEASE_PUBLIC_KEY; the PRIVATE key never leaves the offline machine.
//
// Usage:   node client-owned/scripts/keygen-vendor.mjs [output-dir]
// Output:  release-signing.private.pkcs8.b64  (KEEP OFFLINE, vendor only)
//          release-signing.public.spki.b64    (ship to clients, pin at install)
//
// No network calls. No secrets printed to stdout.

import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const outDir = process.argv[2] ?? ".";
const { publicKey, privateKey } = generateKeyPairSync("ed25519");

const privateB64 = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
const publicB64 = publicKey.export({ format: "der", type: "spki" }).toString("base64");

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, "release-signing.private.pkcs8.b64"), privateB64 + "\n", { mode: 0o600 });
fs.writeFileSync(path.join(outDir, "release-signing.public.spki.b64"), publicB64 + "\n");

console.log(`Wrote (offline) to ${outDir}:`);
console.log("  release-signing.private.pkcs8.b64  — vendor ONLY, never ships");
console.log("  release-signing.public.spki.b64    — clients pin this as MIZAN_RELEASE_PUBLIC_KEY");
