# Supabase Free Cloud Mode

Sky Vault Cloud Mode can run on Supabase Free without a billing account or credit card. The browser still talks only to the local API; the API uses Supabase Storage for files and a Supabase Postgres table for workspace records.

## 1. Create the Supabase project

1. Sign up at Supabase and create a new project.
2. Choose any region; use the same region for the project and Storage bucket.
3. In **Project Settings -> API**, copy the **Project URL**.
4. In the same page, copy the **service_role** key. Keep it server-only and never commit it.

Supabase Free projects pause after one week of inactivity and allow up to two active projects. That is acceptable for a school project, but open the project regularly.

## 2. Create the private Storage bucket

1. Open **Storage -> Buckets**.
2. Create a bucket named `sky-vault`, or choose another name.
3. Leave it **private**. Do not enable public access.
4. Put the same bucket name in `SUPABASE_STORAGE_BUCKET`.

## 3. Create the workspace table

Open **SQL Editor**, paste this, and run it:

```sql
create table if not exists public.workspace_records (
  collection text not null,
  id text not null,
  data jsonb not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (collection, id)
);

alter table public.workspace_records enable row level security;

create index if not exists workspace_records_collection_idx
  on public.workspace_records (collection);
```

Row Level Security is enabled. The server uses the service-role key, which bypasses RLS, so client-side policies are not needed.

## 4. Configure local environment variables

Copy `.env.example` to two files:

```bash
cp .env.example .env
cp .env.example .env.local
```

Use these values in `.env` for the API process:

```dotenv
APP_MODE=cloud
CLOUD_PROVIDER=supabase
SUPABASE_URL=https://your-project.supabase.co
SUPABASE_SERVICE_ROLE_KEY=replace-with-service-role-key
SUPABASE_STORAGE_BUCKET=sky-vault
AUTH_REQUIRED=true
INVITE_CODES=[{"code":"replace-with-a-long-random-code","role":"editor","label":"Student"}]
```

Use this value in `.env.local` for the browser:

```dotenv
VITE_APP_MODE=cloud
```

Never put `SUPABASE_SERVICE_ROLE_KEY`, `INVITE_CODES`, or any other server-only value in `VITE_*` variables.

## 5. Run the app

```bash
npm install
npm run dev
```

Open `http://localhost:5173`, sign in with the invite code, upload a file, then check Supabase:

- `storage.objects` should contain the uploaded archive path.
- `workspace_records` should contain `documents`, `versions`, `settings`, and other collections.
- `GET /api/health` should show `mode: "cloud"`, `provider: "supabase"`, `configured: true`, and `storage: "supabase"`.

## 6. Verify the real cloud connection

```bash
npm run typecheck
npm test
npm run build
npm run test:cloud
```

`npm run test:cloud` writes, reads, backs up, restores in dry-run mode, and deletes a small probe in the configured Supabase project. It requires valid `.env` values.

## Notes

- Upload URLs are generated directly by Supabase Storage and are short-lived.
- Downloads and previews use Supabase signed URLs through the API.
- The old GCP/Firestore path remains available with `CLOUD_PROVIDER=gcp`.
- If a signed upload is blocked by CORS, confirm the project allows requests from `http://localhost:5173` in Supabase Storage settings.
