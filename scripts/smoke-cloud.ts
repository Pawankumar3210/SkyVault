import { backupPrefix, canonicalDocumentPath } from '../src/server/backup-archive';
import { createCloudBackend } from '../src/server/backend';
import { sha256Hex } from '../src/server/checksum';
import { loadConfig, type CloudProvider } from '../src/server/config';
import { WorkspaceService } from '../src/server/service';
import { PENDING_UPLOAD_PREFIX } from '../src/server/storage/memory';
import { newDocument } from '../src/shared/factory';
import { createId } from '../src/shared/records';

interface CheckResult {
  name: string;
  ok: boolean;
  detail?: string;
}

const results: CheckResult[] = [];

function report(name: string, ok: boolean, detail?: string) {
  results.push({ name, ok, detail });
  console.info(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`);
}

async function check(name: string, run: () => Promise<string>) {
  try {
    report(name, true, await run());
  } catch (error) {
    report(name, false, error instanceof Error ? error.message : String(error));
  }
}

function assertSignedUrl(url: string, provider: CloudProvider) {
  const parsed = new URL(url);
  if (provider === 'supabase') {
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Signed URL has an invalid protocol.');
    if (!parsed.searchParams.has('token')) throw new Error('Signed URL has no Supabase token.');
    return;
  }
  if (parsed.protocol !== 'https:') throw new Error('Signed URL is not HTTPS.');
  if (!parsed.searchParams.has('X-Goog-Signature')) throw new Error('Signed URL has no v4 signature.');
}

async function main() {
  const config = loadConfig();
  if (config.mode !== 'cloud' || config.problems.length) {
    report('Cloud Mode configuration', false, config.problems.join(' ') || 'APP_MODE is not cloud');
    return;
  }
  report('Cloud Mode configuration', true, `provider=${config.cloudProvider} target=${config.cloudProvider === 'supabase' ? config.bucket : config.projectId}`);
  const { store, objects } = createCloudBackend(config);
  const service = new WorkspaceService(store, objects, config);
  await check('Bucket exists', async () => {
    if (!(await objects.bucketExists())) throw new Error(`Bucket ${config.bucket} is missing or inaccessible.`);
    return config.bucket;
  });
  await check('Bucket policy findings', async () => {
    const policy = await service.backupPolicy();
    const errors = policy.findings.filter((finding) => finding.level === 'error');
    if (errors.length) throw new Error(errors.map((finding) => `${finding.code}: ${finding.message}`).join('; '));
    const warnings = policy.findings.filter((finding) => finding.level === 'warning').length;
    return `${policy.findings.length} finding(s), ${warnings} warning(s), no errors`;
  });
  await check('Database round-trip', async () => {
    const id = createId('smoke');
    const row = { id, note: 'smoke-check', createdAt: new Date().toISOString() };
    try {
      await store.save('smokeTests', row);
      const loaded = await store.get<{ id: string; note: string }>('smokeTests', id);
      if (!loaded || loaded.id !== id || loaded.note !== row.note) throw new Error('Read-back did not match the written record.');
      return `wrote and read ${id}`;
    } finally {
      await store.remove('smokeTests', id);
    }
  });
  const probePath = `${PENDING_UPLOAD_PREFIX}smoke/${createId('probe')}/probe.txt`;
  await check('Signed upload URL', async () => {
    assertSignedUrl(await objects.createUploadUrl(probePath, 'text/plain', config.uploadExpirySeconds), config.cloudProvider);
    return 'signed upload URL generated';
  });
  await check('Signed download URL', async () => {
    await objects.save(probePath, new TextEncoder().encode('Sky Vault signed download probe\n'), 'text/plain');
    try {
      assertSignedUrl(await objects.createDownloadUrl(probePath, 'smoke.txt', 'attachment', config.downloadExpirySeconds), config.cloudProvider);
      return 'signed download URL generated';
    } finally {
      await objects.delete(probePath);
    }
  });
  await check('Byte-inclusive backup dry-run round-trip', async () => {
    const bytes = new TextEncoder().encode(`Sky Vault smoke backup ${createId('bytes')}\n`);
    const checksumSha256 = sha256Hex(bytes);
    const now = new Date().toISOString();
    const pending = newDocument({
      displayName: 'smoke-backup.txt',
      originalName: 'smoke-backup.txt',
      category: 'other',
      mimeType: 'text/plain',
      sizeBytes: bytes.byteLength,
      checksumSha256,
      path: 'pending',
      storageMode: objects.kind === 'supabase' ? 'supabase' : 'gcs',
      actor: { memberId: null, displayName: 'Cloud smoke' },
    }, now);
    const document = {
      ...pending,
      storageObjectPath: canonicalDocumentPath(pending),
      status: 'ready' as const,
      checksumSha256,
      pendingChecksumSha256: null,
      pendingPath: null,
      pendingOriginalName: null,
      pendingMimeType: null,
      pendingSizeBytes: null,
    };
    await objects.save(document.storageObjectPath, bytes, 'text/plain');
    await store.save('documents', document);
    try {
      const backup = await service.createBackup('smoke-dry-run', { includeBytes: true });
      try {
        const result = await service.restoreBackup(backup.id, { dryRun: true });
        if (!result.dryRun || result.verifiedFiles < 1 || result.byteCount < bytes.byteLength) {
          throw new Error(`Unexpected dry-run result: ${JSON.stringify(result)}`);
        }
        return `verified ${result.verifiedFiles} file(s), ${result.byteCount} byte(s)`;
      } finally {
        await store.remove('workspaceBackups', backup.id);
        await objects.deletePrefix(backupPrefix(backup.id), { versions: true });
      }
    } finally {
      await store.remove('documents', document.id);
      await objects.delete(document.storageObjectPath);
    }
  });
  await check('Maintenance cleanup', async () => {
    const result = await service.maintenanceCleanup();
    return `removedBackups=${result.backups.removed} markedFailed=${result.uploads.markedFailed} deletedPaths=${result.uploads.deletedPaths} expiredTokens=${result.uploads.expiredTokens}`;
  });
}

await main();
const failures = results.filter((result) => !result.ok);
if (failures.length) {
  console.error(`Cloud smoke test failed: ${failures.length} of ${results.length} checks failed.`);
  process.exitCode = 1;
} else {
  console.info(`Cloud smoke test passed: ${results.length} of ${results.length} checks passed.`);
}
