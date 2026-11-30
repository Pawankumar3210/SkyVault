import type { SupabaseClient } from '@supabase/supabase-js';
import type { AppConfig } from '../config';
import type { DataStore } from './memory';
import { createSupabaseClient, sanitizeJson } from '../supabase';

interface WorkspaceRecordRow {
  id: string;
  data: Record<string, unknown>;
}

function requireData<T>(data: T | null, error: { message: string } | null, action: string): T {
  if (error) throw new Error(`Supabase ${action} failed: ${error.message}`);
  if (data === null) throw new Error(`Supabase ${action} returned no data.`);
  return data;
}

export class SupabaseStore implements DataStore {
  private client: SupabaseClient;

  constructor(config: Pick<AppConfig, 'supabaseUrl' | 'supabaseKey'>, client?: SupabaseClient) {
    this.client = client ?? createSupabaseClient(config);
  }

  async list<T>(collection: string): Promise<T[]> {
    const { data, error } = await this.client
      .from('workspace_records')
      .select('id,data')
      .eq('collection', collection);
    const rows = requireData<WorkspaceRecordRow[]>(data as WorkspaceRecordRow[] | null, error, 'list');
    return rows.map((row) => ({ ...(row.data ?? {}), id: row.id })) as T[];
  }

  async get<T>(collection: string, id: string): Promise<T | null> {
    const { data, error } = await this.client
      .from('workspace_records')
      .select('id,data')
      .eq('collection', collection)
      .eq('id', id)
      .maybeSingle();
    if (error) throw new Error(`Supabase get failed: ${error.message}`);
    if (!data) return null;
    const row = data as WorkspaceRecordRow;
    return { ...(row.data ?? {}), id: row.id } as T;
  }

  async save<T extends { id: string }>(collection: string, entity: T): Promise<T> {
    const now = new Date().toISOString();
    const saved = {
      ...entity,
      createdAt: (entity as { createdAt?: string }).createdAt ?? now,
      updatedAt: (entity as { updatedAt?: string }).updatedAt ?? now,
    };
    const payload = {
      collection,
      id: entity.id,
      data: sanitizeJson(saved),
    };
    const { error } = await this.client
      .from('workspace_records')
      .upsert(payload, { onConflict: 'collection,id' });
    requireData(payload, error, 'save');
    return saved;
  }

  async remove(collection: string, id: string): Promise<void> {
    const { error } = await this.client
      .from('workspace_records')
      .delete()
      .eq('collection', collection)
      .eq('id', id);
    if (error) throw new Error(`Supabase remove failed: ${error.message}`);
  }
}
