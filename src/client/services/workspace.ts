import { openDB } from 'idb';
import { buildSemesterSeed, defaultSettings } from '@shared/seed';
import type { WorkspaceSnapshot } from '@shared/types';

const demo = import.meta.env.VITE_APP_MODE !== 'cloud';
const INVITE_KEY = 'sky-vault-invite';
const dbPromise = openDB('sky-vault-sem5', 3, {
  upgrade(db, oldVersion) {
    if (!db.objectStoreNames.contains('state')) db.createObjectStore('state');
    if (!db.objectStoreNames.contains('files')) db.createObjectStore('files');
    if (!db.objectStoreNames.contains('queue')) db.createObjectStore('queue', { keyPath: 'id' });
    if (oldVersion < 3) {
      if (!db.objectStoreNames.contains('fileQueue')) db.createObjectStore('fileQueue', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('mutationStatus')) db.createObjectStore('mutationStatus', { keyPath: 'id' });
    }
  },
});

export interface ConflictDetails {
  expectedUpdatedAt?: string;
  currentUpdatedAt?: string;
  current?: Record<string, unknown>;
  submitted?: Record<string, unknown>;
  path?: string;
}

export interface QueuedMutation {
  id: string;
  path: string;
  method: string;
  body: string;
  label?: string;
  createdAt: string;
  attempts?: number;
  lastError?: string;
  status?: 'queued' | 'syncing';
}

export interface QueuedFileUpload {
  id: string;
  blob: Blob;
  metadata: Record<string, unknown>;
  createdAt: string;
  attempts: number;
  lastError?: string;
  status: 'queued' | 'syncing';
}

export interface MutationStatus {
  id: string;
  attempts: number;
  lastError?: string;
  status: 'queued' | 'syncing';
}

export class WorkspaceError extends Error {
  constructor(message: string, public code = 'REQUEST_FAILED', public status = 0, public details?: ConflictDetails) { super(message); }
}

export function getInviteToken(): string {
  try { return sessionStorage.getItem(INVITE_KEY) ?? ''; } catch { return ''; }
}

export function setInviteToken(token: string): void {
  try { sessionStorage.setItem(INVITE_KEY, token); } catch { return; }
}

export function clearInviteToken(): void {
  try { sessionStorage.removeItem(INVITE_KEY); } catch { return; }
}

export function isUnauthorized(cause: unknown): boolean {
  return cause instanceof WorkspaceError && (cause.status === 401 || cause.code === 'UNAUTHORIZED' || cause.code === 'INVALID_INVITE_CODE');
}

export async function sha256Hex(blob: Blob): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function loadWorkspace(): Promise<WorkspaceSnapshot> {
  if (!demo) return request<WorkspaceSnapshot>('/workspace');
  const db = await dbPromise;
  const existing = await db.get('state', 'workspace') as WorkspaceSnapshot | undefined;
  if (existing) return existing;
  const seeded = buildSemesterSeed(new Date());
  await db.put('state', seeded.snapshot, 'workspace');
  for (const file of seeded.files) await db.put('files', new Blob([file.bytes.slice().buffer as ArrayBuffer], { type: file.document.mimeType }), file.document.storageObjectPath);
  return seeded.snapshot;
}

export async function saveDemo(snapshot: WorkspaceSnapshot) {
  if (!demo) throw new WorkspaceError('Local workspace updates are disabled in Cloud Mode.');
  const db = await dbPromise;
  await db.put('state', snapshot, 'workspace');
}

export async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    const invite = demo ? '' : getInviteToken();
    response = await fetch(`/api${path}`, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        ...(demo ? {} : { 'X-Sky-Vault-Invite': invite }),
        ...(options.headers ?? {}),
      },
    });
  } catch (cause) {
    throw new WorkspaceError(cause instanceof Error ? cause.message : 'The network is unavailable.', 'NETWORK_ERROR', 0);
  }
  const body = await response.json().catch(() => null) as { success?: boolean; data?: T; error?: { message?: string; code?: string; details?: ConflictDetails } } | null;
  if (!response.ok || !body?.success) {
    throw new WorkspaceError(
      body?.error?.message || `Request failed (${response.status}).`,
      body?.error?.code || 'REQUEST_FAILED',
      response.status,
      body?.error?.details,
    );
  }
  return body.data as T;
}

