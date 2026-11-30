# Sky Vault architecture

## System architecture

```mermaid
flowchart LR
  Browser[React + TypeScript + Vite]
  Static[Vercel static output: dist]
  Function[Express REST API on one Vercel Function]
  DB[(Cloud database: Supabase Postgres or Firestore)]
  Bucket[(Private cloud bucket: Supabase Storage or GCS)]
  IDB[(IndexedDB: Demo Mode records and file blobs)]
  Browser --> Static
  Browser -->|Cloud Mode REST| Function
  Browser -->|Demo Mode| IDB
  Function --> DB
  Function --> Bucket
  Browser -->|short-lived signed upload/download URL| Bucket
```

## Responsibilities

- **Vercel static output:** serves the Vite frontend and SPA fallback routes.
- **Express API:** validates requests with shared Zod schemas, enforces invite roles at the HTTP boundary, applies upload constraints, global rate limits, and per-invite quotas, runs business rules, creates signed URLs, emits structured JSON request logs, and exposes per-instance metrics.
 `createApp(deps?)` builds an isolated app with injectable config, store, objects, audit, and metrics; the default export calls it once for Vercel. There is no production `listen()` call.
- **Cloud database:** Supabase Postgres `workspace_records` (or Firestore for the optional GCP provider) stores subject, work, task, teammate, document metadata, template, checklist, activity, notification, and setting records, plus small backup pointers (or legacy metadata snapshots) and security audit entries. Provider admin credentials and service-role keys are server-only.
- **Cloud bucket:** Supabase Storage (or GCS) stores file bytes in a private bucket. The database stores object paths and metadata only. Uploads use the server-generated `pending/uploads/` prefix until completion; cleanup only removes stale, unreferenced objects under that prefix. Byte-inclusive backups write `backups/{id}/manifest.json` plus deduplicated `files/{sha256}.bin` objects. Bucket metadata is read only for policy findings; the application never changes bucket settings.
- **IndexedDB:** provides persistent browser-local records and files in Demo Mode. Demo files are never represented as cloud objects.

## Data flow

```mermaid
sequenceDiagram
   participant UI as Browser UI
   participant API as Express API
   participant DB as Firestore
   UI->>API: REST request + X-Sky-Vault-Invite (Cloud Mode)
   API->>API: Auth role check, Zod validation, business rules
   API->>DB: Read/write structured records
   API->>DB: Append security audit entry
   DB-->>API: Saved record
   API-->>UI: { success, data, message }
```

Demo Mode skips the auth and role checks; Cloud Mode uses the invite header by default. `AUTH_REQUIRED=false` also skips them in Cloud Mode, which leaves the API open.

## File upload and download flow

```mermaid
sequenceDiagram
  participant UI as Browser
  participant API as Express API
  participant GCS as Private GCS bucket
  participant DB as Firestore
   UI->>API: filename, MIME, size, signature, optional SHA-256
   API->>API: Validate allowed file type, size, signature, declared checksum
   API->>DB: Save pending document metadata
   API-->>UI: Short-lived signed PUT URL
   UI->>GCS: Upload bytes directly
   UI->>API: Complete upload
   API->>GCS: Read object; verify size, signature, server-computed SHA-256
   API->>DB: Mark metadata ready with checksum; retain previous version
  API-->>UI: Ready document
  UI->>API: Request document download
  API->>DB: Confirm metadata exists
  API-->>UI: Short-lived signed GET URL
  UI->>GCS: Download file bytes
```

The `SignatureScanner` seam uses `inspectFile()` for signature checks and SHA-256 for declared/persisted checksums; it is not antivirus scanning. Header-only checks run when an upload is created; full-object checks run at completion, backup preflight, and restore verification. Full-object reads happen in the API process, so serverless memory and time limits apply.

## Project management workflow

```mermaid
stateDiagram-v2
  [*] --> NotStarted
  NotStarted --> InProgress: Begin work
  InProgress --> UnderReview: Request review
  UnderReview --> InProgress: Revise
  UnderReview --> Submitted: Submit
  InProgress --> Completed: Mark complete
  Submitted --> InProgress: Reopen
  Completed --> InProgress: Reopen
  InProgress --> Archived: Archive or soft delete
  Archived --> InProgress: Restore
```

