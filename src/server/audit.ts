import { randomUUID } from 'node:crypto';
import type { Role } from '../shared/roles';
import type { DataStore } from './store/memory';

export const AUDIT_COLLECTION = 'securityAuditLog';

export type AuditOutcome = 'allowed' | 'verified' | 'invalid_code' | 'auth_required' | 'invalid_invite' | 'insufficient_role' | 'error';

export interface AuditEntry {
  id: string;
  requestId: string;
  createdAt: string;
  method: string;
  route: string;
  status: number;
  durationMs: number;
  role: Role | 'anonymous';
  principalKey: string | null;
  outcome: AuditOutcome;
}

export class AuditLog {
  constructor(
    private store: DataStore,
    private retentionDays: number,
  ) {}

  async record(input: Omit<AuditEntry, 'id' | 'createdAt'>): Promise<AuditEntry> {
    const entry: AuditEntry = { ...input, id: `aud_${randomUUID().replace(/-/g, '').slice(0, 20)}`, createdAt: new Date().toISOString() };
    return this.store.save<AuditEntry>(AUDIT_COLLECTION, entry);
  }

  async list(): Promise<AuditEntry[]> {
    const entries = await this.store.list<AuditEntry>(AUDIT_COLLECTION);
    return entries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async cleanup(): Promise<{ removed: number; retentionDays: number }> {
    const cutoff = Date.now() - this.retentionDays * 86_400_000;
    const entries = await this.store.list<AuditEntry>(AUDIT_COLLECTION);
    let removed = 0;
    for (const entry of entries) {
      if (Date.parse(entry.createdAt) <= cutoff) {
        await this.store.remove(AUDIT_COLLECTION, entry.id);
        removed += 1;
      }
    }
    return { removed, retentionDays: this.retentionDays };
  }
}
