import { Storage } from '@google-cloud/storage';
import type { AppConfig } from '../config';
import {
  PENDING_UPLOAD_PREFIX,
  type BucketDescription,
  type CleanupOptions,
  type CleanupResult,
  type ListOptions,
  type ObjectStorage,
  type StoredObjectReference,
} from './memory';

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

function asNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export class GcsObjectStorage implements ObjectStorage {
  kind = 'gcs' as const;
  private bucket;

  constructor(config: AppConfig) {
    const credentials = JSON.parse(config.credentialsJson) as { client_email: string; private_key: string };
    const storage = new Storage({ projectId: config.projectId, credentials });
    this.bucket = storage.bucket(config.bucket);
  }

  async createUploadUrl(path: string, contentType: string, expiresSeconds: number): Promise<string> {
    const [url] = await this.bucket.file(path).getSignedUrl({
      version: 'v4',
      action: 'write',
      expires: Date.now() + expiresSeconds * 1000,
      contentType,
    });
    return url;
  }

  async createDownloadUrl(path: string, fileName: string, disposition: 'inline' | 'attachment', expiresSeconds: number): Promise<string> {
    const safe = fileName.replace(/["\r\n]/g, '');
    const [url] = await this.bucket.file(path).getSignedUrl({
      version: 'v4',
      action: 'read',
      expires: Date.now() + expiresSeconds * 1000,
      responseDisposition: `${disposition}; filename="${safe}"`,
    });
    return url;
  }

  async readHead(path: string, length: number): Promise<Uint8Array | null> {
    try {
      const [buffer] = await this.bucket.file(path).download({ start: 0, end: Math.max(0, length - 1) });
      return new Uint8Array(buffer);
    } catch {
      return null;
    }
  }

  async read(path: string): Promise<Uint8Array | null> {
    try {
      const [buffer] = await this.bucket.file(path).download();
      return new Uint8Array(buffer);
    } catch {
      return null;
    }
  }

  async stat(path: string): Promise<{ size: number; contentType: string } | null> {
    try {
      const [metadata] = await this.bucket.file(path).getMetadata();
      return { size: Number(metadata.size ?? 0), contentType: String(metadata.contentType ?? '') };
    } catch {
      return null;
    }
  }

  async save(path: string, bytes: Uint8Array, contentType: string): Promise<void> {
    await this.bucket.file(path).save(Buffer.from(bytes), { contentType, resumable: false });
  }

  async delete(path: string, generation?: string): Promise<void> {
    const file = generation ? this.bucket.file(path, { generation }) : this.bucket.file(path);
    await file.delete({ ignoreNotFound: true });
  }

  async list(prefix: string, options: ListOptions = {}): Promise<StoredObjectReference[]> {
    const [files] = await this.bucket.getFiles({ prefix, versions: options.versions ?? false });
    return files.map((file) => {
      const metadata = asRecord(file.metadata);
      const generation = asString(metadata.generation) ?? (file as { generation?: string | number }).generation?.toString() ?? undefined;
      return {
        path: file.name,
        size: asNumber(metadata.size) ?? 0,
        contentType: asString(metadata.contentType) ?? '',
        ...(generation ? { generation } : {}),
        ...(asString(metadata.updated) ? { updatedAt: asString(metadata.updated) ?? undefined } : {}),
      };
    });
  }

  async deletePrefix(prefix: string, options: ListOptions = {}): Promise<string[]> {
    const references = await this.list(prefix, options);
    for (const reference of references) await this.delete(reference.path, reference.generation);
    return references.map((reference) => reference.path);
  }

  async bucketExists(): Promise<boolean> {
    const [exists] = await this.bucket.exists();
    return exists;
  }

  async describeBucket(): Promise<BucketDescription> {
    const [metadata] = await this.bucket.getMetadata();
    const raw = asRecord(metadata);
    const iam = asRecord(raw.iamConfiguration);
    const retention = asRecord(raw.retentionPolicy);
    const retentionSeconds = asNumber(retention.retentionPeriod);
    const rules = Array.isArray(asRecord(raw.lifecycle).rule) ? (asRecord(raw.lifecycle).rule as unknown[]).map(asRecord) : [];
    const noncurrentRule = rules.find((rule) => {
      const action = asRecord(rule.action);
      const condition = asRecord(rule.condition);
      return action.type === 'Delete' && (asNumber(condition.daysSinceNoncurrent) !== null || asNumber(condition.numNewerVersions) !== null);
    });
    const noncurrentCondition = noncurrentRule ? asRecord(noncurrentRule.condition) : {};
    const softDelete = asRecord(raw.softDeletePolicy);
    return {
      name: asString(raw.name) ?? this.bucket.name,
      location: asString(raw.location),
      storageClass: asString(raw.storageClass),
      versioningEnabled: asRecord(raw.versioning).enabled === true,
      noncurrentVersionTtlDays: asNumber(noncurrentCondition.daysSinceNoncurrent),
      retentionPolicy: retentionSeconds === null ? null : {
        retentionDays: retentionSeconds / 86_400,
        effectiveTime: asString(retention.effectiveTime),
        isLocked: Boolean(retention.isLocked ?? retention.lockTime),
      },
      publicAccessPrevention: asString(iam.publicAccessPrevention),
      uniformBucketLevelAccess: asRecord(iam.uniformBucketLevelAccess).enabled === true || asRecord(raw.bucketPolicyOnly).enabled === true,
      softDeleteRetentionSeconds: asNumber(softDelete.retentionDurationSeconds),
    };
  }

  async cleanupExpiredUploads({ cutoff, preservePaths }: CleanupOptions): Promise<CleanupResult> {
    const [files] = await this.bucket.getFiles({ prefix: PENDING_UPLOAD_PREFIX });
    const deletedPaths: string[] = [];
    for (const file of files) {
      if (preservePaths.has(file.name)) continue;
      const timeCreated = file.metadata.timeCreated ? new Date(String(file.metadata.timeCreated)) : null;
      if (!timeCreated || Number.isNaN(timeCreated.getTime()) || timeCreated >= cutoff) continue;
      await file.delete({ ignoreNotFound: true });
      deletedPaths.push(file.name);
    }
    return { deletedPaths, expiredTokens: 0 };
  }
}