## Firestore relationships

```mermaid
erDiagram
  SUBJECTS ||--o{ WORK_ITEMS : contains
  WORK_ITEMS ||--o{ TASKS : decomposes_into
  TEAM_MEMBERS ||--o{ TASKS : assigned_to
  TEAM_MEMBERS }o--o{ WORK_ITEMS : responsible_for
  SUBJECTS ||--o{ DOCUMENTS : categorizes
  WORK_ITEMS ||--o{ DOCUMENTS : references
  DOCUMENTS ||--o{ DOCUMENT_VERSIONS : versions
  TEMPLATES ||--o{ CHECKLISTS : supplies
  WORK_ITEMS ||--o{ CHECKLISTS : checks
  SUBJECTS ||--o{ ACTIVITIES : scopes
  SETTINGS ||--|| WORKSPACE : configures
```

## API and routing

The API uses `/api/health`, `/api/workspace`, `/api/subjects`, `/api/work-items`, `/api/tasks`, `/api/team-members`, `/api/documents`, `/api/templates`, `/api/checklists`, `/api/activities`, `/api/notifications`, `/api/analytics`, `/api/search`, and `/api/export`/`import`. Backup and recovery add `/api/workspace/backup`, `/api/workspace/backups`, `/api/workspace/restore`, `/api/workspace/backup-policy`, `/api/team-members/:id/restore`, `/api/templates/:id/restore`, and `/api/maintenance/cleanup`. Auth adds public `/api/auth/verify` and protected `/api/auth/me`; admin-only observability adds `/api/audit` and `/api/metrics`. All success responses use `{ success: true, data, message }`; failures use `{ success: false, error: { code, message, details? } }`.

Patch endpoints accept an optional `expectedUpdatedAt`. When present, the service compares it with the stored `updatedAt` and returns `409 CONFLICT` with `expectedUpdatedAt`, `currentUpdatedAt`, sanitized `current`/`submitted` objects, and the API `path` instead of overwriting a newer revision; the field is removed before the patch is applied. Import, workspace clear, and demo reset save a backup first. Legacy metadata-only backups rehydrate structured records with their previous path behavior; in Cloud Mode they skip document/version metadata because snapshots do not contain file bytes. Byte-inclusive backups write a small pointer plus a checksummed manifest and deduplicated bytes, then restore verifies the manifest and all files before writing bytes and metadata to canonical server-generated paths. `dryRun: true` performs verification only. Maintenance cleanup deletes expired archive prefixes (including noncurrent versions) before removing pointers, marks stale pending documents failed, and deletes stale pending objects that are not referenced by ready documents or versions. An in-process active-restore guard prevents cleanup from deleting a manifest mid-restore; across multiple serverless instances, coordinate long restores externally.

## Auth, audit, and observability

`INVITE_CODES` is parsed server-side into SHA-256 hashes; comparison uses `timingSafeEqual` and never stores or logs raw codes. `authMiddleware` resolves the `X-Sky-Vault-Invite` header into a principal; `requireRole` enforces `viewer < editor < admin` only at the HTTP boundary. `WorkspaceService` stays role-agnostic. An invite with `memberId` is attached to mutation actor context through a non-enumerable symbol so client-supplied actor payloads cannot forge verified identity; activities then record `identityVerified: true` and optional `actorRole`. Without a member ID, reported labels remain unverified.

Every API request emits one structured JSON log with request ID, method, matched route template, status, duration, role, and hashed principal key. Headers, bodies, signed URLs, mock tokens, and raw invite codes are excluded by allowlisted fields. `GET /api/audit` reads a separate `securityAuditLog` collection outside workspace snapshots, exports, backups, and clear; `AUDIT_RETENTION_DAYS` controls its cleanup during maintenance. Audit writes start on response finish, which is best-effort on serverless runtimes. `GET /api/metrics` returns in-memory counters scoped to the current process instance; Vercel instances do not share them.

`vercel.json` rewrites API subpaths through `/api/handler` and passes the requested route query for Express route normalization. All other paths rewrite to the Vite `index.html`; Vercel serves the static `dist` output independently of Express.
