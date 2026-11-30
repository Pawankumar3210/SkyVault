# Sky Vault Handbook

**Project name:** Sky Vault  
**Live website:** https://skyvaultapp.vercel.app  
**GitHub repository:** https://github.com/Pawankumar3210/SkyVault.git  
**Last updated:** 30 November 2026  

---

## 1. Quick summary

Sky Vault is a simple, organized workspace for Semester 5 academic work. It keeps subjects, projects, assignments, labs, teammates, tasks, deadlines, templates, checklists, notes, and documents in one place.

The project has two modes:

1. **Demo Mode** - opens directly in the browser and stores data locally in IndexedDB. No login or cloud account is needed.
2. **Cloud Mode** - uses a real cloud database and private file storage. It is protected by invite codes and deployed on Vercel.

The live deployed version uses **Supabase Free** for the cloud backend. It does not require a billing account or credit card.

---

## 2. Objective

The main objective of Sky Vault is to make academic work easier to manage by giving students one clean place to:

- Track all subjects in a semester.
- Manage projects, assignments, and lab work.
- Store important files safely in the cloud.
- Share one workspace with classmates.
- Control access using invite codes and roles.
- Reuse templates and checklists for repeated academic work.
- See progress, deadlines, and workload clearly.

The project also aims to show a complete full-stack application with frontend, backend, cloud database, private file storage, authentication-style access control, deployment, backups, tests, and monitoring.

---

## 3. Problem statement

Students usually manage academic work in many different places:

- Subjects and deadlines are spread across notes or chats.
- Project files are stored in different devices and drives.
- Team responsibilities are not clear.
- Templates and report formats get lost.
- Version history of documents is not maintained.
- Sharing files with classmates can be messy and insecure.
- There is no simple dashboard to show workload and progress.

This creates confusion, missed deadlines, duplicate files, and poor teamwork.

Sky Vault solves this by bringing everything into one organized workspace with a clean dashboard, cloud storage, role-based invite access, file versions, backups, and search.

---

## 4. Proposed solution

Sky Vault provides:

- A **dashboard** to show subjects, deadlines, work status, and recent activity.
- A **subject system** to organize all academic work subject-wise.
- A **work section** for projects, assignments, and labs.
- A **team section** for teammates and task assignment.
- A **Cloud Vault** for uploading, previewing, downloading, replacing, and versioning files.
- A **Template Library** for reusable academic formats.
- **Checklists** for repeatable submission steps.
- **Analytics** for workload and storage understanding.
- **Archive** for deleted records that can be restored.
- **Search** to quickly find records.
- **Export and import** for workspace data.
- **Demo Mode** for local use without cloud setup.
- **Cloud Mode** with real Supabase database, private storage, invite codes, and signed URLs.
- **Backups and restore** for safety.

---

## 5. Target users

The main users are:

- Students managing a semester.
- Project teams working on academic assignments.
- Class groups sharing templates and documents.
- A student who wants a clean personal academic dashboard.
- A teacher or class representative who wants to share a common workspace.

---

## 6. Main features

### 6.1 Dashboard

The dashboard gives a quick view of the semester:

- Subject summary
- Pending work
- Deadlines
- Progress indicators
- Recent activity
- Workload information

### 6.2 Subjects

Users can create and edit subjects with:

- Subject name
- Subject code
- Description
- Colour

Subjects are used to group projects, assignments, labs, documents, and activities.

### 6.3 Projects, assignments, and labs

The work section supports:

- Creating projects, assignments, and lab activities
- Setting status
- Setting priority
- Adding start and due dates
- Adding instructions and descriptions
- Viewing work as a list, board, timeline, or calendar
- Linking work to subjects
- Filtering by subject and status

### 6.4 Team and tasks

The team section supports:

- Adding teammates
- Assigning tasks
- Setting task priority and due dates
- Tracking responsibility clearly

The app also makes it clear when names are self-reported and not verified identities.

### 6.5 Cloud Vault

