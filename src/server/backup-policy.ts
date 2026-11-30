import type { AppConfig } from './config';
import type { BucketDescription } from './storage/memory';

export type FindingLevel = 'error' | 'warning' | 'info';

export interface BackupPolicyFinding {
  code: string;
  level: FindingLevel;
  message: string;
}

export interface BackupPolicyReport {
  bucket: string;
  checkedAt: string;
  found: boolean;
  ok: boolean;
  versioningRequired: boolean;
  backupRetentionDays: number;
  findings: BackupPolicyFinding[];
  metadata: BucketDescription | null;
}

export function analyzeBackupPolicy(config: AppConfig, found: boolean, metadata: BucketDescription | null, checkedAt: string): BackupPolicyReport {
  const findings: BackupPolicyFinding[] = [];
  const add = (code: string, level: FindingLevel, message: string) => findings.push({ code, level, message });

  if (!found || !metadata) {
    add('BUCKET_MISSING', 'error', `Bucket ${config.bucket || '(unconfigured)'} is missing or inaccessible.`);
    return { bucket: config.bucket, checkedAt, found, ok: false, versioningRequired: config.backupVersioningRequired, backupRetentionDays: config.backupRetentionDays, findings, metadata };
  }

  if (config.cloudProvider === 'supabase') {
    if (metadata.publicAccessPrevention !== 'enforced') {
      add('PUBLIC_BUCKET', 'error', 'Supabase Storage bucket must be private.');
    }
    add('SUPABASE_STORAGE', 'info', 'Private Supabase Storage bucket connected; backups remain server-side.');
    return {
      bucket: config.bucket,
      checkedAt,
      found,
      ok: !findings.some((finding) => finding.level === 'error'),
      versioningRequired: false,
      backupRetentionDays: config.backupRetentionDays,
      findings,
      metadata,
    };
  }

  if (!metadata.versioningEnabled) {
    add('VERSIONING_DISABLED', config.backupVersioningRequired ? 'error' : 'warning', 'Bucket versioning is disabled; deleted or overwritten archive objects cannot be recovered.');
  }
  if (metadata.noncurrentVersionTtlDays === null) {
    add('NONCURRENT_LIFECYCLE_MISSING', 'warning', 'No noncurrent-version deletion lifecycle was found; old archive generations accumulate once versioning is enabled.');
  }
  if (metadata.retentionPolicy) {
    if (metadata.retentionPolicy.retentionDays > config.backupRetentionDays) {
      add(
        'RETENTION_POLICY_EXCEEDS_BACKUP_RETENTION',
        metadata.retentionPolicy.isLocked ? 'error' : 'warning',
        `Bucket retention (${metadata.retentionPolicy.retentionDays.toFixed(1)} days) exceeds BACKUP_RETENTION_DAYS (${config.backupRetentionDays}); archive cleanup may be blocked.`,
      );
    }
    if (metadata.retentionPolicy.isLocked) {
      add('RETENTION_POLICY_LOCKED', 'error', 'The bucket retention policy is locked and cannot be shortened by the application.');
    }
  }
  if (metadata.publicAccessPrevention !== 'enforced') {
    add('PUBLIC_ACCESS_PREVENTION_MISSING', 'error', 'Public access prevention is not enforced on the bucket.');
  }
  if (!metadata.uniformBucketLevelAccess) {
    add('UNIFORM_BUCKET_ACCESS_MISSING', 'error', 'Uniform bucket-level access is not enabled.');
  }
  if (metadata.location && metadata.location.toLowerCase() !== config.region.toLowerCase()) {
    add('REGION_MISMATCH', 'warning', `Bucket location ${metadata.location} differs from GCP_REGION ${config.region}.`);
  }
  if (metadata.storageClass && metadata.storageClass !== 'STANDARD') {
    add('STORAGE_CLASS_UNEXPECTED', 'warning', `Bucket storage class ${metadata.storageClass} may increase backup restore latency or retrieval cost.`);
  }
  if (metadata.softDeleteRetentionSeconds && metadata.softDeleteRetentionSeconds > 0) {
    add('SOFT_DELETE_ENABLED', 'warning', 'Soft delete is enabled; deleted archive objects remain recoverable until its retention window ends.');
  }

  return {
    bucket: config.bucket,
    checkedAt,
    found,
    ok: !findings.some((finding) => finding.level === 'error'),
    versioningRequired: config.backupVersioningRequired,
    backupRetentionDays: config.backupRetentionDays,
    findings,
    metadata,
  };
}
