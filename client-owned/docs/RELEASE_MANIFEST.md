# Signed release manifest — exact schema

The update manifest is a JSON object signed with the vendor release key
(Ed25519). `cli deploy <bundle> <manifest.json>` validates it before deploying.

## Required fields

| Field             | Type   | Constraint |
|-------------------|--------|------------|
| `version`         | string | non-empty release version, e.g. `0.1.0-staging.6` |
| `artifactSha256`  | string | 64 lowercase hex chars — sha256 of the bundle tar.gz. **Canonical.** Legacy alias `bundleSha256` is accepted with a deprecation warning. |
| `releasedAt`      | string | parseable ISO-8601 timestamp, e.g. `2027-01-01T00:00:00Z` |
| `channel`         | string | exactly `"stable"` or `"beta"` |
| `signature`       | string | base64 Ed25519 signature over the canonical JSON of the manifest minus the `signature` field (keys sorted, no whitespace) |

## Optional fields

| Field                 | Type   | Constraint |
|-----------------------|--------|------------|
| `minPreviousVersion`  | string | minimum previous version allowed for in-place updates |
| `notes`               | string | human-readable release notes |

## Validation errors

Every error names the missing/invalid field and the expected type, e.g.

```
manifest invalid — artifactSha256: expected 64 lowercase hex characters (sha256 of the bundle)
manifest invalid — channel: expected "stable" or "beta"
```

## Complete example

```json
{
  "version": "0.1.0-staging.7",
  "artifactSha256": "ad52946e1a03aba19d01b45299d1386adeebe7593a47f7bcfcd661dc0b9e3571",
  "releasedAt": "2027-01-01T12:00:00Z",
  "channel": "stable",
  "minPreviousVersion": "0.1.0-staging.1",
  "notes": "slice-4 acceptance fixes",
  "signature": "BASE64_ED25519_SIGNATURE_OVER_CANONICAL_JSON"
}
```

Canonical JSON for signing: `JSON.stringify(payload, Object.keys(payload).sort())`
(no whitespace, keys sorted), UTF-8 bytes, signed with the Ed25519 private key
whose SPKI public key is pinned via `MIZAN_RELEASE_PUBLIC_KEY_FILE`.

Validate any manifest without deploying:

```
node client-owned/scripts/cli validate-manifest path/to/update-manifest.json
```