The Cloud Vault is the document library. It supports:

- Uploading files
- Downloading files
- Previewing supported files
- Replacing files with a new version
- Version history
- Restoring older versions
- Trash and restore
- Upload progress in Cloud Mode
- File category organization

In Cloud Mode, file bytes are stored in a private Supabase Storage bucket. The database stores only metadata and object paths.

### 6.6 Template Library

The Template Library supports:

- Creating reusable academic templates
- Choosing category and subject
- Attaching a file
- Adding version labels
- Adding instructions
- Adding checklist items
- Downloading and previewing templates

The subject dropdown shows subject names, not subject codes.

### 6.7 Checklists

Checklists help students repeat submission steps such as:

- Cover page
- Table of contents
- References
- Final PDF export
- Submission confirmation

### 6.8 Analytics

Analytics show:

- Workload status
- Subject distribution
- Storage usage
- Progress information

### 6.9 Activity and audit

The app tracks activity inside the workspace. In Cloud Mode, server-side security audit entries are also written separately from normal workspace records.

### 6.10 Archive

Deleted records can be moved to an archive and restored later, including:

- Subjects
- Work items
- Team members
- Templates
- Documents

### 6.11 Search

Global search helps find:

- Subjects
- Work items
- Documents
- Templates
- Other records

### 6.12 Export and import

Users can export the workspace as JSON and import it later. In Cloud Mode, JSON export does not include file bytes; files need a byte-inclusive backup or re-upload.

### 6.13 Backups and restore

The project supports server-side backup and restore:

- Metadata-only backups
- Byte-inclusive backups
- Manifest checksum verification
- File checksum verification
- Dry-run restore
- Backup expiry and cleanup

Important operations like import, workspace clear, and demo reset create a backup first.

---

## 7. Technology stack

### Frontend

- React
- TypeScript
- Vite
- Tailwind CSS
- React Router
- Recharts
- Lucide icons
- React Hook Form-compatible schemas
- Zod validation

### Backend

- Express
- Node.js
- REST API
- Zod schema validation
- Helmet security headers
- CORS controls
- Express rate limiting
- Structured JSON request logs

### Cloud

- Supabase Free
- Supabase Postgres
- Supabase Storage
- Supabase service-role key stored only on the server
- Optional Google Cloud path using Firestore and Cloud Storage

### Deployment

- GitHub
- Vercel
- Vercel static output for the React app
- Vercel Function for the Express API
- `vercel.json` rewrites for `/api/*` and React Router fallback

### Testing

- Vitest for unit and integration tests
- Playwright for browser tests
- Axe accessibility checks
- Load test script
- Supabase cloud smoke test

---

## 8. Architecture in simple words

Sky Vault has three main parts:

1. **Browser app**
   - The React frontend that the user sees.
   - Built by Vite into the `dist` folder.
   - Served by Vercel as a static website.

2. **Express API**
   - Runs as a Vercel Function.
   - Handles auth, validation, business rules, uploads, backups, and health checks.
   - Routes like `/api/workspace`, `/api/documents`, and `/api/health` go to this API.

3. **Cloud backend**
   - Supabase Postgres stores structured records.
   - Supabase private Storage stores file bytes.
   - The browser receives only short-lived signed URLs for upload/download.
   - The browser never receives the Supabase service-role key.

In Demo Mode, the browser talks to IndexedDB instead of the cloud API.

---

## 9. Project structure

Important folders and files:

- `src/client/` - React frontend pages and components.
- `src/server/` - Express backend, config, auth, services, storage, and stores.
- `src/shared/` - Shared types, factories, constants, validation, analytics, and file helpers.
- `api/index.ts` - Source Express app for the API.
- `api/handler.js` - Generated self-contained Vercel API function.
- `scripts/` - Seed, smoke test, load test, and API build scripts.
- `docs/` - Detailed setup, architecture, security, Supabase, and deployment guides.
- `public/` - Favicon, logo, app icon, and social preview image.
- `index.html` - Browser title, description, favicon, Open Graph, and Twitter metadata.
- `vercel.json` - Vercel rewrites and build/output settings.
- `.env.example` - Example environment variable file.