export async function enqueueCloudMutation(path: string, method: string, body: string, label?: string): Promise<QueuedMutation> {
  const queued: QueuedMutation = { id: crypto.randomUUID(), path, method, body, label, createdAt: new Date().toISOString(), attempts: 0, status: 'queued' };
  const db = await dbPromise;
  await db.put('queue', queued);
  await db.put('mutationStatus', { id: queued.id, attempts: 0, status: 'queued' } satisfies MutationStatus);
  return queued;
}

export async function listCloudMutations(): Promise<QueuedMutation[]> {
  const db = await dbPromise;
  const queued = (await db.getAll('queue')) as QueuedMutation[];
  const statuses = (await db.getAll('mutationStatus')) as MutationStatus[];
  const byId = new Map(statuses.map((status) => [status.id, status]));
  return queued.map((item) => ({ ...item, ...(byId.get(item.id) ?? {}) }));
}

export async function removeCloudMutation(id: string): Promise<void> {
  const db = await dbPromise;
  await db.delete('queue', id);
  await db.delete('mutationStatus', id);
}

export async function recordMutationAttempt(id: string, lastError?: string): Promise<void> {
  const db = await dbPromise;
  const existing = (await db.get('mutationStatus', id)) as MutationStatus | undefined;
  await db.put('mutationStatus', { id, attempts: (existing?.attempts ?? 0) + 1, lastError, status: 'queued' } satisfies MutationStatus);
}

export async function enqueueFileUpload(blob: Blob, metadata: Record<string, unknown>): Promise<QueuedFileUpload> {
  const queued: QueuedFileUpload = { id: crypto.randomUUID(), blob, metadata, createdAt: new Date().toISOString(), attempts: 0, status: 'queued' };
  const db = await dbPromise;
  await db.put('fileQueue', queued);
  return queued;
}

export async function listFileUploads(): Promise<QueuedFileUpload[]> {
  const db = await dbPromise;
  return (await db.getAll('fileQueue')) as QueuedFileUpload[];
}

export async function removeFileUpload(id: string): Promise<void> {
  const db = await dbPromise;
  await db.delete('fileQueue', id);
}

export async function recordFileUploadAttempt(id: string, lastError?: string): Promise<void> {
  const db = await dbPromise;
  const existing = (await db.get('fileQueue', id)) as QueuedFileUpload | undefined;
  if (!existing) return;
  await db.put('fileQueue', { ...existing, attempts: existing.attempts + 1, lastError, status: 'queued' });
}

export async function putDemoFile(path: string, file: Blob) {
  const db = await dbPromise;
  await db.put('files', file, path);
}

export async function getDemoFile(path: string) {
  const db = await dbPromise;
  return await db.get('files', path) as Blob | undefined;
}

export async function resetDemoWorkspace(): Promise<WorkspaceSnapshot | null> {
  if (!demo) return null;
  const db = await dbPromise;
  await db.clear('files');
  await db.clear('state');
  return loadWorkspace();
}

export async function clearDemoWorkspace(): Promise<WorkspaceSnapshot | null> {
  if (!demo) return null;
  const db = await dbPromise;
  await db.clear('files');
  const empty: WorkspaceSnapshot = {
    subjects: [], workItems: [], tasks: [], members: [], documents: [], versions: [], templates: [], checklists: [], activities: [], notifications: [],
    settings: defaultSettings(new Date().toISOString()),
  };
  await db.put('state', empty, 'workspace');
  return empty;
}

export function isDemoMode() { return demo; }
