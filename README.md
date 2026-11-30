# Sky Vault

**Your Academic Universe, Organized.**

Sky Vault is a shared Semester 5 academic workspace for subjects, projects, assignments, labs, team responsibilities, deadlines, templates, and documents. Demo Mode opens directly into a browser-local workspace with no login. Cloud Mode is invite-code gated by default; there are no personal accounts or passwords.

## Features

- Semester command center with computed workload, deadlines, progress, and activity.
- Editable subjects, projects, assignments, laboratory work, teammates, tasks, and reusable templates.
- Project list, status board, timeline, and calendar views.
- Submission checklists, activity history, analytics, archive, searchable records, deadline notices, and JSON export/import.
- Document preview where supported, replacement, version history and restore, trash recovery, and Cloud Mode upload progress.
- Browser-persistent Demo Mode using IndexedDB, including local demonstration files.
- Cloud Mode REST API backed by Supabase Free (Postgres + private Storage) or optional GCP (Firestore + private Cloud Storage), with server-generated signed upload/download URLs and file versions.
- Responsive layout, dark/light theme, open Demo Mode, and invite-gated Cloud Mode with viewer/editor/admin roles.

## Stack and architecture

React, TypeScript, Vite, Tailwind CSS, React Router, TanStack-compatible service boundary, React Hook Form-ready schemas, Zod, Express, Supabase JS, Firestore Admin SDK, Google Cloud Storage, Recharts, Lucide, and Vercel Functions. See [architecture](docs/architecture.md) and [database schema](docs/database-schema.md).

The frontend is the Vite static build (`dist`). `api/index.ts` exports an Express app for Vercel's Node.js function runtime. Local development uses Vite on port 5173 and the Express API on 8787. The browser never receives Supabase service-role keys, Firestore Admin credentials, or GCS service credentials.

## Local installation

Requirements: Node.js 22 or newer and npm.

```bash
npm install
cp .env.example .env
cp .env.example .env.local
npm run dev
```

Open <http://localhost:5173>. Demo Mode is the default and does not need a cloud account. Demo records and file blobs stay in the browser that created them. Clearing browser site data removes that local demo workspace.

## Environment variables

See [.env.example](.env.example). `VITE_APP_MODE` selects the frontend adapter at build time. `APP_MODE` selects the backend mode. Use `demo` for local IndexedDB storage, or set both to `cloud` and configure the server-side provider settings. `CLOUD_PROVIDER=supabase` uses Supabase Free; `CLOUD_PROVIDER=gcp` uses Firestore and Cloud Storage. Never add credentials to a `VITE_` variable or commit a populated `.env` file.

Cloud-only operational settings are `PENDING_UPLOAD_TTL_SECONDS` (default 3600, when abandoned uploads become cleanup-eligible), `BACKUP_RETENTION_DAYS` (default 7, when backup pointers and their archive prefixes expire), `BACKUP_INCLUDE_BYTES` (default true, write a manifest plus deduplicated file bytes under `backups/{id}/`; false keeps legacy metadata-only snapshots), `BACKUP_VERSIONING_REQUIRED` (default false, treat disabled bucket versioning as an error in policy findings), and `AUDIT_RETENTION_DAYS` (default 30, how long security audit entries remain). Keep the upload TTL longer than `UPLOAD_URL_EXPIRY_SECONDS`.

Cloud Mode invite settings are server-only: `AUTH_REQUIRED` defaults to `true` in Cloud Mode and is ignored in Demo Mode, which stays completely open. `AUTH_REQUIRED=false` explicitly makes a Cloud deployment open to anyone who can reach the API and is not recommended. `INVITE_CODES` is a JSON array of `{ "code", "role", "memberId"?, "label"? }`; codes are SHA-256 hashed at startup, compared with `timingSafeEqual`, and never logged. `GET /api/health` reports the effective auth requirement and available methods. Cloud Mode with missing or invalid settings, including no valid invite codes when auth is required, returns an explicit configuration error and 503 on non-health routes. It does not fall back to temporary in-memory storage.

## Supabase Free cloud setup

