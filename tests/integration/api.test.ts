import { afterAll, describe, expect, it } from 'vitest';
import supertest from 'supertest';
import app, { createApp } from '../../api/index';
import { loadConfig } from '../../src/server/config';
import { WorkspaceService } from '../../src/server/service';
import { MemoryObjectStorage, PENDING_UPLOAD_PREFIX } from '../../src/server/storage/memory';
import { MemoryStore } from '../../src/server/store/memory';
import { newDocument } from '../../src/shared/factory';
import type { DocumentRecord } from '../../src/shared/types';

const api = supertest(app);

function localService() {
  const store = new MemoryStore();
  const objects = new MemoryObjectStorage();
  const config = { ...loadConfig({ APP_MODE: 'demo' }), pendingUploadTtlSeconds: 1 };
  return { store, objects, service: new WorkspaceService(store, objects, config) };
}

describe('REST API in Demo Mode', () => {
  it('reports the active backend mode without login', async () => {
    const response = await api.get('/api/health').expect(200);
    expect(response.body.success).toBe(true);
    expect(response.body.data.mode).toBe('demo');
    expect(response.body.data.auth).toEqual({ required: false, roles: ['viewer', 'editor', 'admin'], methods: ['invite-code'] });
  });

  it('keeps protected routes open without an invite header', async () => {
    await api.get('/api/workspace').expect(200);
    await api.post('/api/subjects').send({ name: 'Open demo subject', code: 'OPEN', color: '#123456' }).expect(200);
    await api.get('/api/audit').expect(200);
    await api.get('/api/metrics').expect(200);
  });

  it('validates and creates a subject', async () => {
    const response = await api.post('/api/subjects').send({ name: 'Integration subject', code: 'INT', color: '#123456' }).expect(200);
    expect(response.body.data.name).toBe('Integration subject');
    const list = await api.get('/api/subjects').expect(200);
    expect(list.body.data.some((subject: { code: string }) => subject.code === 'INT')).toBe(true);
  });

  it('rejects invalid subject payloads', async () => {
    const response = await api.post('/api/subjects').send({ name: '', code: 'TOO-LONG-FOR-THIS-CODE', color: 'red' }).expect(400);
    expect(response.body.success).toBe(false);
    expect(response.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('rejects a patch with a stale expectedUpdatedAt', async () => {
    const created = await api.post('/api/subjects').send({ name: 'Conflict subject', code: 'CFL', color: '#654321' }).expect(200);
    const original = created.body.data;
    await api.patch(`/api/subjects/${original.id}`).send({ name: 'First edit', expectedUpdatedAt: original.updatedAt }).expect(200);
    const stale = await api.patch(`/api/subjects/${original.id}`).send({ name: 'Second edit', expectedUpdatedAt: original.updatedAt }).expect(409);
    expect(stale.body.error.code).toBe('CONFLICT');
    const list = await api.get('/api/subjects').expect(200);
    expect(list.body.data.find((subject: { id: string }) => subject.id === original.id).name).toBe('First edit');
  });

  it('restores soft-deleted teammates and templates', async () => {
    const member = await api.post('/api/team-members').send({ name: 'Restore teammate' }).expect(200);
    await api.delete(`/api/team-members/${member.body.data.id}`).send({}).expect(200);
    await api.post(`/api/team-members/${member.body.data.id}/restore`).send({}).expect(200);
    const members = await api.get('/api/team-members').expect(200);
    expect(members.body.data.some((row: { id: string }) => row.id === member.body.data.id)).toBe(true);

    const template = await api.post('/api/templates').send({ name: 'Restore template', templateCategory: 'other' }).expect(200);
    await api.delete(`/api/templates/${template.body.data.id}`).expect(200);
    await api.post(`/api/templates/${template.body.data.id}/restore`).send({}).expect(200);
    const templates = await api.get('/api/templates').expect(200);
    expect(templates.body.data.some((row: { id: string }) => row.id === template.body.data.id)).toBe(true);
  });

  it('runs maintenance cleanup through the API', async () => {
    const response = await api.post('/api/maintenance/cleanup').send({}).expect(200);
    expect(response.body.data.backups.removed).toBeGreaterThanOrEqual(0);
    expect(response.body.data.uploads.ttlSeconds).toBeGreaterThan(0);
  });
});

describe('Cloud-hardening service behavior', () => {
  it('fails stale pending documents without touching ready objects', async () => {
    const { store, objects, service } = localService();
    const old = new Date(Date.now() - 60_000).toISOString();
    const stalePath = `${PENDING_UPLOAD_PREFIX}stale/doc/stale.txt`;
    const readyPath = `${PENDING_UPLOAD_PREFIX}ready/doc/ready.txt`;
    await objects.save(stalePath, new Uint8Array([1, 2, 3]), 'text/plain');
    await objects.save(readyPath, new Uint8Array([4, 5, 6]), 'text/plain');
    const stale = newDocument({
      displayName: 'Stale upload', originalName: 'stale.txt', category: 'other', mimeType: 'text/plain',
      sizeBytes: 3, path: stalePath, storageMode: 'indexeddb', actor: { memberId: null, displayName: 'Test' },
    }, old);
    const ready = newDocument({
      displayName: 'Ready file', originalName: 'ready.txt', category: 'other', mimeType: 'text/plain',
      sizeBytes: 3, path: readyPath, storageMode: 'indexeddb', actor: { memberId: null, displayName: 'Test' },
    }, old);
    await store.save('documents', { ...stale, createdAt: old, updatedAt: old });
    await store.save('documents', {
      ...ready, status: 'ready', pendingPath: null, pendingOriginalName: null,
      pendingMimeType: null, pendingSizeBytes: null, createdAt: old, updatedAt: old,
    });
    const result = await service.cleanupPendingUploads();
    expect(result.markedFailed).toBe(1);
    expect((await store.get<DocumentRecord>('documents', stale.id))?.status).toBe('failed');
    expect(await objects.stat(stalePath)).toBeNull();
    expect((await store.get<DocumentRecord>('documents', ready.id))?.status).toBe('ready');
    expect(await objects.stat(readyPath)).not.toBeNull();
  });

  it('creates automatic backups before destructive flows and restores snapshots', async () => {
    const { service } = localService();
    const subject = await service.createSubject({ name: 'Backup subject', code: 'BAK', color: '#123456' }, {});
    const backup = await service.createBackup('test');
    await service.deleteSubject(subject.id);
    expect(await service.listSubjects()).toHaveLength(0);
    const restored = await service.restoreBackup(backup.id);
    expect(restored.restored).toBe(true);
    expect((await service.getSubject(subject.id)).name).toBe('Backup subject');
    await service.clearWorkspace('CLEAR WORKSPACE');
    const backups = await service.listBackups();
    expect(backups.some((row) => row.reason === 'before_clear')).toBe(true);
  });
});

describe('Invite-code authentication, roles, and observability', () => {
  const credentials = JSON.stringify({ client_email: 'test@example.com', private_key: 'test-key' });
  const codes = { viewer: 'viewer-code', editor: 'editor-code', admin: 'admin-code' };
  const inviteConfig = loadConfig({
    APP_MODE: 'cloud',
    GCP_PROJECT_ID: 'test-project',
    GCS_BUCKET_NAME: 'test-bucket',
    GOOGLE_APPLICATION_CREDENTIALS_JSON: credentials,
    INVITE_CODES: JSON.stringify([
      { code: codes.viewer, role: 'viewer', label: 'Viewer' },
      { code: codes.editor, role: 'editor', label: 'Editor', memberId: 'mem_editor' },
      { code: codes.admin, role: 'admin', label: 'Admin' },
    ]),
  });
  const auth = supertest(createApp({ config: inviteConfig, store: new MemoryStore(), objects: new MemoryObjectStorage() }));
  const withCode = (code: string) => ({ 'X-Sky-Vault-Invite': code });

  it('reports auth requirements and fails closed without valid invite codes', () => {
    expect(inviteConfig.problems).toEqual([]);
    expect(inviteConfig.authRequired).toBe(true);
    const missing = loadConfig({ APP_MODE: 'cloud', GCP_PROJECT_ID: 'test-project', GCS_BUCKET_NAME: 'test-bucket', GOOGLE_APPLICATION_CREDENTIALS_JSON: credentials });
    expect(missing.problems.some((problem) => problem.includes('INVITE_CODES'))).toBe(true);
  });

  it('returns 503 when auth is required but no valid invites are configured', async () => {
    const brokenConfig = loadConfig({ APP_MODE: 'cloud', GCP_PROJECT_ID: 'test-project', GCS_BUCKET_NAME: 'test-bucket', GOOGLE_APPLICATION_CREDENTIALS_JSON: credentials });
    const broken = supertest(createApp({ config: brokenConfig, store: new MemoryStore(), objects: new MemoryObjectStorage() }));
    const health = await broken.get('/api/health').expect(200);
    expect(health.body.data.configured).toBe(false);
    expect(health.body.data.auth.required).toBe(true);
    const blocked = await broken.get('/api/workspace').expect(503);
    expect(blocked.body.error.code).toBe('CLOUD_CONFIGURATION_ERROR');
    expect(blocked.body.error.message).toContain('INVITE_CODES');
  });

  it('verifies invite codes without exposing the raw code', async () => {
    const verified = await auth.post('/api/auth/verify').send({ code: codes.viewer }).expect(200);
    expect(verified.body.data).toEqual({ role: 'viewer', label: 'Viewer', principalKey: expect.any(String) });
    expect(verified.body.data.principalKey).toMatch(/^[a-f0-9]{64}$/);
    const me = await auth.get('/api/auth/me').set(withCode(codes.viewer)).expect(200);
    expect(me.body.data).toEqual(verified.body.data);
    const invalid = await auth.post('/api/auth/verify').send({ code: 'wrong-code' }).expect(401);
    expect(invalid.body).toMatchObject({ success: false, error: { code: 'INVALID_INVITE_CODE' } });
  });

  it('rejects missing and invalid invites with distinct errors', async () => {
    const missing = await auth.get('/api/workspace').expect(401);
    expect(missing.body.error.code).toBe('AUTH_REQUIRED');
    const invalid = await auth.get('/api/workspace').set(withCode('wrong-code')).expect(401);
    expect(invalid.body.error.code).toBe('INVALID_INVITE_CODE');
  });

  it('allows viewer reads but rejects viewer mutations', async () => {
    await auth.get('/api/subjects').set(withCode(codes.viewer)).expect(200);
    const denied = await auth.post('/api/subjects').set(withCode(codes.viewer)).send({ name: 'Viewer subject', code: 'VWR', color: '#123456' }).expect(403);
    expect(denied.body.error.code).toBe('INSUFFICIENT_ROLE');
  });

  it('allows editor mutations but rejects admin routes', async () => {
    const created = await auth.post('/api/subjects').set(withCode(codes.editor)).send({ name: 'Editor subject', code: 'EDT', color: '#234567' }).expect(200);
    expect(created.body.data.name).toBe('Editor subject');
    await auth.patch('/api/settings').set(withCode(codes.editor)).send({ semesterName: 'Not allowed' }).expect(403);
    await auth.get('/api/export').set(withCode(codes.editor)).expect(403);
  });

  it('allows admin routes and exposes per-instance metrics', async () => {
    await auth.patch('/api/settings').set(withCode(codes.admin)).send({ semesterName: 'Allowed' }).expect(200);
    const metrics = await auth.get('/api/metrics').set(withCode(codes.admin)).expect(200);
    expect(metrics.body.data.scope).toBe('per-instance');
    expect(metrics.body.data.requests).toBeGreaterThan(0);
    await auth.get('/api/audit').set(withCode(codes.viewer)).expect(403);
  });

  it('verifies activity actors from the invite principal and ignores reported identity', async () => {
    const created = await auth.post('/api/subjects').set(withCode(codes.editor)).send({
      name: 'Verified subject', code: 'VRF', color: '#345678',
      actor: { memberId: 'mem_spoofed', displayName: 'Spoofed' },
    }).expect(200);
    const activities = await auth.get('/api/activities').set(withCode(codes.viewer)).expect(200);
    const entry = activities.body.data.items.find((row: { relatedEntityId: string }) => row.relatedEntityId === created.body.data.id);
    expect(entry).toMatchObject({ actorMemberId: 'mem_editor', actorDisplayName: 'Editor', identityVerified: true, actorRole: 'editor' });
  });

  it('keeps reported actor labels unverified when the invite has no memberId', async () => {
    const created = await auth.post('/api/subjects').set(withCode(codes.admin)).send({
      name: 'Reported subject', code: 'RPT', color: '#567890',
      actor: { displayName: 'Reported label' },
    }).expect(200);
    const activities = await auth.get('/api/activities').set(withCode(codes.viewer)).expect(200);
    const entry = activities.body.data.items.find((row: { relatedEntityId: string }) => row.relatedEntityId === created.body.data.id);
    expect(entry).toMatchObject({ actorDisplayName: 'Reported label', identityVerified: false });
    expect(entry.actorRole).toBeUndefined();
  });

  it('records security audit entries without raw invite codes', async () => {
    await auth.get('/api/workspace').expect(401);
    const audit = await auth.get('/api/audit').set(withCode(codes.admin)).expect(200);
    expect(audit.body.data.items.some((row: { status: number; outcome: string; role: string }) => row.status === 401 && row.outcome === 'auth_required' && row.role === 'anonymous')).toBe(true);
    expect(JSON.stringify(audit.body)).not.toContain(codes.viewer);
    expect(JSON.stringify(audit.body)).not.toContain(codes.admin);
  });

  it('keeps the audit log outside exports, backups, and workspace clear', async () => {
    const before = await auth.get('/api/audit').set(withCode(codes.admin)).expect(200);
    const exported = await auth.get('/api/export').set(withCode(codes.admin)).expect(200);
    expect(JSON.stringify(exported.body)).not.toContain('requestId');
    await auth.post('/api/workspace/clear').set(withCode(codes.admin)).send({ confirm: 'CLEAR WORKSPACE' }).expect(200);
    const after = await auth.get('/api/audit').set(withCode(codes.admin)).expect(200);
    expect(after.body.data.total).toBeGreaterThanOrEqual(before.body.data.total);
  });

  it('returns safe conflict details for stale patches', async () => {
    const created = await auth.post('/api/subjects').set(withCode(codes.editor)).send({ name: 'Conflict subject', code: 'CNF', color: '#456789' }).expect(200);
    const original = created.body.data;
    await auth.patch(`/api/subjects/${original.id}`).set(withCode(codes.editor)).send({ name: 'First edit', expectedUpdatedAt: original.updatedAt }).expect(200);
    const stale = await auth.patch(`/api/subjects/${original.id}`).set(withCode(codes.editor)).send({ name: 'Second edit', expectedUpdatedAt: original.updatedAt }).expect(409);
    expect(stale.body.error.code).toBe('CONFLICT');
    expect(stale.body.error.message).toBe('This record changed since you opened it. Reload and try again.');
    const details = stale.body.error.details;
    expect(details.expectedUpdatedAt).toBe(original.updatedAt);
    expect(details.currentUpdatedAt).not.toBe(original.updatedAt);
    expect(details.path).toBe('/api/subjects/:id');
    expect(details.current.name).toBe('First edit');
    expect(details.submitted.name).toBe('Second edit');
  });
});

afterAll(() => { /* Express is exported as a function and does not open a listening socket in tests. */ });
