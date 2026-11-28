import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { Role } from '../shared/roles';
import type { AuditLog, AuditOutcome } from './audit';
import type { AuthenticatedRequest } from './auth';

export interface MetricsSnapshot {
  scope: 'per-instance';
  generatedAt: string;
  requests: number;
  statusClasses: Record<string, number>;
  methods: Record<string, number>;
  routes: Record<string, number>;
  outcomes: Record<string, number>;
  errors: number;
}

function sortedCounts(values: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(values).sort(([a], [b]) => a.localeCompare(b)));
}

export class RequestMetrics {
  private total = 0;
  private statusClasses: Record<string, number> = {};
  private methods: Record<string, number> = {};
  private routes: Record<string, number> = {};
  private outcomes: Record<string, number> = {};

  record(input: { method: string; route: string; status: number; outcome: string }): void {
    this.total += 1;
    const statusClass = `${Math.floor(input.status / 100)}xx`;
    this.statusClasses[statusClass] = (this.statusClasses[statusClass] ?? 0) + 1;
    this.methods[input.method] = (this.methods[input.method] ?? 0) + 1;
    this.routes[input.route] = (this.routes[input.route] ?? 0) + 1;
    this.outcomes[input.outcome] = (this.outcomes[input.outcome] ?? 0) + 1;
  }

  snapshot(): MetricsSnapshot {
    return {
      scope: 'per-instance',
      generatedAt: new Date().toISOString(),
      requests: this.total,
      statusClasses: sortedCounts(this.statusClasses),
      methods: sortedCounts(this.methods),
      routes: sortedCounts(this.routes),
      outcomes: sortedCounts(this.outcomes),
      errors: (this.statusClasses['5xx'] ?? 0) + (this.outcomes['error'] ?? 0),
    };
  }
}

export function requestId(req: Request): string {
  return (req as AuthenticatedRequest).requestId ?? 'unknown';
}

export function routeTemplate(req: Request): string {
  const matched = req.route?.path;
  if (typeof matched === 'string') return `${req.baseUrl}${matched}`;
  if (matched instanceof RegExp) return `${req.baseUrl}${matched.source}`;
  const segments = req.path.split('/').map((segment) => {
    if (/^[a-f0-9]{8}-[a-f0-9-]{27}$/i.test(segment)) return ':id';
    if (/^(act|sub|work|task|mem|doc|ver|bak|note|item|chk)_[a-z0-9]{8,}$/i.test(segment)) return ':id';
    if (segment.length > 24 && /^[a-z0-9_-]+$/i.test(segment)) return ':token';
    return segment;
  });
  return segments.join('/');
}

export function logStructuredError(input: { requestId: string; method: string; route: string; status: number; code: string }): void {
  console.error(JSON.stringify({ event: 'error', ...input }));
}

export function observe(options: { audit: AuditLog; metrics: RequestMetrics }) {
  return (req: Request, res: Response, next: NextFunction) => {
    const started = performance.now();
    const authenticated = req as AuthenticatedRequest;
    authenticated.requestId = randomUUID();
    const id = authenticated.requestId;
    res.setHeader('X-Request-Id', id);
    res.on('finish', () => {
      const durationMs = Math.round(performance.now() - started);
      const route = routeTemplate(req);
      const principal = authenticated.principal;
      const role: Role | 'anonymous' = principal?.role ?? 'anonymous';
      const outcome = (res.locals.auditOutcome as AuditOutcome | undefined) ?? (res.statusCode >= 500 ? 'error' : 'allowed');
      const log = {
        event: 'request',
        requestId: id,
        method: req.method,
        route,
        status: res.statusCode,
        durationMs,
        role,
        principalKey: principal?.principalKey ?? null,
      };
      options.metrics.record({ method: req.method, route, status: res.statusCode, outcome });
      console.info(JSON.stringify(log));
      if (route === '/api/health') return;
      void options.audit.record({ ...log, outcome }).catch(() => {
        logStructuredError({ requestId: id, method: req.method, route, status: res.statusCode, code: 'AUDIT_WRITE_FAILED' });
      });
    });
    next();
  };
}
