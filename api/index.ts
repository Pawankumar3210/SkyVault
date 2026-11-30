import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { AuditLog } from '../src/server/audit';
import { createCloudBackend } from '../src/server/backend';
import {
  authMiddleware,
  effectiveAuthRequired,
  INVITE_HEADER,
  requireRole,
  verifyInvite,
  withPrincipal,
  type AuthenticatedRequest,
  type Principal,
} from '../src/server/auth';
import { loadConfig, type AppConfig } from '../src/server/config';
import { ApiError, ok } from '../src/server/http';
import { logStructuredError, observe, RequestMetrics, requestId, routeTemplate } from '../src/server/observability';
import { WorkspaceService } from '../src/server/service';
import { MemoryObjectStorage, type ObjectStorage } from '../src/server/storage/memory';
import { MemoryStore, type DataStore } from '../src/server/store/memory';
import { pageItems } from '../src/shared/records';
import { ROLES, type Role } from '../src/shared/roles';

export interface CreateAppDeps {
  config?: AppConfig;
  store?: DataStore;
  objects?: ObjectStorage;
  audit?: AuditLog;
  metrics?: RequestMetrics;
}

export function createApp(deps: CreateAppDeps = {}) {
  const config = deps.config ?? loadConfig();
  const cloudReady = config.mode === 'cloud' && config.problems.length === 0;
  const backend = cloudReady ? createCloudBackend(config) : { store: new MemoryStore(), objects: new MemoryObjectStorage() };
  const store = deps.store ?? backend.store;
  const objects: ObjectStorage = deps.objects ?? backend.objects;
  const audit = deps.audit ?? new AuditLog(store, config.auditRetentionDays);
  const metrics = deps.metrics ?? new RequestMetrics();
  const service = new WorkspaceService(store, objects, config, audit);
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' }, contentSecurityPolicy: false }));
  app.use(cors({
    origin: config.corsOrigins.length ? config.corsOrigins : false,
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'X-Sky-Vault-Actor', INVITE_HEADER],
  }));
  app.use(express.json({ limit: '1mb' }));
  app.use(rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: 'draft-8', legacyHeaders: false }));
  app.use(observe({ audit, metrics }));
  app.use((req, res, next) => {
    const rewrittenRoute = typeof req.query.route === 'string' ? req.query.route : '';
    if (rewrittenRoute.startsWith('/')) req.url = `/api${rewrittenRoute}`;
    if (config.mode === 'cloud' && config.problems.length && req.path !== '/api/health') {
      res.status(503).json({ success: false, error: { code: 'CLOUD_CONFIGURATION_ERROR', message: config.problems.join(' ') } });
      return;
    }
    next();
  });
  app.use(authMiddleware(config));

  function principal(req: Request): Principal | undefined {
    return (req as AuthenticatedRequest).principal;
  }
  const principalLimits = new Map<string, { count: number; resetAt: number }>();
  app.use((req, res, next) => {
    const current = principal(req);
    if (!effectiveAuthRequired(config) || !current) { next(); return; }
    const now = Date.now();
    let entry = principalLimits.get(current.principalKey);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + 60_000 };
      principalLimits.set(current.principalKey, entry);
    }
    if (principalLimits.size > 1000) {
      for (const [key, value] of principalLimits) if (value.resetAt <= now) principalLimits.delete(key);
    }
    entry.count += 1;
    if (entry.count > config.perPrincipalRateLimit) {
      res.status(429).json({ success: false, error: { code: 'RATE_LIMITED', message: 'Too many requests for this invite. Try again shortly.' } });
      return;
    }
    next();
  });
  function actor(req: Request) {
    const body = req.body as { actor?: { memberId?: string; displayName?: string } } | undefined;
    const memberId = typeof body?.actor?.memberId === 'string' ? body.actor.memberId : undefined;
    const displayName = typeof body?.actor?.displayName === 'string' ? body.actor.displayName.slice(0, 80) : undefined;
    return withPrincipal({ memberId, displayName }, principal(req));
  }
  function id(req: Request) { return String(req.params.id ?? ''); }
  function query(req: Request) { return Object.fromEntries(Object.entries(req.query).map(([key, value]) => [key, typeof value === 'string' ? value : undefined])); }
  function send<T>(res: Response, data: T, message?: string) { res.json(ok(data, message)); }
  function role(required: Role): RequestHandler { return requireRole(config, required); }
  function route(method: 'get' | 'post' | 'patch' | 'delete', path: string, required: Role, handler: RequestHandler) {
    const middleware = role(required);
    if (method === 'get') app.get(path, middleware, handler);
    else if (method === 'post') app.post(path, middleware, handler);
    else if (method === 'patch') app.patch(path, middleware, handler);
    else app.delete(path, middleware, handler);
  }
  function asyncRoute(handler: (req: Request, res: Response) => Promise<unknown>): RequestHandler {
    return (req, res, next) => { void handler(req, res).catch(next); };
  }

  app.get('/api/health', (_req, res) => send(res, {
    mode: config.mode,
    provider: config.cloudProvider,
    configured: config.problems.length === 0,
    problems: config.problems,
    storage: objects.kind,
    auth: { required: effectiveAuthRequired(config), roles: ROLES, methods: ['invite-code'] as const },
  }));

  app.post('/api/auth/verify', (req, res, next) => {
    try {
      const code = typeof req.body?.code === 'string' ? req.body.code : '';
      const found = verifyInvite(config.invites, code);
      if (!found) {
        res.locals.auditOutcome = 'invalid_code';
        throw new ApiError(401, 'INVALID_INVITE_CODE', 'The invite code is not valid.');
      }
      res.locals.auditOutcome = 'verified';
      send(res, found);
    } catch (error) { next(error); }
  });
  app.get('/api/auth/me', role('viewer'), (req, res) => send(res, principal(req)));

  route('get', '/api/workspace', 'viewer', asyncRoute(async (_req, res) => send(res, await service.snapshot())));
  route('get', '/api/settings', 'viewer', asyncRoute(async (_req, res) => send(res, await service.settings())));
  route('patch', '/api/settings', 'admin', asyncRoute(async (req, res) => send(res, await service.updateSettings(req.body))));
  route('get', '/api/workspace/backups', 'admin', asyncRoute(async (_req, res) => send(res, await service.listBackups())));
  route('get', '/api/workspace/backup-policy', 'admin', asyncRoute(async (_req, res) => send(res, await service.backupPolicy())));
  route('post', '/api/workspace/backup', 'admin', asyncRoute(async (req, res) => send(res, await service.createBackup(
    typeof req.body?.reason === 'string' ? req.body.reason : 'manual',
    { includeBytes: typeof req.body?.includeBytes === 'boolean' ? req.body.includeBytes : undefined },
  ), 'Workspace backup created')));
  route('post', '/api/workspace/restore', 'admin', asyncRoute(async (req, res) => send(res, await service.restoreBackup(String(req.body?.backupId ?? ''), { dryRun: req.body?.dryRun === true }), 'Workspace backup restored')));
  route('get', '/api/subjects', 'viewer', asyncRoute(async (_req, res) => send(res, await service.listSubjects())));
  route('post', '/api/subjects', 'editor', asyncRoute(async (req, res) => send(res, await service.createSubject(req.body, actor(req)), 'Subject created')));
  route('patch', '/api/subjects/:id', 'editor', asyncRoute(async (req, res) => send(res, await service.updateSubject(id(req), req.body))));
  route('delete', '/api/subjects/:id', 'editor', asyncRoute(async (req, res) => send(res, await service.deleteSubject(id(req)))));
  route('post', '/api/subjects/:id/restore', 'editor', asyncRoute(async (req, res) => send(res, await service.restoreSubject(id(req)))));
  route('get', '/api/work-items', 'viewer', asyncRoute(async (req, res) => send(res, await service.listWorkItems(query(req)))));
  route('post', '/api/work-items', 'editor', asyncRoute(async (req, res) => send(res, await service.createWorkItem(req.body, actor(req)), 'Academic work created')));
  route('get', '/api/work-items/:id', 'viewer', asyncRoute(async (req, res) => send(res, await service.getWorkItem(id(req)))));
  route('patch', '/api/work-items/:id', 'editor', asyncRoute(async (req, res) => send(res, await service.updateWorkItem(id(req), req.body, actor(req)))));
  route('delete', '/api/work-items/:id', 'editor', asyncRoute(async (req, res) => send(res, await service.deleteWorkItem(id(req)))));
  route('post', '/api/work-items/:id/restore', 'editor', asyncRoute(async (req, res) => send(res, await service.restoreWorkItem(id(req)))));
  route('get', '/api/tasks', 'viewer', asyncRoute(async (req, res) => send(res, await service.listTasks(typeof req.query.workItemId === 'string' ? req.query.workItemId : undefined))));
  route('post', '/api/tasks', 'editor', asyncRoute(async (req, res) => send(res, await service.createTask(req.body, actor(req)))));
  route('patch', '/api/tasks/:id', 'editor', asyncRoute(async (req, res) => send(res, await service.updateTask(id(req), req.body, actor(req)))));
  route('delete', '/api/tasks/:id', 'editor', asyncRoute(async (req, res) => send(res, await service.deleteTask(id(req)))));
  route('get', '/api/team-members', 'viewer', asyncRoute(async (_req, res) => send(res, await service.listMembers())));
  route('post', '/api/team-members', 'editor', asyncRoute(async (req, res) => send(res, await service.createMember(req.body, actor(req)))));
  route('patch', '/api/team-members/:id', 'editor', asyncRoute(async (req, res) => send(res, await service.updateMember(id(req), req.body))));
  route('delete', '/api/team-members/:id', 'editor', asyncRoute(async (req, res) => send(res, await service.deleteMember(id(req), req.body.reassignTo, actor(req)))));
  route('post', '/api/team-members/:id/restore', 'editor', asyncRoute(async (req, res) => send(res, await service.restoreMember(id(req)), 'Teammate restored')));
  route('get', '/api/documents', 'viewer', asyncRoute(async (req, res) => send(res, await service.listDocuments(query(req)))));
  route('post', '/api/documents/upload-url', 'editor', asyncRoute(async (req, res) => send(res, await service.createUpload(req.body, actor(req)))));
  route('post', '/api/documents/:id/complete', 'editor', asyncRoute(async (req, res) => send(res, await service.completeUpload(id(req), actor(req)))));
  route('post', '/api/documents/:id/replace-url', 'editor', asyncRoute(async (req, res) => send(res, await service.replaceUpload(id(req), req.body))));
  route('get', '/api/documents/:id/download', 'viewer', asyncRoute(async (req, res) => send(res, await service.download(id(req), req.query.inline === '1' ? 'inline' : 'attachment', typeof req.query.versionId === 'string' ? req.query.versionId : undefined))));
  route('get', '/api/documents/:id/versions', 'viewer', asyncRoute(async (req, res) => send(res, await service.versions(id(req)))));
  route('post', '/api/documents/:id/versions/:versionId/restore', 'editor', asyncRoute(async (req, res) => send(res, await service.restoreVersion(id(req), String(req.params.versionId), actor(req)))));
  route('patch', '/api/documents/:id', 'editor', asyncRoute(async (req, res) => send(res, await service.updateDocument(id(req), req.body))));
  route('delete', '/api/documents/:id', 'editor', asyncRoute(async (req, res) => send(res, await service.deleteDocument(id(req), actor(req)))));
  route('post', '/api/documents/:id/restore', 'editor', asyncRoute(async (req, res) => send(res, await service.restoreDocument(id(req)))));
  route('get', '/api/templates', 'viewer', asyncRoute(async (_req, res) => send(res, await service.listTemplates())));
  route('post', '/api/templates', 'editor', asyncRoute(async (req, res) => send(res, await service.createTemplate(req.body, actor(req)))));
  route('patch', '/api/templates/:id', 'editor', asyncRoute(async (req, res) => send(res, await service.updateTemplate(id(req), req.body))));
  route('delete', '/api/templates/:id', 'editor', asyncRoute(async (req, res) => send(res, await service.deleteTemplate(id(req)))));
  route('post', '/api/templates/:id/restore', 'editor', asyncRoute(async (req, res) => send(res, await service.restoreTemplate(id(req)), 'Template restored')));
  route('get', '/api/checklists', 'viewer', asyncRoute(async (req, res) => send(res, await service.listChecklists(typeof req.query.workItemId === 'string' ? req.query.workItemId : undefined))));
  route('post', '/api/checklists', 'editor', asyncRoute(async (req, res) => send(res, await service.createChecklist(req.body, actor(req)))));
  route('patch', '/api/checklists/:id', 'editor', asyncRoute(async (req, res) => send(res, await service.updateChecklist(id(req), req.body))));
  route('get', '/api/activities', 'viewer', asyncRoute(async (req, res) => send(res, await service.listActivities(query(req)))));
  route('get', '/api/notifications', 'viewer', asyncRoute(async (_req, res) => send(res, await service.listNotifications())));
  route('post', '/api/notifications/read', 'editor', asyncRoute(async (req, res) => send(res, await service.dismissNotification(req.body.dedupeKey, req.body.title, req.body.body, req.body.href))));
  route('get', '/api/analytics', 'viewer', asyncRoute(async (req, res) => send(res, await service.analytics(query(req)))));
  route('get', '/api/search', 'viewer', asyncRoute(async (req, res) => send(res, await service.search(String(req.query.q ?? '')))));
  route('get', '/api/export', 'admin', asyncRoute(async (_req, res) => send(res, await service.exportWorkspace())));
  route('post', '/api/import', 'admin', asyncRoute(async (req, res) => send(res, await service.importWorkspace(req.body))));
  route('post', '/api/demo/seed', 'admin', asyncRoute(async (req, res) => send(res, await service.seedDemo(actor(req)))));
  route('post', '/api/demo/reset', 'admin', asyncRoute(async (_req, res) => send(res, await service.resetDemo())));
  route('post', '/api/workspace/clear', 'admin', asyncRoute(async (req, res) => send(res, await service.clearWorkspace(req.body.confirm))));
  route('post', '/api/maintenance/cleanup', 'admin', asyncRoute(async (_req, res) => send(res, await service.maintenanceCleanup(), 'Maintenance cleanup completed')));
  route('get', '/api/audit', 'admin', asyncRoute(async (req, res) => {
    const q = query(req);
    send(res, pageItems(await audit.list(), Number(q.page ?? 1), Number(q.pageSize ?? 50)));
  }));
  route('get', '/api/metrics', 'admin', (_req, res) => send(res, metrics.snapshot()));

  app.put('/api/__mock_upload/:token', role('admin'), express.raw({ type: '*/*', limit: `${config.maxFileSizeMb}mb` }), asyncRoute(async (req, res) => {
    if (!objects.consumeUpload) throw new ApiError(404, 'NOT_FOUND', 'Upload endpoint is unavailable in cloud mode.');
    await objects.consumeUpload(String(req.params.token), new Uint8Array(req.body as Buffer), req.header('content-type') ?? '');
    res.status(200).end();
  }));
  route('get', '/api/__mock_download/:token', 'admin', asyncRoute(async (req, res) => {
    if (!objects.readDownload) throw new ApiError(404, 'NOT_FOUND', 'Download endpoint is unavailable in cloud mode.');
    const file = await objects.readDownload(String(req.params.token));
    if (!file) throw new ApiError(404, 'NOT_FOUND', 'Download expired or file not found.');
    res.type(file.contentType).send(Buffer.from(file.bytes));
  }));

  app.use((_req, _res, next) => next(new ApiError(404, 'NOT_FOUND', 'API route not found.')));
  app.use((error: unknown, req: Request, res: Response, _next: NextFunction) => {
    const detail = error instanceof Error ? error.message : typeof error === 'string' ? error : 'Unknown error';
    const apiError = error instanceof ApiError
      ? error
      : new ApiError(500, 'INTERNAL_ERROR', config.nodeEnv === 'production' ? 'Something went wrong. Please try again.' : `Cloud request failed: ${detail}`);
    if (apiError.status >= 500) res.locals.auditOutcome = 'error';
    if (!(error instanceof ApiError)) {
      logStructuredError({ requestId: requestId(req), method: req.method, route: routeTemplate(req), status: apiError.status, code: apiError.code });
      if (config.nodeEnv !== 'production') console.error(JSON.stringify({ event: 'error_detail', requestId: requestId(req), message: detail }));
    }
    res.status(apiError.status).json({ success: false, error: { code: apiError.code, message: apiError.message, ...(apiError.details ? { details: apiError.details } : {}) } });
  });

  return app;
}

const app = createApp();

export default app;
