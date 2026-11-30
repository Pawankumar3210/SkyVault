import type { SupabaseClient } from '@supabase/supabase-js';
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
import { createSupabaseClient } from '../supabase';

function requireData<T>(data: T | null, error: { message: string } | null, action: string): T {
  if (error) throw new Error(`Supabase storage ${action} failed: ${error.message}`);
  if (data === null) throw new Error(`Supabase storage ${action} returned no data.`);
  return data;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

export class SupabaseObjectStorage implements ObjectStorage {
  kind = 'supabase' as const;
  private client: SupabaseClient;
  private bucket: string;

  constructor(config: Pick<AppConfig, 'supabaseUrl' | 'supabaseKey' | 'bucket'>, client?: SupabaseClient) {
    this.client = client ?? createSupabaseClient(config);
    this.bucket = config.bucket;
  }

  private files() {
    return this.client.storage.from(this.bucket);
  }

  async createUploadUrl(path: string, _contentType: string, _expiresSeconds: number): Promise<string> {
    const { data, error } = await this.files().createSignedUploadUrl(path, { upsert: true });
    return requireData(data, error, 'create signed upload URL').signedUrl;
  }

  async createDownloadUrl(path: string, fileName: string, disposition: 'inline' | 'attachment', expiresSeconds: number): Promise<string> {
    const { data, error } = await this.files().createSignedUrl(
      path,
      expiresSeconds,
      disposition === 'attachment' ? { download: fileName } : undefined,
    );
    return requireData(data, error, 'create signed download URL').signedUrl;
  }

  async readHead(path: string, length: number): Promise<Uint8Array | null> {
    const bytes = await this.read(path);
    return bytes ? bytes.slice(0, Math.max(0, length)) : null;
  }

  async read(path: string): Promise<Uint8Array | null> {
    try {
      const { data, error } = await this.files().download(path);
      if (error || !data) return null;
      return new Uint8Array(await data.arrayBuffer());
    } catch {
      return null;
    }
  }

  async stat(path: string): Promise<{ size: number; contentType: string } | null> {
    try {
      const { data, error } = await this.files().info(path);
      if (error || !data) return null;
      const metadata = asRecord(data);
      return {
        size: Number(metadata.size ?? 0),
        contentType: String(metadata.contentType ?? metadata.content_type ?? ''),
      };
    } catch {
      return null;
    }
  }

  async save(path: string, bytes: Uint8Array, contentType: string): Promise<void> {
    const { error } = await this.files().upload(path, Buffer.from(bytes), {
      contentType,
      cacheControl: '3600',
      upsert: true,
    });
    if (error) throw new Error(`Supabase storage upload failed: ${error.message}`);
  }

  async delete(path: string, generation?: string): Promise<void> {
    const { error } = await this.files().remove([generation ? { path, versionId: generation } : path]);
    if (error) throw new Error(`Supabase storage delete failed: ${error.message}`);
  }

  async list(prefix: string, options: ListOptions = {}): Promise<StoredObjectReference[]> {
    const output: StoredObjectReference[] = [];
    let cursor: string | undefined;
    do {
      const { data, error } = await this.files().listV2({
        prefix,
        limit: 1000,
        cursor,
        noncurrentVersions: options.versions ? 'include' : 'exclude',
        deleteMarkers: 'exclude',
      });
      const page = requireData(data, error, 'list objects');
      for (const object of page.objects) {
        const metadata = asRecord(object.metadata);
        output.push({
          path: object.key ?? object.name,
          size: Number(metadata.size ?? 0),
          contentType: String(metadata.mimetype ?? metadata.mimeType ?? ''),
          ...(object.version ? { generation: object.version } : {}),
          ...(object.updated_at ? { updatedAt: object.updated_at } : {}),
        });
      }
      cursor = page.hasNext ? page.nextCursor : undefined;
    } while (cursor);
    return output;
  }

  async deletePrefix(prefix: string, options: ListOptions = {}): Promise<string[]> {
    const references = await this.list(prefix, options);
    for (const reference of references) await this.delete(reference.path, reference.generation);
    return references.map((reference) => reference.path);
  }

  async bucketExists(): Promise<boolean> {
    try {
      const { data, error } = await this.client.storage.getBucket(this.bucket);
      if (error) return false;
      return Boolean(data);
    } catch {
      return false;
    }
  }

  async describeBucket(): Promise<BucketDescription> {
    const { data, error } = await this.client.storage.getBucket(this.bucket);
    const bucket = requireData(data, error, 'describe bucket');
    return {
      name: bucket.name,
      location: null,
      storageClass: 'SUPABASE_STANDARD',
      versioningEnabled: bucket.versioning_status === 'ENABLED',
      noncurrentVersionTtlDays: null,
      retentionPolicy: null,
      publicAccessPrevention: bucket.public ? 'disabled' : 'enforced',
      uniformBucketLevelAccess: !bucket.public,
      softDeleteRetentionSeconds: null,
    };
  }

  async cleanupExpiredUploads({ cutoff, preservePaths }: CleanupOptions): Promise<CleanupResult> {
    const references = await this.list(PENDING_UPLOAD_PREFIX);
    const deletedPaths: string[] = [];
    for (const reference of references) {
      if (preservePaths.has(reference.path) || !reference.updatedAt) continue;
      const updatedAt = new Date(reference.updatedAt);
      if (Number.isNaN(updatedAt.getTime()) || updatedAt >= cutoff) continue;
      await this.delete(reference.path, reference.generation);
      deletedPaths.push(reference.path);
    }
    return { deletedPaths, expiredTokens: 0 };
  }
}
