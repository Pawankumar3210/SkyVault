import { describe, expect, it } from 'vitest';
import supertest from 'supertest';
import { createApp } from '../../api/index';
import { manifestPath, readManifest } from '../../src/server/backup-archive';
import { analyzeBackupPolicy } from '../../src/server/backup-policy';
import { sha256Hex } from '../../src/server/checksum';
import { loadConfig } from '../../src/server/config';
import { WorkspaceService } from '../../src/server/service';
import type { FileScanner } from '../../src/server/scan';
import { MemoryObjectStorage, type BucketDescription } from '../../src/server/storage/memory';
import { MemoryStore } from '../../src/server/store/memory';
import { newDocument } from '../../src/shared/factory';
import type { DocumentRecord, WorkspaceBackup } from '../../src/shared/types';

function localService(scanner?: FileScanner) {
  const store = new MemoryStore();
  const objects = new MemoryObjectStorage();
  const config = { ...loadConfig({ APP_MODE: 'demo' }), maxFileSizeMb: 10 };
  return { store, objects, config, service: new WorkspaceService(store, objects, config, undefined, scanner) };
}

function readyDocument(bytes: Uint8Array, originalName = 'report.txt') {
  const checksumSha256 = sha256Hex(bytes);
  const base = newDocument({
    displayName: originalName.replace(/\.[^.]+$/, ''),
    originalName,
    category: 'other',
    mimeType: 'text/plain',
    sizeBytes: bytes.byteLength,
    checksumSha256,
    path: 'pending',
    storageMode: 'indexeddb',
    actor: { memberId: null, displayName: 'Test' },
  }, new Date().toISOString());
  return {
    ...base,
    storageObjectPath: `documents/${base.id}/${base.id}-v1-${originalName}`,
    status: 'ready' as const,
    checksumSha256,
    pendingChecksumSha256: null,
    pendingPath: null,
    pendingOriginalName: null,
    pendingMimeType: null,
    pendingSizeBytes: null,
  };
}

async function seedReadyDocument(store: MemoryStore, objects: MemoryObjectStorage, bytes: Uint8Array, originalName = 'report.txt') {
  const document = readyDocument(bytes, originalName);
  await objects.save(document.storageObjectPath, bytes, 'text/plain');
  await store.save('documents', document);
  return document;
}

const uploadMeta = (bytes: Uint8Array, checksumSha256?: string) => ({
  displayName: 'Checksum check',
  originalName: 'checksum.txt',
  category: 'other' as const,
  mimeType: 'text/plain',
  sizeBytes: bytes.byteLength,
  headerBase64: Buffer.from(bytes.subarray(0, 16)).toString('base64'),
  ...(checksumSha256 ? { checksumSha256 } : {}),
});