---

## 10. How Cloud Mode works

### 10.1 Invite code

Cloud Mode uses invite codes instead of personal usernames and passwords.

An invite code is like a shared password for the workspace. The user enters it in the app. The app sends it to the server. The server checks it and returns the role.

Important:

- The server stores only SHA-256 hashes of invite codes.
- Raw codes are never logged.
- Invite codes should be treated like passwords.
- A code can be `viewer`, `editor`, or `admin`.

### 10.2 Roles

- **Viewer** - can read/view data.
- **Editor** - can add, edit, upload, and change normal workspace records.
- **Admin** - can manage settings, backups, restore, export/import, audit, metrics, and workspace controls.

Role order:

```text
viewer < editor < admin
```

### 10.3 Signed upload and download

Files are not publicly stored.

Upload flow:

1. User selects a file.
2. The browser asks the API for an upload URL.
3. The API validates file size, type, signature, and metadata.
4. The API creates a short-lived signed upload URL.
5. The browser uploads bytes directly to private cloud storage.
6. The browser tells the API that upload is complete.
7. The API reads the file, verifies it, computes SHA-256, and marks it ready.

Download flow:

1. User clicks download or preview.
2. The browser asks the API for a signed download URL.
3. The API checks metadata and access.
4. The API returns a short-lived signed URL.
5. The browser downloads the file directly.

---

## 11. Supabase setup summary

The current deployed project uses Supabase Free.

Supabase setup includes:

1. Create a Supabase project.
2. Create a private Storage bucket named `sky-vault`.
3. Create the `workspace_records` table.
4. Enable Row Level Security on that table.
5. Use the Supabase service-role key only on the server.
6. Set Cloud Mode environment variables.
7. Configure at least one invite code.
8. Deploy with Vercel.

Supabase Free notes:

- No billing account or credit card is needed.
- Projects may pause after one week of inactivity.
- Free accounts can have a limited number of active projects.
- For a school project, this is acceptable if the project is opened regularly.

---

## 12. Environment variables

Environment variables configure the app.

### Browser variables

- `VITE_APP_MODE` - `demo` or `cloud`. This is used at build time.

### Server variables

- `APP_MODE` - `demo` or `cloud`.
- `CLOUD_PROVIDER` - `supabase` or `gcp`.
- `SUPABASE_URL` - Supabase project URL.
- `SUPABASE_SERVICE_ROLE_KEY` - server-only Supabase key.
- `SUPABASE_STORAGE_BUCKET` - private bucket name.
- `AUTH_REQUIRED` - default `true` in Cloud Mode.
- `INVITE_CODES` - JSON array of invite codes and roles.
- `CORS_ALLOWED_ORIGIN` - trusted browser origin if needed.
- `MAX_FILE_SIZE_MB` - maximum allowed file size.
- `WORKSPACE_STORAGE_SOFT_LIMIT_MB` - soft storage warning limit.
- `UPLOAD_URL_EXPIRY_SECONDS` - upload URL lifetime.
- `DOWNLOAD_URL_EXPIRY_SECONDS` - download URL lifetime.
- `MAX_RETAINED_VERSIONS` - number of retained file versions.
- `PENDING_UPLOAD_TTL_SECONDS` - when abandoned uploads can be cleaned.
- `BACKUP_RETENTION_DAYS` - backup lifetime.
- `BACKUP_INCLUDE_BYTES` - enables byte-inclusive backups.
- `AUDIT_RETENTION_DAYS` - audit entry lifetime.
- `PER_PRINCIPAL_RATE_LIMIT` - request limit per invite code.
- `PORT` - local API port.

Important safety rule:

Never put server-only secrets into variables starting with `VITE_`. Anything with `VITE_` can be visible in the browser build.

