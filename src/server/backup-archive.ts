import { buildObjectPath } from '../shared/files';
import type { DocumentRecord, DocumentVersion, WorkspaceSnapshot } from '../shared/types';
import { isSha256Hex, sha256Hex } from './checksum';
import { PENDING_UPLOAD_PREFIX } from './storage/memory';

export const BACKUP_PREFIX = 'backups/';
export const MANIFEST_NAME = 'manifest.json';

export interface BackupFileEntry {
  sha256: string;
  sizeBytes: number;
  mimeType: string;
  originalName: string;
}

export interface BackupDocumentEntry {
  record: DocumentRecord;
  sha256: string;
  objectVersion: number;
}

export interface BackupVersionEntry {
  record: DocumentVersion;
  sha256: string;
  objectVersion: number;
}

export interface BackupManifest {
  format: 'sky-vault-backup';
  version: 2;
  backupId: string;
  reason: string;
  createdAt: string;
  expiresAt: string;
  includeBytes: boolean;
  checksumAlgorithm: 'sha256';
  checksumSha256?: string;
  files: BackupFileEntry[];
  documents: BackupDocumentEntry[];
  versions: BackupVersionEntry[];
  snapshot: WorkspaceSnapshot;
}

export interface BackupManifestInput {
  backupId: string;
  reason: string;
  createdAt: string;
  expiresAt: string;
  files: BackupFileEntry[];
  documents: BackupDocumentEntry[];
  versions: BackupVersionEntry[];
  snapshot: WorkspaceSnapshot;
}

export function backupPrefix(id: string): string {
  const safe = id.replace(/[^a-zA-Z0-9_-]/g, '');
  return `${BACKUP_PREFIX}${safe}/`;
}

export function manifestPath(id: string): string {
  return `${backupPrefix(id)}${MANIFEST_NAME}`;
}

export function archivedFilePath(id: string, sha256: string): string {
  return `${backupPrefix(id)}files/${sha256}.bin`;
}

export function canonicalJson(value: unknown): string {
  const normalize = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(normalize);
    if (input && typeof input === 'object') {
      const entries = Object.entries(input as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right));
      return Object.fromEntries(entries.map(([key, entry]) => [key, normalize(entry)]));
    }
    return input;
  };
  return JSON.stringify(normalize(value));
}

export function manifestChecksum(manifest: BackupManifest): string {
  const copy: BackupManifest = { ...manifest };
  delete copy.checksumSha256;
  return sha256Hex(new TextEncoder().encode(canonicalJson(copy)));
}

export function buildManifest(input: BackupManifestInput): BackupManifest {
  const manifest: BackupManifest = {
    format: 'sky-vault-backup',
    version: 2,
    backupId: input.backupId,
    reason: input.reason,
    createdAt: input.createdAt,
    expiresAt: input.expiresAt,
    includeBytes: true,
    checksumAlgorithm: 'sha256',
    files: input.files,
    documents: input.documents,
    versions: input.versions,
    snapshot: input.snapshot,
  };
  return { ...manifest, checksumSha256: manifestChecksum(manifest) };
}

export function readManifest(bytes: Uint8Array): BackupManifest {
  let parsed: BackupManifest;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes)) as BackupManifest;
  } catch {
    throw new Error('The backup manifest is not valid JSON.');
  }
  if (!parsed || parsed.format !== 'sky-vault-backup' || parsed.version !== 2 || !parsed.snapshot?.settings) {
    throw new Error('The backup manifest format is not supported.');
  }
  if (!Array.isArray(parsed.files) || !Array.isArray(parsed.documents) || !Array.isArray(parsed.versions)) {
    throw new Error('The backup manifest is missing file entries.');
  }
  if (!isSha256Hex(parsed.checksumSha256)) throw new Error('The backup manifest checksum is missing.');
  if (manifestChecksum(parsed) !== parsed.checksumSha256) throw new Error('The backup manifest checksum did not match its contents.');
  return parsed;
}

export function canonicalPath(input: {
  subjectCode?: string | null;
  workItemId?: string | null;
  category: string;
  documentId: string;
  fileName: string;
  objectVersion?: number | null;
}): string {
  const version = Number.isInteger(input.objectVersion) && Number(input.objectVersion) > 0 ? Number(input.objectVersion) : 1;
  return PENDING_UPLOAD_PREFIX + buildObjectPath({
    subjectCode: input.subjectCode,
    workItemId: input.workItemId,
    category: input.category,
    documentId: input.documentId,
    fileName: `${input.documentId}-v${version}-${input.fileName}`,
  });
}

export function canonicalDocumentPath(record: DocumentRecord, subjectCode?: string | null): string {
  return canonicalPath({
    subjectCode,
    workItemId: record.workItemId,
    category: record.category,
    documentId: record.id,
    fileName: record.originalName,
    objectVersion: record.version,
  });
}

export function canonicalVersionPath(record: DocumentVersion, subjectCode?: string | null): string {
  return canonicalPath({
    subjectCode,
    workItemId: record.workItemId,
    category: record.category ?? 'other',
    documentId: record.documentId,
    fileName: record.originalName,
    objectVersion: record.objectVersion ?? record.version + 1,
  });
}

export function objectVersionFromPath(path: string, documentId: string, fallback: number): number {
  const fileName = path.split('/').pop() ?? '';
  const prefix = `${documentId}-v`;
  if (!fileName.startsWith(prefix)) return fallback;
  const match = /^(\d+)-/.exec(fileName.slice(prefix.length));
  const parsed = match ? Number(match[1]) : NaN;
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}
