import { createHash, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { hasRole, isRole, type Role } from '../shared/roles';
import { ApiError } from './http';

export const INVITE_HEADER = 'X-Sky-Vault-Invite';

export interface Principal {
  role: Role;
  memberId?: string;
  label: string;
  principalKey: string;
}

export interface InviteRecord {
  codeHash: string;
  role: Role;
  memberId?: string;
  label: string;
}

export interface AuthSettings {
  mode: 'demo' | 'cloud';
  authRequired: boolean;
  invites: InviteRecord[];
}

export interface AuthenticatedRequest extends Request {
  principal?: Principal;
  inviteError?: 'INVALID_INVITE_CODE';
  requestId?: string;
}

const VERIFIED_PRINCIPAL: unique symbol = Symbol('skyVaultPrincipal');

export function hashCode(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function createInvite(input: { code: string; role: Role; memberId?: string; label?: string }): InviteRecord {
  return {
    codeHash: hashCode(input.code),
    role: input.role,
    ...(input.memberId ? { memberId: input.memberId } : {}),
    label: input.label?.trim() || `${input.role} invite`,
  };
}

export function parseInviteCodes(value: string | undefined, problems: string[]): InviteRecord[] {
  if (!value?.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    problems.push('INVITE_CODES is not valid JSON.');
    return [];
  }
  if (!Array.isArray(parsed)) {
    problems.push('INVITE_CODES must be a JSON array.');
    return [];
  }
  const invites: InviteRecord[] = [];
  const seen = new Set<string>();
  parsed.forEach((entry, index) => {
    const position = index + 1;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      problems.push(`INVITE_CODES entry ${position} is not an object.`);
      return;
    }
    const item = entry as Record<string, unknown>;
    if (typeof item.code !== 'string' || !item.code.trim() || !isRole(item.role)) {
      problems.push(`INVITE_CODES entry ${position} is missing a code or a valid role.`);
      return;
    }
    if (item.memberId !== undefined && (typeof item.memberId !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(item.memberId))) {
      problems.push(`INVITE_CODES entry ${position} has an invalid memberId.`);
      return;
    }
    if (item.label !== undefined && (typeof item.label !== 'string' || item.label.length > 120)) {
      problems.push(`INVITE_CODES entry ${position} has an invalid label.`);
      return;
    }
    const invite = createInvite({ code: item.code, role: item.role, memberId: item.memberId, label: item.label });
    if (seen.has(invite.codeHash)) {
      problems.push(`INVITE_CODES entry ${position} duplicates an earlier code.`);
      return;
    }
    seen.add(invite.codeHash);
    invites.push(invite);
  });
  return invites;
}

export function principalFromInvite(invite: InviteRecord): Principal {
  return {
    role: invite.role,
    ...(invite.memberId ? { memberId: invite.memberId } : {}),
    label: invite.label,
    principalKey: invite.codeHash,
  };
}

export function verifyInvite(invites: InviteRecord[], code: unknown): Principal | null {
  if (typeof code !== 'string' || !code) return null;
  const candidate = Buffer.from(hashCode(code), 'hex');
  let matched: InviteRecord | undefined;
  for (const invite of invites) {
    const expected = Buffer.from(invite.codeHash, 'hex');
    if (expected.length === candidate.length && timingSafeEqual(expected, candidate)) matched = invite;
  }
  return matched ? principalFromInvite(matched) : null;
}

export function effectiveAuthRequired(settings: AuthSettings): boolean {
  return settings.mode === 'cloud' && settings.authRequired;
}

export function authMiddleware(settings: AuthSettings) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const request = req as AuthenticatedRequest;
    if (!effectiveAuthRequired(settings)) {
      request.principal = {
        role: 'admin',
        label: settings.mode === 'demo' ? 'Demo Mode' : 'Unauthenticated access',
        principalKey: hashCode(settings.mode === 'demo' ? 'demo' : 'anonymous'),
      };
      next();
      return;
    }
    const code = req.header(INVITE_HEADER);
    if (!code) {
      next();
      return;
    }
    const principal = verifyInvite(settings.invites, code);
    if (principal) request.principal = principal;
    else request.inviteError = 'INVALID_INVITE_CODE';
    next();
  };
}

export function requireRole(settings: AuthSettings, required: Role) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!effectiveAuthRequired(settings)) {
      next();
      return;
    }
    const request = req as AuthenticatedRequest;
    _res.locals.auditOutcome = 'allowed';
    if (request.inviteError) {
      _res.locals.auditOutcome = 'invalid_invite';
      next(new ApiError(401, 'INVALID_INVITE_CODE', 'The invite code is not valid.'));
      return;
    }
    if (!request.principal) {
      _res.locals.auditOutcome = 'auth_required';
      next(new ApiError(401, 'AUTH_REQUIRED', 'An invite code is required for this workspace.'));
      return;
    }
    if (!hasRole(request.principal.role, required)) {
      _res.locals.auditOutcome = 'insufficient_role';
      next(new ApiError(403, 'INSUFFICIENT_ROLE', `This action requires the ${required} role.`));
      return;
    }
    next();
  };
}

export function withPrincipal<T extends object>(input: T, principal: Principal | undefined): T {
  if (!principal) return input;
  const next = { ...input };
  Object.defineProperty(next, VERIFIED_PRINCIPAL, { value: principal });
  return next;
}

export function principalFromInput(input: unknown): Principal | undefined {
  if (!input || typeof input !== 'object') return undefined;
  return (input as { [VERIFIED_PRINCIPAL]?: Principal })[VERIFIED_PRINCIPAL];
}
