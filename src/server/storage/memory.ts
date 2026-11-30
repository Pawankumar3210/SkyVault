export const PENDING_UPLOAD_PREFIX = 'pending/uploads/';

export interface StoredObject {
  path: string;
  bytes: Uint8Array;
  contentType: string;
}

export interface StoredObjectReference {
  path: string;
  size: number;
  contentType: string;
  generation?: string;
  updatedAt?: string;
}

export interface BucketDescription {
  name: string;
  location: string | null;
  storageClass: string | null;
  versioningEnabled: boolean;
  noncurrentVersionTtlDays: number | null;
  retentionPolicy: { retentionDays: number; effectiveTime: string | null; isLocked: boolean } | null;
  publicAccessPrevention: string | null;
  uniformBucketLevelAccess: boolean;
  softDeleteRetentionSeconds: number | null;
}

export interface ListOptions {
  versions?: boolean;
}

export interface CleanupOptions {
  now: Date;
  cutoff: Date;
  preservePaths: Set<string>;
}

export interface CleanupResult {
  deletedPaths: string[];
  expiredTokens: number;
}

export interface ObjectStorage {
  kind: 'memory' | 'gcs' | 'supabase';
  createUploadUrl(path: string, contentType: string, expiresSeconds: number): Promise<string>;
  createDownloadUrl(path: string, fileName: string, disposition: 'inline' | 'attachment', expiresSeconds: number): Promise<string>;
  readHead(path: string, length: number): Promise<Uint8Array | null>;
  read(path: string): Promise<Uint8Array | null>;
  stat(path: string): Promise<{ size: number; contentType: string } | null>;
  save(path: string, bytes: Uint8Array, contentType: string): Promise<void>;
  delete(path: string, generation?: string): Promise<void>;
  list(prefix: string, options?: ListOptions): Promise<StoredObjectReference[]>;
  deletePrefix(prefix: string, options?: ListOptions): Promise<string[]>;
  bucketExists(): Promise<boolean>;
  describeBucket(): Promise<BucketDescription>;
  consumeUpload?(token: string, bytes: Uint8Array, contentType: string): Promise<void>;
  readDownload?(token: string): Promise<StoredObject | null>;
  cleanupExpiredUploads?(options: CleanupOptions): Promise<CleanupResult>;
}

interface PendingUpload {
  path: string;
  contentType: string;
  expiresAt: number;
}

interface PendingDownload {
  path: string;
  fileName: string;
  disposition: 'inline' | 'attachment';
  expiresAt: number;
}

export class MemoryObjectStorage implements ObjectStorage {
  kind = 'memory' as const;
  private objects = new Map<string, StoredObject>();
  private uploads = new Map<string, PendingUpload>();
  private downloads = new Map<string, PendingDownload>();
  private pendingObjects = new Map<string, { expiresAt: number }>();

  async createUploadUrl(path: string, contentType: string, expiresSeconds: number): Promise<string> {
    const token = crypto.randomUUID().replace(/-/g, '');
    const expiresAt = Date.now() + expiresSeconds * 1000;
    this.uploads.set(token, { path, contentType, expiresAt });
    if (path.startsWith(PENDING_UPLOAD_PREFIX)) this.pendingObjects.set(path, { expiresAt });
    return `/api/__mock_upload/${token}`;
  }

  async createDownloadUrl(path: string, fileName: string, disposition: 'inline' | 'attachment', expiresSeconds: number): Promise<string> {
    const token = crypto.randomUUID().replace(/-/g, '');
    this.downloads.set(token, { path, fileName, disposition, expiresAt: Date.now() + expiresSeconds * 1000 });
    return `/api/__mock_download/${token}`;
  }

  async consumeUpload(token: string, bytes: Uint8Array, contentType: string): Promise<void> {
    const pending = this.uploads.get(token);
    if (!pending || pending.expiresAt < Date.now()) throw new Error('Upload URL expired.');
    this.objects.set(pending.path, { path: pending.path, bytes, contentType: contentType || pending.contentType });
    this.uploads.delete(token);
    this.pendingObjects.delete(pending.path);
  }

  async readDownload(token: string): Promise<StoredObject | null> {
    const pending = this.downloads.get(token);
    if (!pending || pending.expiresAt < Date.now()) return null;
    return this.objects.get(pending.path) ?? null;
  }

  async readHead(path: string, length: number): Promise<Uint8Array | null> {
    const object = this.objects.get(path);
    if (!object) return null;
    return object.bytes.subarray(0, length);
  }

  async read(path: string): Promise<Uint8Array | null> {
    const object = this.objects.get(path);
    return object ? object.bytes.slice() : null;
  }

  async stat(path: string): Promise<{ size: number; contentType: string } | null> {
    const object = this.objects.get(path);
    if (!object) return null;
    return { size: object.bytes.byteLength, contentType: object.contentType };
  }

  async save(path: string, bytes: Uint8Array, contentType: string): Promise<void> {
    this.objects.set(path, { path, bytes, contentType });
  }

  async delete(path: string, _generation?: string): Promise<void> {
    this.objects.delete(path);
    this.pendingObjects.delete(path);
  }

  async list(prefix: string, _options: ListOptions = {}): Promise<StoredObjectReference[]> {
    return [...this.objects.values()]
      .filter((object) => object.path.startsWith(prefix))
      .map((object) => ({ path: object.path, size: object.bytes.byteLength, contentType: object.contentType }));
  }

  async deletePrefix(prefix: string, options: ListOptions = {}): Promise<string[]> {
    const references = await this.list(prefix, options);
    for (const reference of references) await this.delete(reference.path, reference.generation);
    return references.map((reference) => reference.path);
  }

  async bucketExists(): Promise<boolean> {
    return true;
  }

  async describeBucket(): Promise<BucketDescription> {
    return {
      name: 'memory',
      location: null,
      storageClass: null,
      versioningEnabled: false,
      noncurrentVersionTtlDays: null,
      retentionPolicy: null,
      publicAccessPrevention: 'unspecified',
      uniformBucketLevelAccess: true,
      softDeleteRetentionSeconds: null,
    };
  }

  async cleanupExpiredUploads({ now, cutoff, preservePaths }: CleanupOptions): Promise<CleanupResult> {
    let expiredTokens = 0;
    for (const [token, pending] of this.uploads) {
      if (pending.expiresAt <= now.getTime()) {
        this.uploads.delete(token);
        expiredTokens += 1;
      }
    }
    for (const [token, pending] of this.downloads) {
      if (pending.expiresAt <= now.getTime()) {
        this.downloads.delete(token);
        expiredTokens += 1;
      }
    }
    const deletedPaths: string[] = [];
    for (const [path, pending] of this.pendingObjects) {
      if (pending.expiresAt <= cutoff.getTime() && !preservePaths.has(path)) {
        this.objects.delete(path);
        this.pendingObjects.delete(path);
        deletedPaths.push(path);
      }
    }
    return { deletedPaths, expiredTokens };
  }
}