Follow [docs/supabase-setup.md](docs/supabase-setup.md) to create a free Supabase project, add the `workspace_records` table, create a private `sky-vault` bucket, and set `APP_MODE=cloud`, `VITE_APP_MODE=cloud`, `CLOUD_PROVIDER=supabase`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_STORAGE_BUCKET`, and at least one invite code. This path does not require a billing account or credit card.

Cloud behavior is implemented, but it has **not** been verified against a real cloud project in this checkout because no account credentials or bucket were supplied. The app labels Demo Mode honestly until configured. Bucket policy checks only read bucket metadata; the application never enables, locks, or changes bucket settings.

## Optional Google Cloud setup

The original Firestore/Cloud Storage path is still available with `CLOUD_PROVIDER=gcp`. Follow [docs/cloud-setup.md](docs/cloud-setup.md) for the required billing-aware GCP configuration.

Server-side recovery is available through `POST /api/workspace/backup`, `GET /api/workspace/backups`, `POST /api/workspace/restore`, and `GET /api/workspace/backup-policy`. Byte-inclusive backups save a small database pointer plus `backups/{id}/manifest.json` and deduplicated `files/{sha256}.bin` objects in the configured private bucket; restore verifies the manifest checksum, each file checksum and signature, writes bytes to canonical server-generated paths, and verifies the written bytes. `restoreBackup` and `POST /api/workspace/restore` accept `dryRun: true` to verify an archive without changing records. Legacy metadata-only backups remain restorable with their previous behavior. Expired archives (including noncurrent versions) are removed before their metadata pointers. Import, workspace clear, and demo reset automatically save a backup first; patch endpoints accept an optional `expectedUpdatedAt` and return `409 CONFLICT` with `expectedUpdatedAt`, `currentUpdatedAt`, safe `current`/`submitted` field objects, and the API `path` in `error.details`. `POST /api/maintenance/cleanup` expires backups and audit entries, marks abandoned pending uploads failed, and removes stale unreferenced objects under the server-generated `pending/uploads/` prefix. Client undo actions for members/templates can use `POST /api/team-members/:id/restore` and `POST /api/templates/:id/restore`; the current UI is not wired to those routes or to conflict retries.

Cloud invite clients send `X-Sky-Vault-Invite` on protected requests. `POST /api/auth/verify` exchanges a code for `{ role, label, principalKey }` and `GET /api/auth/me` returns the same principal. Roles rank `viewer < editor < admin`: reads need viewer, mutations need editor, and settings patch, export/import, demo seed/reset, workspace clear, backups/restore/list, backup-policy checks, maintenance cleanup, `GET /api/audit`, and `GET /api/metrics` need admin. Missing invites return `401 AUTH_REQUIRED`, invalid codes return `401 INVALID_INVITE_CODE`, and insufficient roles return `403 INSUFFICIENT_ROLE`. Audit entries live in a separate server collection outside workspace export/backup/clear; metrics are per-instance in-memory counters and do not aggregate across Vercel instances.

## Vercel deployment

See [docs/deployment.md](docs/deployment.md). Import the repository into Vercel, use `npm run build` and `dist`, add the server-only Supabase settings (or GCP settings for the optional provider) for Cloud Mode, and set `VITE_APP_MODE` before the production build. Deployment requires the project owner's Vercel account and explicit production approval; no deploy or Git push is performed here.

The `/api/*` rewrite routes to one Express Vercel Function. Vercel's current Express integration treats the app as a serverless function and does not serve static files through `express.static`; the Vite build is served separately from `dist`. [Vercel Express documentation](https://vercel.com/docs/frameworks/backend/express).

## Testing

```bash
npm run typecheck
npm run build
npm test
npm run test:e2e
npm run test:a11y
npm run test:load
npm run test:cloud
```

Unit and API integration tests use local/mocked services, including checksum rejection, scanner rejection, byte backup/restore, deduplication, legacy restore, archive cleanup, and fake-storage policy findings. The Playwright suite exercises browser workflows in Demo Mode, and `npm run test:a11y` runs the axe WCAG scans. `npm run test:load` sends configurable local API traffic (`LOAD_TEST_URL`, `LOAD_TEST_PATHS`, `LOAD_TEST_REQUESTS`, `LOAD_TEST_CONCURRENCY`, optional `LOAD_TEST_INVITE`) and prints status/latency summaries. `npm run test:cloud` is a real-credential smoke check of bucket access, read-only bucket policy findings, database round-trip, signed URLs, a byte-inclusive backup dry-run round-trip, and cleanup; it refuses to run without a valid cloud configuration and prints clear `PASS`/`FAIL` lines. It never changes bucket settings. Do not run it without credentials, and do not describe cloud verification as passed unless you ran it against the intended project.

## Screenshots

Add exhibition screenshots here after running the local application at desktop and mobile sizes.

## Security and limitations

Demo Mode is intentionally open and browser-local; anyone who can open it can read and change that browser's records. Cloud Mode is invite-code gated by default: a code grants viewer, editor, or admin access, but it is a shared bearer credential, not a personal account. Explicitly setting `AUTH_REQUIRED=false` in Cloud Mode removes the gate. Only invites with a configured `memberId` produce verified activity actors with an `actorRole`; other invites keep the client-reported label with `identityVerified: false`. Do not store sensitive personal information. Request validation, size/type checks, server-computed SHA-256 verification, signature scans, global rate limits, per-invite quotas, soft deletion, and confirmation gates reduce accidental or abusive changes
 but do not make invite codes personal identities. The scanner validates file signatures and checksums; it is not antivirus scanning.

Request logs are structured JSON with request ID, method, route template, status, duration, role, and a hashed principal key only; raw invite codes, auth headers, signed URLs, mock tokens, and request bodies are not logged. Security audit entries are retained separately and expire with `AUDIT_RETENTION_DAYS`; request metrics are per-instance memory counters, not a fleet-wide view. Rate limits are also per instance and best-effort across serverless functions. Cleanup does not revoke signed URLs already issued.

Cloud Mode shares structured records through the configured cloud database and actual file bytes through a private cloud bucket. Workspace storage limits are soft application limits, not a cost guarantee. Monitor the selected provider's usage; no paid service is activated automatically. JSON exports and legacy metadata-only backups omit file bytes, credentials, and audit entries; byte-inclusive backups omit credentials and audit entries but archive ready document and retained version bytes. Serverless functions have memory and execution-time limits: checksum verification, backup creation, and restore read whole objects through the API, so keep files small and test with realistic sizes. Cloud behavior has not been verified against a real cloud project in this checkout.

Additional operational notes: [Security model](docs/security.md), [Supabase setup](docs/supabase-setup.md), [optional Google Cloud setup](docs/cloud-setup.md), and [deployment](docs/deployment.md).