describe('Byte-inclusive backups and restore', () => {
  it('rejects an upload whose stored bytes do not match the declared checksum', async () => {
    const { store, objects, service } = localService();
    const bytes = new TextEncoder().encode('Sky Vault checksum verification\n');
    const prepared = await service.createUpload(uploadMeta(bytes, '0'.repeat(64)), {});
    const token = prepared.uploadUrl.split('/').pop() ?? '';
    await objects.consumeUpload(token, bytes, 'text/plain');

    await expect(service.completeUpload(prepared.document.id, {})).rejects.toMatchObject({
      code: 'FILE_REJECTED',
      message: expect.stringContaining('checksum'),
    });
    expect((await store.get<DocumentRecord>('documents', prepared.document.id))?.status).toBe('failed');
    expect(await objects.stat(prepared.document.storageObjectPath)).toBeNull();
  });

  it('uses the injected scanner seam for uploads and backup preflight', async () => {
    const rejecting: FileScanner = {
      async scan() {
        return { ok: false, message: 'Scanner veto', checksumSha256: '', extension: null, mimeType: 'text/plain' };
      },
    };
    const upload = localService(rejecting);
    const bytes = new TextEncoder().encode('Scanner rejection\n');
    await expect(upload.service.createUpload(uploadMeta(bytes), {})).rejects.toThrow('Scanner veto');

    const backup = localService(rejecting);
    await seedReadyDocument(backup.store, backup.objects, bytes);
    await expect(backup.service.createBackup('scanner')).rejects.toMatchObject({ code: 'BACKUP_PREFLIGHT_FAILED' });
  });

  it('backs up and restores bytes with verified canonical paths in memory mode', async () => {
    const { store, objects, service } = localService();
    const bytes = new TextEncoder().encode('Byte-inclusive backup payload\n');
    const document = await seedReadyDocument(store, objects, bytes);
    const backup = await service.createBackup('byte-test');

    expect(backup.includeBytes).toBe(true);
    expect(backup.fileCount).toBe(1);
    const manifest = readManifest(await objects.read(manifestPath(backup.id)) as Uint8Array);
    expect(manifest.files).toHaveLength(1);
    expect(manifest.documents[0].record.storageObjectPath).not.toBe(document.storageObjectPath);

    await store.remove('documents', document.id);
    await objects.delete(document.storageObjectPath);
    const result = await service.restoreBackup(backup.id);

    expect(result).toMatchObject({ restored: true, verifiedFiles: 1, byteCount: bytes.byteLength, skippedCloudFiles: 0 });
    const restored = await store.get<DocumentRecord>('documents', document.id);
    expect(restored?.checksumSha256).toBe(sha256Hex(bytes));
    expect(restored?.storageObjectPath).toBe(manifest.documents[0].record.storageObjectPath);
    expect(await objects.read(restored?.storageObjectPath ?? '')).toEqual(bytes);
  });

  it('deduplicates identical byte payloads in the archive manifest', async () => {
    const { store, objects, service } = localService();
    const bytes = new TextEncoder().encode('Identical shared bytes\n');
    await seedReadyDocument(store, objects, bytes, 'alpha.txt');
    await seedReadyDocument(store, objects, bytes, 'beta.txt');
    const backup = await service.createBackup('dedupe');
    const manifest = readManifest(await objects.read(manifestPath(backup.id)) as Uint8Array);

    expect(manifest.documents).toHaveLength(2);
    expect(manifest.files).toHaveLength(1);
    expect(backup.fileCount).toBe(1);
    expect(backup.byteCount).toBe(bytes.byteLength);
  });

  it('restores legacy metadata-only backups with dry-run support', async () => {
    const { store, service } = localService();
    const subject = await service.createSubject({ name: 'Legacy backup', code: 'LEG', color: '#123456' }, {});
    const backup = await service.createBackup('legacy', { includeBytes: false });
    expect((await store.get<WorkspaceBackup>('workspaceBackups', backup.id))?.snapshot).toBeDefined();

    await service.deleteSubject(subject.id);
    const dryRun = await service.restoreBackup(backup.id, { dryRun: true });
    expect(dryRun).toMatchObject({ restored: false, dryRun: true, verifiedFiles: 0 });
    expect((await store.get<{ isDeleted: boolean }>('subjects', subject.id))?.isDeleted).toBe(true);

    const restored = await service.restoreBackup(backup.id);
    expect(restored.restored).toBe(true);
    expect((await service.getSubject(subject.id)).name).toBe('Legacy backup');
  });

  it('deletes expired archive prefixes before removing backup metadata', async () => {
    const { store, objects, service } = localService();
    await seedReadyDocument(store, objects, new TextEncoder().encode('Expiring archive\n'));
    const backup = await service.createBackup('expiring');
    const prefix = backup.archivePrefix ?? '';
    const metadata = await store.get<WorkspaceBackup>('workspaceBackups', backup.id);
    await store.save('workspaceBackups', { ...metadata!, expiresAt: new Date(Date.now() - 1000).toISOString() });

    const result = await service.cleanupBackups();
    expect(result).toMatchObject({ removed: 1, deletedPrefixes: 1 });
    expect(await objects.list(prefix, { versions: true })).toHaveLength(0);
    expect(await store.get('workspaceBackups', backup.id)).toBeNull();
  });
});

describe('Bucket policy findings', () => {
  const metadata: BucketDescription = {
    name: 'test-bucket',
    location: 'us-east1',
    storageClass: 'NEARLINE',
    versioningEnabled: false,
    noncurrentVersionTtlDays: null,
    retentionPolicy: { retentionDays: 30, effectiveTime: new Date().toISOString(), isLocked: false },
    publicAccessPrevention: 'inherited',
    uniformBucketLevelAccess: false,
    softDeleteRetentionSeconds: 604800,
  };

  it('reports configuration findings without mutating bucket settings', async () => {
    const objects = new MemoryObjectStorage();
    objects.describeBucket = async () => metadata;
    const app = createApp({ store: new MemoryStore(), objects });
    const response = await supertest(app).get('/api/workspace/backup-policy').expect(200);
    expect(response.body.data.ok).toBe(false);
    const codes = (response.body.data.findings as { code: string; level: string }[]).map((finding) => finding.code);
    expect(codes).toEqual(expect.arrayContaining([
      'VERSIONING_DISABLED',
      'NONCURRENT_LIFECYCLE_MISSING',
      'RETENTION_POLICY_EXCEEDS_BACKUP_RETENTION',
      'PUBLIC_ACCESS_PREVENTION_MISSING',
      'UNIFORM_BUCKET_ACCESS_MISSING',
      'REGION_MISMATCH',
      'STORAGE_CLASS_UNEXPECTED',
      'SOFT_DELETE_ENABLED',
    ]));
  });

  it('escalates versioning to an error when required', () => {
    const config = { ...loadConfig({ APP_MODE: 'demo' }), backupVersioningRequired: true };
    const report = analyzeBackupPolicy(config, true, metadata, new Date().toISOString());
    expect(report.findings.find((finding) => finding.code === 'VERSIONING_DISABLED')?.level).toBe('error');
  });
});
