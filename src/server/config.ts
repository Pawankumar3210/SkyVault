import { parseInviteCodes, type AuthSettings, type InviteRecord } from './auth';

export type CloudProvider = 'gcp' | 'supabase';

export interface AppConfig extends AuthSettings {
  nodeEnv: string;
  port: number;
  cloudProvider: CloudProvider;
  projectId: string;
  bucket: string;
  region: string;
  credentialsJson: string;
  supabaseUrl: string;
  supabaseKey: string;
  maxFileSizeMb: number;
  storageSoftLimitMb: number;
  uploadWarningPercentage: number;
  uploadExpirySeconds: number;
  downloadExpirySeconds: number;
  maxRetainedVersions: number;
  pendingUploadTtlSeconds: number;
  backupRetentionDays: number;
  backupIncludeBytes: boolean;
  backupVersioningRequired: boolean;
  auditRetentionDays: number;
  perPrincipalRateLimit: number;
  authRequired: boolean;
  invites: InviteRecord[];
  corsOrigins: string[];
  problems: string[];
}

function numberFrom(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function booleanFrom(value: string | undefined, fallback: boolean): boolean {
  const parsed = value?.trim().toLowerCase();
  if (parsed === 'true') return true;
  if (parsed === 'false') return false;
  return fallback;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const mode = env.APP_MODE === 'cloud' ? 'cloud' : 'demo';
  const problems: string[] = [];
  const requestedProvider = env.CLOUD_PROVIDER?.trim().toLowerCase();
  const cloudProvider: CloudProvider = requestedProvider === 'gcp' || requestedProvider === 'supabase'
    ? requestedProvider
    : env.SUPABASE_URL?.trim()
      ? 'supabase'
      : 'gcp';
  const credentialsJson = env.GOOGLE_APPLICATION_CREDENTIALS_JSON?.trim() ?? '';
  const supabaseUrl = env.SUPABASE_URL?.trim() ?? '';
  const supabaseKey = env.SUPABASE_SERVICE_ROLE_KEY?.trim() ?? '';
  const authFlag = env.AUTH_REQUIRED?.trim().toLowerCase();
  const authRequired = mode === 'cloud' && authFlag !== 'false';
  const invites = mode === 'cloud' ? parseInviteCodes(env.INVITE_CODES, problems) : [];
  if (mode === 'cloud') {
    if (authFlag && authFlag !== 'true' && authFlag !== 'false') problems.push('AUTH_REQUIRED must be true or false.');
    if (authRequired && invites.length === 0) problems.push('AUTH_REQUIRED is enabled but INVITE_CODES has no valid invite codes.');
    if (cloudProvider === 'supabase') {
      if (!supabaseUrl) problems.push('SUPABASE_URL is missing.');
      else {
        try {
          const parsed = new URL(supabaseUrl);
          if (!['http:', 'https:'].includes(parsed.protocol)) problems.push('SUPABASE_URL must use http or https.');
        } catch {
          problems.push('SUPABASE_URL is not a valid URL.');
        }
      }
      if (!supabaseKey) problems.push('SUPABASE_SERVICE_ROLE_KEY is missing.');
      if (!env.SUPABASE_STORAGE_BUCKET?.trim()) problems.push('SUPABASE_STORAGE_BUCKET is missing.');
    } else {
      if (!env.GCP_PROJECT_ID?.trim()) problems.push('GCP_PROJECT_ID is missing.');
      if (!env.GCS_BUCKET_NAME?.trim()) problems.push('GCS_BUCKET_NAME is missing.');
      if (!credentialsJson) problems.push('GOOGLE_APPLICATION_CREDENTIALS_JSON is missing.');
      else {
        try {
          const parsed = JSON.parse(credentialsJson) as { client_email?: string; private_key?: string };
          if (!parsed.client_email || !parsed.private_key) {
            problems.push('Service account JSON must include client_email and private_key.');
          }
        } catch {
          problems.push('GOOGLE_APPLICATION_CREDENTIALS_JSON is not valid JSON.');
        }
      }
    }
  }
  return {
    mode,
    nodeEnv: env.NODE_ENV ?? 'development',
    port: numberFrom(env.PORT, 8787),
    cloudProvider,
    projectId: env.GCP_PROJECT_ID?.trim() ?? '',
    bucket: (cloudProvider === 'supabase' ? env.SUPABASE_STORAGE_BUCKET : env.GCS_BUCKET_NAME)?.trim() ?? '',
    region: env.GCP_REGION?.trim() || 'us-central1',
    credentialsJson,
    supabaseUrl,
    supabaseKey,
    maxFileSizeMb: numberFrom(env.MAX_FILE_SIZE_MB, 10),
    storageSoftLimitMb: numberFrom(env.WORKSPACE_STORAGE_SOFT_LIMIT_MB, 500),
    uploadWarningPercentage: numberFrom(env.UPLOAD_WARNING_PERCENTAGE, 70),
    uploadExpirySeconds: numberFrom(env.UPLOAD_URL_EXPIRY_SECONDS, 300),
    downloadExpirySeconds: numberFrom(env.DOWNLOAD_URL_EXPIRY_SECONDS, 900),
    maxRetainedVersions: numberFrom(env.MAX_RETAINED_VERSIONS, 5),
    pendingUploadTtlSeconds: numberFrom(env.PENDING_UPLOAD_TTL_SECONDS, 3600),
    backupRetentionDays: numberFrom(env.BACKUP_RETENTION_DAYS, 7),
    backupIncludeBytes: booleanFrom(env.BACKUP_INCLUDE_BYTES, true),
    backupVersioningRequired: booleanFrom(env.BACKUP_VERSIONING_REQUIRED, false),
    auditRetentionDays: numberFrom(env.AUDIT_RETENTION_DAYS, 30),
    perPrincipalRateLimit: numberFrom(env.PER_PRINCIPAL_RATE_LIMIT, 60),
    authRequired,
    invites,
    corsOrigins: (env.CORS_ALLOWED_ORIGIN ?? '')
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean),
    problems,
  };
}
