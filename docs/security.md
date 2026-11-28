# Security model and limitations

## Access modes

Demo Mode is intentionally open. There is no login, no invite check, and no shared server state; records and file blobs stay in the browser that created them. Do not use it for sensitive personal information.

Cloud Mode is invite-code gated by default. Clients send `X-Sky-Vault-Invite` on protected requests. A code maps to `viewer`, `editor`, or `admin`; reads require viewer, mutations require editor, and settings patch, export/import, demo seed/reset, workspace clear, backups/restore/list, maintenance cleanup, audit, and metrics require admin. Missing invites return `401 AUTH_REQUIRED`, invalid codes return `401 INVALID_INVITE_CODE`, and insufficient roles return `403 INSUFFICIENT_ROLE`. `AUTH_REQUIRED=false` explicitly makes Cloud Mode open and should only be used for disposable deployments. Invites are shared bearer credentials, not personal accounts; treat them like passwords and rotate them by redeploying with a new `INVITE_CODES` value.

`GET /api/health` is public and reports the effective requirement, role list, and `invite-code` method. It does not expose codes. If Cloud Mode requires auth and no valid `INVITE_CODES` are configured, a clear configuration problem makes health `configured: false` and non-health routes return `503`.

## Identity and attribution

Invite codes are stored only as SHA-256 hashes parsed from the server-only `INVITE_CODES` JSON array. Comparison uses `timingSafeEqual`; raw codes are never logged or returned. `POST /api/auth/verify` and `GET /api/auth/me` return `{ role, label, principalKey, memberId? }`, where `principalKey` is the code hash.

An invite with a `memberId` overrides any client-reported actor for activity records and sets `identityVerified: true` plus `actorRole`. An invite without `memberId`, and every request in Demo Mode, keeps the reported teammate label and leaves `identityVerified: false`. This is verified attribution to a configured member ID, not proof of a human identity.

## Controls in the implementation

- Firestore client rules deny direct unauthenticated access. The Firestore Admin SDK is initialized only in the Express server.
- GCS objects are private and accessed with short-lived signed URLs. Clients do not submit arbitrary object paths for download; the service resolves paths from existing document metadata.
- Upload metadata is validated server-side for allowed extension, MIME type, content signature, and maximum size. An optional client SHA-256 is checked only after the API reads the stored bytes; missing checksums are treated as legacy unverified. The server computes and stores SHA-256 at finalize. Signature scanning validates file signatures and checksums, not viruses.
- Replaced files use version records and configured retention. A failed metadata commit, size mismatch, checksum mismatch, or scanner rejection deletes the new pending object and either marks a new document failed or preserves the prior ready document.
- Soft-deleted documents are excluded from signed-download and version APIs. Cloud imports rebuild canonical object paths from server data and discard file bytes because JSON exports do not contain them; client-supplied object paths are never converted into signed URLs or restore targets.
- API JSON bodies are limited to 1 MB. The API applies Zod validation, Helmet headers, conservative request limiting, and safe generic production error responses.
- Cloud configuration errors are explicit and do not switch to a temporary memory store.
- Routine delete actions use soft deletion where supported and user confirmation. Import and workspace clear require explicit confirmation strings.
- Patches may include `expectedUpdatedAt`. A mismatch returns `409 CONFLICT` and leaves the stored record untouched. `error.details` includes `expectedUpdatedAt`, `currentUpdatedAt`, sanitized `current`/`submitted` field objects, and the API `path`; sensitive-looking keys such as tokens, credentials, passwords, signatures, and invite fields are omitted. Omitting `expectedUpdatedAt` keeps the previous last-write-wins behavior.
- Import, workspace clear, demo reset, and backup restore create backups before changing records. Byte-inclusive backups store a small Firestore pointer plus a checksummed `backups/{id}/manifest.json` and deduplicated file bytes; restore verifies the manifest hash, every file checksum and signature, writes bytes to canonical server-generated paths, and verifies bytes after writing. `dryRun: true` verifies without mutation. Legacy metadata-only backups keep their previous behavior.
- Cleanup deletes expired `backups/{id}/` prefixes before removing pointers, including noncurrent object versions, and skips backups with an active restore in the current process. Pending-upload cleanup only deletes objects under the server-generated `pending/uploads/` prefix, only after the configured TTL, and never paths referenced by ready documents or retained versions. Signed URL tokens are expired during cleanup; this does not revoke URLs already issued to clients.
- `GET /api/workspace/backup-policy` reads bucket metadata only. It reports versioning, noncurrent lifecycle, retention, public access prevention, uniform bucket access, location, storage class, and soft-delete findings; the application never enables, locks, or mutates bucket settings.
- Request logs are structured JSON with `requestId`, method, route template, status, `durationMs`, role, and hashed `principalKey` only. Headers, bodies, signed URLs, mock tokens, and raw invite codes are not logged. API errors are logged as structured events without raw error objects.
- Security audit entries are written to a separate `securityAuditLog` collection, are exposed only through admin `GET /api/audit`, and expire after `AUDIT_RETENTION_DAYS` during maintenance cleanup. They are outside workspace export, backups, and clear.

## Limits

Audit writes are issued when a response finishes. On serverless runtimes, work scheduled after the response is best-effort, so verify audit delivery in deployment logs before treating the log as a complete compliance trail. The global rate limiter, per-invite `PER_PRINCIPAL_RATE_LIMIT`, and `GET /api/metrics` counters are process-memory based and best-effort when serverless functions scale across instances.
 Metrics are per-instance counters, not a fleet-wide audit or SIEM. Audit entries are server-side records, but access to them depends on invite confidentiality and the deployed Firestore/IAM configuration; they are not tamper-proof against an admin invite holder. Cleanup does not revoke signed URLs already issued to clients. The public Demo Mode and any Cloud deployment with `AUTH_REQUIRED=false` are not suitable for confidential data. Cloud bucket CORS, IAM scope, public-access prevention, billing controls, and Firestore location must be configured by the project owner and reviewed in Google Cloud. Signed URLs are bearer links until expiration; avoid forwarding them.

JSON exports and metadata-only backups contain structured records only, not file bytes or audit entries; restoring them after Cloud Storage object deletion cannot recover bytes. Byte-inclusive backups omit credentials and audit entries but include ready document and retained version bytes, and their Firestore pointers stay small. Checksum verification, preflight, and restore read whole objects through the API, so serverless memory/time limits and Firestore/GCS operation costs apply. The active-restore cleanup guard is process-local; multiple serverless instances need external coordination for long restores. No real GCP verification has been performed in this checkout; the smoke test must be run with owner-provided credentials before making that claim.
