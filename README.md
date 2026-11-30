# Sky Vault

**Your Academic Universe, Organized.**

[View Live App](https://skyvaultapp.vercel.app) · [Project Handbook](HANDBOOK.md) · [Architecture](docs/architecture.md) · [Deployment Guide](docs/deployment.md)

Sky Vault is a full-stack academic workspace for Semester 5 students and project teams. It brings subjects, projects, assignments, labs, teammates, tasks, deadlines, templates, checklists, documents, activity history, and analytics into one clean and secure application.

The deployed version runs in **Cloud Mode** using **Supabase Free** and **Vercel**. It uses a real cloud database, a private file storage bucket, invite-based access, signed upload/download URLs, backups, and role-based permissions.

---

## Project status

| Item | Status |
| --- | --- |
| Live deployment | Working at [skyvaultapp.vercel.app](https://skyvaultapp.vercel.app) |
| Cloud provider | Supabase Free |
| Hosting | Vercel |
| Authentication | Invite code with `viewer`, `editor`, and `admin` roles |
| Database | Supabase Postgres |
| File storage | Supabase private Storage bucket |
| Billing account | Not required |
| Build | Passing |
| Tests | Passing |
| Cloud smoke test | Passing against real Supabase project |
| Handbook | Available in [HANDBOOK.md](HANDBOOK.md) |

---

## Why Sky Vault exists

Students often manage academic work across many disconnected places: chat messages, local folders, personal drives, notebooks, and reminders. This makes it easy to lose files, miss deadlines, duplicate work, and confuse team responsibilities.

Sky Vault solves this by providing one shared workspace where a semester can be planned, tracked, documented, and reviewed.

---

## Objectives

- Organize all Semester 5 academic work in one place.
- Track subjects, projects, assignments, labs, deadlines, and progress.
- Store academic documents securely in a private cloud bucket.
- Support reusable templates and checklists.
- Share one workspace using invite codes instead of complex user accounts.
- Provide role-based access for viewers, editors, and admins.
- Keep history through file versions, activity records, and backups.
- Deploy a working, accessible, and professional full-stack application.

---

## Main features

### Workspace

- Semester dashboard with workload, deadlines, progress, and activity.
- Subject management with names, codes, descriptions, and colours.
- Projects, assignments, and lab records with status and priority.
- List, board, timeline, and calendar views for work.
- Teammates and task assignment.
- Global search across records.
- Archive and restore for soft-deleted items.
- JSON export and import.

### Documents

- Cloud Vault for templates, reports, presentations, assignments, and references.
- Secure upload and download using short-lived signed URLs.
- File preview where supported.
- File replacement with version history.
- Restore older versions.
- Trash and recovery.
- File type, size, signature, and checksum validation.

### Templates and workflows

- Reusable Template Library.
- Subject-linked templates.
- Version labels and source/faculty information.
- Template file attachment.
- Checklist creation from templates.
- Submission checklist progress.

### Insights and safety

- Analytics for workload and storage.
- Activity history.
- Backup before import, clear, and reset operations.
- Byte-inclusive backup and verified restore.
- Dry-run restore for verification without changes.
- Security audit log.
- Health endpoint and per-instance metrics.
- Dark/light theme and responsive layout.

---

## Modes

### Demo Mode

Demo Mode is open and browser-local. Records and uploaded files stay in the browser using IndexedDB. No cloud account, login, or invite code is needed. It is useful for demonstrations and testing without credentials.

### Cloud Mode

Cloud Mode is the deployed production mode. It uses:

- Supabase Postgres for structured records.
- Supabase private Storage for file bytes.
- Vercel Functions for the Express REST API.
- Invite codes for access.
- Server-generated signed URLs for uploads and downloads.
- Server-side validation, rate limits, audit logs, and backups.

Cloud Mode is invite-protected by default. `AUTH_REQUIRED=false` can disable the gate, but this is not recommended for real deployments.

---

## Role model

| Role | Access |
| --- | --- |
| `viewer` | Can view workspace data |
| `editor` | Can view, add, edit, and upload normal records |
| `admin` | Can manage settings, backups, restore, import/export, archive controls, audit, and metrics |

Role order is:

```text
viewer < editor < admin
```

Invite codes are shared bearer credentials, so they should be treated like passwords and shared only with trusted people.

---

## Tech stack

### Frontend

- React
- TypeScript
- Vite
- Tailwind CSS
- React Router
- Recharts
- Lucide icons
- Zod validation

### Backend

- Node.js
- Express
- REST API
- Helmet
- CORS controls
- Express rate limiting
- Structured JSON logging
- Zod request validation

### Cloud and deployment

- Supabase Free
- Supabase Postgres
- Supabase Storage
- Vercel static hosting
- Vercel Functions
- GitHub

### Testing

- Vitest
- Playwright
- Axe accessibility checks
- Load test script
- Supabase cloud smoke test

---

## Architecture overview

Sky Vault separates the frontend, API, and cloud storage:

```text
Browser
  |
  |-- React app served by Vercel from dist/
  |
  |-- REST API calls to /api/*
          |
          |-- Express app running as a Vercel Function
                  |
                  |-- Supabase Postgres workspace_records
                  |
                  |-- Supabase private Storage bucket
```

The frontend never receives server-only credentials. Supabase service-role keys and invite code values stay on the server.

The frontend source is `api/index.ts`. During production build, `npm run build:api` bundles it into `api/handler.js`, a self-contained Vercel Function. `vercel.json` routes `/api/*` to this handler and sends all other routes to `index.html` for React Router.

---

## Important files

| Path | Purpose |
| --- | --- |
| `src/client/` | React frontend pages and components |
| `src/server/` | Express API, auth, services, cloud adapters, stores, and storage |
| `src/shared/` | Shared types, schemas, helpers, factories, and analytics |
| `api/index.ts` | Express API source |
| `api/handler.js` | Generated Vercel API function |
| `scripts/` | Seed, smoke test, load test, and API build scripts |
| `docs/` | Setup, architecture, security, Supabase, and deployment guides |
| `public/` | Logo, favicon, app icon, and social preview image |
| `HANDBOOK.md` | Full beginner-friendly project handbook |
| `index.html` | Page title, metadata, favicon, and social preview tags |
| `vercel.json` | Vercel build and routing configuration |
| `.env.example` | Environment variable template |

---

## Local development

Requirements:

- Node.js 22 or newer
- npm

Setup:

```bash
npm install
cp .env.example .env
cp .env.example .env.local
npm run dev
```

Open:

```text
http://localhost:5173
```

Demo Mode works immediately with no cloud credentials.

To use Cloud Mode locally:

- Set `VITE_APP_MODE=cloud` in `.env.local`.
- Set `APP_MODE=cloud` in `.env`.
- Set `CLOUD_PROVIDER=supabase`.
- Add Supabase URL, service-role key, bucket name, and invite codes.
- Restart the dev server after changing environment variables.

---

## Production deployment

The current production deployment is available at:

```text
https://skyvaultapp.vercel.app
```

Deployment settings:

```text
Repository: GitHub main branch
Build command: npm run build
Output directory: dist
Node.js version: 22.x
API function: api/handler.js
```

The API health check is available at:

```text
https://skyvaultapp.vercel.app/api/health
```

A healthy response reports:

```json
{
  "mode": "cloud",
  "provider": "supabase",
  "configured": true,
  "storage": "supabase",
  "auth": {
    "required": true
  },
  "problems": []
}
```

---

## Environment variables

Server-only variables must never be placed inside `VITE_*` names.

### Browser variables

- `VITE_APP_MODE` - `demo` or `cloud`. Used at build time.

### Cloud variables

- `APP_MODE` - `demo` or `cloud`.
- `CLOUD_PROVIDER` - `supabase` or `gcp`.
- `SUPABASE_URL` - Supabase project URL.
- `SUPABASE_SERVICE_ROLE_KEY` - server-only Supabase service key.
- `SUPABASE_STORAGE_BUCKET` - private bucket name.
- `AUTH_REQUIRED` - invite gate setting.
- `INVITE_CODES` - JSON array of invite codes and roles.
- `CORS_ALLOWED_ORIGIN` - trusted browser origin when needed.

### Operational variables

- `MAX_FILE_SIZE_MB`
- `WORKSPACE_STORAGE_SOFT_LIMIT_MB`
- `UPLOAD_WARNING_PERCENTAGE`
- `UPLOAD_URL_EXPIRY_SECONDS`
- `DOWNLOAD_URL_EXPIRY_SECONDS`
- `MAX_RETAINED_VERSIONS`
- `PENDING_UPLOAD_TTL_SECONDS`
- `BACKUP_RETENTION_DAYS`
- `BACKUP_INCLUDE_BYTES`
- `AUDIT_RETENTION_DAYS`
- `PER_PRINCIPAL_RATE_LIMIT`
- `PORT`

See [.env.example](.env.example) for the full template.

---

## Supabase cloud setup

Sky Vault uses Supabase Free in the live deployment.

Setup includes:

1. Create a Supabase project.
2. Create a private Storage bucket named `sky-vault`.
3. Create the `workspace_records` table.
4. Enable Row Level Security.
5. Add server-only Supabase environment variables.
6. Add a JSON array of invite codes.
7. Deploy with Vercel.
8. Verify `/api/health`.

Detailed steps are in [Supabase setup](docs/supabase-setup.md).

Supabase Free does not require a billing account. Free projects may pause after inactivity, so the project should be opened regularly.

---

## Security notes

- Cloud Mode is invite-protected by default.
- Invite codes are hashed with SHA-256 and never logged in raw form.
- Cloud files are private and accessed through short-lived signed URLs.
- Uploads are validated for extension, MIME type, signature, size, and checksum.
- Serverless API routes validate requests with Zod.
- Rate limits and per-invite quotas are applied.
- Destructive actions use confirmation gates and backups.
- Audit records are stored separately from workspace data.
- Logs exclude raw invite codes, headers, bodies, signed URLs, and tokens.

Current limitations:

- Invite codes are shared credentials, not personal accounts.
- Demo Mode is open and browser-local.
- Signature checking is not antivirus scanning.
- Signed URLs are bearer links until expiry.
- JSON export does not include file bytes.
- Serverless functions have memory and execution-time limits.

See [Security model](docs/security.md) for full details.

---

## Testing

Run all checks:

```bash
npm run typecheck
npm test
npm run build
npm run test:e2e
npm run test:a11y
npm run test:load
npm run test:cloud
```

Verification completed for the deployed project:

- Typecheck passed.
- Production build passed.
- Unit and integration tests passed: `38/38`.
- Browser end-to-end tests passed: `8/8`.
- Load test passed: `40/40`.
- Accessibility checks passed.
- `npm audit` found `0` vulnerabilities.
- Real Supabase smoke test passed: `8/8`.
- Live Vercel `/api/health` returned Cloud Mode configured with no problems.
- Live app login, subject creation, upload, refresh, and Supabase checks worked.

---

## Branding

Sky Vault uses a shield, cloud, and keyhole logo to represent:

- Shield: protection and trust
- Cloud: cloud sync and modern storage
- Keyhole: secure access and invite protection

The same brand is used in:

- Browser favicon
- Sidebar app logo
- Mobile app icon
- WhatsApp/social preview
- Browser tab title, which is exactly `Sky Vault`

---

## Documentation

- [Project Handbook](HANDBOOK.md)
- [Architecture](docs/architecture.md)
- [Security model](docs/security.md)
- [Supabase setup](docs/supabase-setup.md)
- [Deployment guide](docs/deployment.md)
- [Database schema](docs/database-schema.md)
- [Optional GCP setup](docs/cloud-setup.md)

---

## Future scope

Potential future improvements include:

- Real user accounts instead of shared invite codes.
- Personal permissions per user.
- Email deadline reminders.
- Teacher/class coordinator mode.
- Collaborative notes.
- Calendar export.
- More document preview formats.
- Scheduled cloud backups.
- Multi-semester workspace switching.
- Richer progress analytics.
- Mobile application support.

---

## Summary

Sky Vault is a complete academic workspace with a polished frontend, secure REST API, real Supabase cloud storage, invite-based access, role controls, file versioning, backups, deployment, branding, and documentation.

It is ready for demonstration, submission, and future expansion.