---

## 13. Local development

Requirements:

- Node.js 22 or newer
- npm

Basic commands:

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

By default, Demo Mode works without cloud credentials.

For Cloud Mode:

- Set `VITE_APP_MODE=cloud` in `.env.local`.
- Set `APP_MODE=cloud` in `.env`.
- Set `CLOUD_PROVIDER=supabase`.
- Add Supabase URL, service-role key, bucket name, and invite codes.
- Restart the dev server after changing environment variables.

---

## 14. Deployment

The project is deployed on Vercel.

Deployment details:

- Repository imported from GitHub.
- Build command: `npm run build`
- Output directory: `dist`
- Node.js 22 recommended
- Static frontend served from `dist`
- API served through Vercel Function
- `/api/*` rewritten to `/api/handler`
- All other routes rewritten to `index.html` for React Router

The API build creates `api/handler.js` by bundling `api/index.ts` and local server files into one self-contained Vercel function. This prevents missing-module errors on Vercel.

Live deployment:

```text
https://skyvaultapp.vercel.app
```

Useful deployed endpoints:

```text
https://skyvaultapp.vercel.app/api/health
```

A healthy response should show:

- `mode: cloud`
- `provider: supabase`
- `configured: true`
- `storage: supabase`
- `auth.required: true`
- `problems: []`

---

## 15. Branding and social sharing

The project has a consistent brand:

- A shield, cloud, and keyhole logo
- Dark navy, cyan, and violet colour theme
- Favicon for browser tabs
- App icon for mobile use
- WhatsApp/social preview image
- Browser tab title exactly `Sky Vault`

Social preview metadata includes:

- `og:title`
- `og:description`
- `og:image`
- `twitter:card`
- `twitter:title`
- `twitter:description`
- `twitter:image`

When the link is shared in WhatsApp, the preview shows the Sky Vault image, title, and description. If WhatsApp caches an old preview, sharing the link with a query like `?v=2` once can refresh it.

---

## 16. Testing and verification

Commands:

```bash
npm run typecheck
npm test
npm run build
npm run test:e2e
npm run test:a11y
npm run test:load
npm run test:cloud
```

Verification completed for this project:

- Typecheck passed.
- Build passed.
- Unit and integration tests passed: `38/38`.
- End-to-end browser tests passed: `8/8`.
- Accessibility checks passed.
- Load test passed: `40/40`.
- `npm audit` found `0` vulnerabilities.
- Real Supabase cloud smoke test passed: `8/8`.
- Deployed `/api/health` returned configured Cloud Mode with no problems.
- Live app login, subject creation, upload, refresh, and Supabase storage/database checks worked.

What the cloud smoke test checks:

- Cloud configuration
- Bucket exists
- Private bucket policy
- Database write/read round-trip
- Signed upload URL
- Signed download URL
- Byte-inclusive backup dry-run
- Maintenance cleanup

---

## 17. Security and privacy

Sky Vault includes several safety controls:

- Invite-protected Cloud Mode.
- Server-side role checks.
- Hashed invite codes.
- Short-lived signed URLs.
- Private cloud bucket.
- File type, size, and signature checks.
- Server-computed SHA-256 checksums.
- Rate limits and per-invite quotas.
- Soft deletion and restore.
- Confirmation for destructive actions.
- Structured logs without raw codes or file URLs.
- Separate security audit records.
- Backup before risky operations.

Important limitations:

- Invite codes are shared credentials, not personal accounts.
- Demo Mode is open and browser-local.
- Signature scanning is not antivirus scanning.
- Signed URLs are bearer links until they expire.
- Serverless functions have memory and time limits.
- JSON export does not include file bytes.
- Do not store sensitive personal information.

---

## 18. Known limitations

