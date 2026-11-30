# Deployment guide

## GitHub preparation

1. Review `git status`; commit source, lockfile, rules, indexes, docs, and tests.
2. Confirm `.env`, service-account JSON, and local data are not tracked. `.gitignore` excludes local environment files.
3. Push to the intended GitHub repository only after owner approval. No remote push is performed as part of this implementation.

## Vercel project

1. Import the repository in Vercel.
2. Set the root directory to the repository root.
3. Use build command `npm run build` and output directory `dist`. Node.js 22 is recommended.
4. The project uses `vercel.json`: `/api/*` routes to `api/handler.js`, a self-contained Express Vercel Function generated from `api/index.ts` by `npm run build:api`, and non-API routes fall back to the Vite `index.html` for React Router. Express does not serve frontend build files.
5. For a demo deployment, build with `VITE_APP_MODE=demo` and set `APP_MODE=demo`. Data is browser-local and not shared between visitors. Demo Mode ignores auth variables and stays completely open.
6. For a cloud deployment, build with `VITE_APP_MODE=cloud`; set `APP_MODE=cloud` and `CLOUD_PROVIDER=supabase`. Add server-only `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, and `SUPABASE_STORAGE_BUCKET` values. Invite auth is on by default: set `INVITE_CODES` to a JSON array of `{ "code", "role", "memberId"?, "label"? }` with long random codes. Codes are hashed in memory and never logged. `AUTH_REQUIRED=false` explicitly disables the gate and is not recommended. `AUDIT_RETENTION_DAYS` defaults to 30 and controls audit cleanup. `BACKUP_INCLUDE_BYTES` defaults to true; `BACKUP_RETENTION_DAYS` defaults to 7; `BACKUP_VERSIONING_REQUIRED` defaults to false and only affects GCP findings. Add `CORS_ALLOWED_ORIGIN` only for trusted origins. Never prefix secrets with `VITE_`.
7. Run the SQL from [Supabase setup](supabase-setup.md), create a private Storage bucket, and configure signed-upload CORS for the deployed origin if Supabase rejects the browser `PUT`. For the optional `CLOUD_PROVIDER=gcp` path, use the GCP settings in [cloud setup](cloud-setup.md) and configure the private GCS bucket manually. The app only reads bucket metadata and reports findings through `GET /api/workspace/backup-policy`.

## Verification after deployment

- Check the `/api/health` response: `configured` must be true, `provider` should be `supabase` (or `gcp` for the optional path), `storage` should match, `auth.required` should be true in Cloud Mode, and `problems` must be empty. With auth required but no valid `INVITE_CODES`, health is not configured and other routes return 503.
- Verify `POST /api/auth/verify` with a deployed invite code returns the expected role without returning the raw code, then check `GET /api/auth/me` and a role-appropriate read/mutation.
- Inspect structured JSON request logs for request ID, route template, status, duration, role, and hashed principal key only. Confirm no invite codes, auth headers, signed URLs, mock tokens, or bodies appear.
- Visit dashboard, a nested project route, and refresh each route to confirm SPA fallback.
- In Cloud Mode, create a record, reload it from the configured database, upload/download/replace a document, and inspect version history. Confirm the stored checksum is a lowercase SHA-256 and that a deliberately mismatched declared checksum is rejected.
- With an admin invite, check `GET /api/workspace/backup-policy`; error-level findings must be resolved manually in the provider console. Run a byte-inclusive backup and `dryRun: true` restore with a small file, then confirm counts and no mutations. Full checksum reads run in the serverless function, so validate with realistic file sizes and observe memory/time limits.
- In Demo Mode, verify IndexedDB persistence and confirm the UI explicitly identifies browser-local storage.
- Test mobile layout, export, imports with a throwaway backup, and all main navigation links.
- Inspect Vercel and provider logs for server errors. Verify that no credentials or signed URLs appear in browser bundles or logs.
- With an admin invite, call `GET /api/audit` and `GET /api/metrics`; metrics are per-instance counters and will differ across Vercel instances.

## Troubleshooting

- **Cloud configuration error:** compare server env names with `.env.example`; for Supabase confirm the URL, service-role key, and bucket name, and for GCP parse the JSON key. Restart/redeploy after changes. If health reports a missing `INVITE_CODES` problem, add at least one valid code or explicitly set `AUTH_REQUIRED=false` for a disposable open deployment.
- **401 AUTH_REQUIRED / INVALID_INVITE_CODE:** the client must send `X-Sky-Vault-Invite` with a configured code; CORS allowed headers include this header. Codes are not recoverable from logs because only hashes are stored.
- **403 INSUFFICIENT_ROLE:** the code's role is below the route requirement (`viewer < editor < admin`).
- **Signed upload blocked:** configure bucket CORS for the exact origin and `PUT`/`Content-Type`; verify URL expiry, bucket privacy, and provider credentials.
- **Supabase permission/API errors:** check the project URL, service-role key, `workspace_records` table, RLS enablement, bucket name, and bucket privacy.
- **Firestore permission/API errors:** check API enablement, default database creation, Firestore IAM, and configured project ID.
- **SPA 404 on refresh:** preserve the non-API `index.html` rewrite in `vercel.json`.
- **API route returns not found:** inspect `/api/*` rewrite and `route` query normalization.
- **Import omits files in Cloud Mode:** JSON exports and metadata-only backups contain metadata only. Reupload the document bytes after importing, or restore a byte-inclusive backup; import rebuilds canonical paths and never trusts client-supplied object paths.
- **Backup policy errors:** for Supabase, make sure the Storage bucket is private. For GCP, resolve versioning, lifecycle, retention, public-access, uniform-access, location, storage-class, and soft-delete findings manually. The API does not change bucket configuration.
- **Backup checksum or restore failure:** confirm archive objects under `backups/{id}/` are present and unmodified, `BACKUP_RETENTION_DAYS` is shorter than any bucket retention policy, and the function has enough memory/time to read whole objects. Failed archive creation cleans up its partial prefix.
- **Large bundle/function:** inspect build chunks and Vercel function bundle limits. Do not move frontend static output into Express.

Production deployment and remote pushes require account credentials and explicit approval. Vercel's documented Express integration packages Express as a serverless function; static output is served separately. See [Express on Vercel](https://vercel.com/docs/frameworks/backend/express).