- There are no personal user accounts; invite codes act like shared passwords.
- Supabase Free projects may pause after inactivity.
- Serverless backups and restores should be tested with realistic file sizes.
- Cloud imports do not include file bytes.
- Metrics are per Vercel function instance, not global.
- Rate limits are best-effort across serverless instances.
- Audit writes after response finish are best-effort on serverless.
- The active-restore cleanup guard is process-local.
- The app warns about storage limits but does not guarantee billing limits.
- Optional GCP mode exists but requires billing-aware setup and is not used in the current deployment.

---

## 19. Future scope

Possible improvements:

1. Add real user accounts with email login.
2. Give each user a personal invite or account instead of shared codes.
3. Add a proper admin dashboard for managing invites.
4. Add comments on work items and documents.
5. Add reminders or email notifications for deadlines.
6. Add a student-wise task workload view.
7. Add a calendar export option.
8. Add richer document preview support.
9. Add collaborative editing for notes.
10. Add OCR or smart search inside documents.
11. Add cloud backup scheduling.
12. Add a public portfolio view for completed projects.
13. Add mobile app support.
14. Add multi-semester workspace switching.
15. Add role-specific dashboards.
16. Add graph-based progress analytics.
17. Add teacher/class coordinator mode.
18. Add more detailed audit reports.
19. Add stronger conflict handling for simultaneous edits.
20. Add a guided first-run setup wizard.

---

## 20. How to use the app

Simple usage flow:

1. Open `https://skyvaultapp.vercel.app`.
2. Enter the invite code.
3. Open the dashboard.
4. Add subjects.
5. Add projects, assignments, or labs.
6. Add teammates and tasks if needed.
7. Upload templates or documents to Cloud Vault.
8. Use checklists for repeated steps.
9. Check analytics and activity.
10. Export or back up the workspace when needed.
11. Restore items from Archive if deleted by mistake.

---

## 21. How to update the deployed project

General update flow:

1. Make code changes locally.
2. Run checks:

   ```bash
   npm run typecheck
   npm test
   npm run build
   ```

3. Commit changes.
4. Push to GitHub `main`.
5. Vercel automatically builds and redeploys.
6. Check the live website.
7. Check `/api/health`.
8. Test the specific feature that changed.

If environment variables change, update them in Vercel and redeploy.

---

## 22. Common troubleshooting

### Website opens but API returns 500

Check Vercel runtime logs. If the error mentions a missing server file, confirm `api/handler.js` exists and `npm run build` runs `build:api`.

### Invite code is invalid

Make sure:

- The code is copied exactly.
- There are no extra quotes or spaces.
- The code exists in the Vercel `INVITE_CODES` JSON array.
- The deployment was redeployed after changing `INVITE_CODES`.

Correct format:

```json
[{"code":"long-random-code","role":"admin","label":"Admin device"}]
```

### Health shows configured false

Check:

- `APP_MODE=cloud`
- `CLOUD_PROVIDER=supabase`
- Supabase URL
- Supabase service-role key
- Bucket name
- Valid `INVITE_CODES`

### Upload fails

Check:

- Bucket is private and exists.
- Signed URL is not expired.
- Allowed file type and size.
- Browser console and Vercel logs.
- Supabase Storage CORS if the browser blocks the upload.

### Browser tab title is wrong

Check `index.html`. It should contain:

```html
<title>Sky Vault</title>
```

### WhatsApp preview is old

Wait a few minutes after redeploy, then share the link once with a query such as:

```text
https://skyvaultapp.vercel.app/?v=2
```

---

## 23. Final project status

Sky Vault is complete and working as a full-stack academic workspace.

Current status:

- Local development works.
- Demo Mode works with browser-local storage.
- Cloud Mode works with Supabase Free.
- Invite protection works.
- Roles work.
- File upload/download works.
- Version history works.
- Templates and checklists work.
- Backups and restore verification work.
- Branding and social preview work.
- Browser tab title is `Sky Vault`.
- Deployment works at `https://skyvaultapp.vercel.app`.

The project is suitable for demonstration, submission, and explanation as a complete student-friendly cloud workspace application.
