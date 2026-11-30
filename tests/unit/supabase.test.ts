import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/server/config';
import { SupabaseStore } from '../../src/server/store/supabase';

interface StoredRow {
  collection: string;
  id: string;
  data: Record<string, unknown>;
}

function fakeClient(rows: Map<string, StoredRow>): SupabaseClient {
  const from = () => {
    const filters: Record<string, string> = {};
    let mode: 'select' | 'single' | 'delete' = 'select';
    const key = (collection: string, id: string) => `${collection}:${id}`;
    const builder: Record<string, unknown> = {
      select() { mode = 'select'; return builder; },
      eq(column: string, value: string) { filters[column] = value; return builder; },
      maybeSingle() { mode = 'single'; return builder; },
      delete() { mode = 'delete'; return builder; },
      upsert(payload: StoredRow) {
        rows.set(key(payload.collection, payload.id), payload);
        return Promise.resolve({ error: null });
      },
      then(resolve: (value: unknown) => unknown, reject: (error: unknown) => unknown) {
        let result: unknown;
        if (mode === 'delete') {
          rows.delete(key(filters.collection ?? '', filters.id ?? ''));
          result = { error: null };
        } else {
          const matches = [...rows.values()].filter((row) =>
            (!filters.collection || row.collection === filters.collection) &&
            (!filters.id || row.id === filters.id));
          const mapped = matches.map((row) => ({ id: row.id, data: row.data }));
          result = { data: mode === 'single' ? mapped[0] ?? null : mapped, error: null };
        }
        return Promise.resolve(result).then(resolve, reject);
      },
    };
    return builder;
  };
  return { from } as unknown as SupabaseClient;
}

describe('Supabase Cloud Mode configuration', () => {
  it('selects Supabase from the URL and validates required values', () => {
    const config = loadConfig({
      APP_MODE: 'cloud',
      SUPABASE_URL: 'https://example.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY: 'service-role',
      SUPABASE_STORAGE_BUCKET: 'sky-vault',
      INVITE_CODES: '[{"code":"test-code","role":"editor"}]',
    });
    expect(config.cloudProvider).toBe('supabase');
    expect(config.bucket).toBe('sky-vault');
    expect(config.problems).toEqual([]);
  });

  it('reports missing Supabase credentials instead of falling back to memory', () => {
    const config = loadConfig({
      APP_MODE: 'cloud',
      CLOUD_PROVIDER: 'supabase',
      INVITE_CODES: '[{"code":"test-code","role":"editor"}]',
    });
    expect(config.cloudProvider).toBe('supabase');
    expect(config.problems).toContain('SUPABASE_URL is missing.');
    expect(config.problems).toContain('SUPABASE_SERVICE_ROLE_KEY is missing.');
    expect(config.problems).toContain('SUPABASE_STORAGE_BUCKET is missing.');
  });
});

describe('SupabaseStore', () => {
  it('saves, lists, gets, and removes records', async () => {
    const rows = new Map<string, StoredRow>();
    const store = new SupabaseStore({ supabaseUrl: 'https://example.supabase.co', supabaseKey: 'key' }, fakeClient(rows));
    const saved = await store.save('documents', { id: 'doc-1', title: 'Brief' });
    expect(saved.id).toBe('doc-1');
    expect(saved.createdAt).toBeTypeOf('string');
    expect(await store.get('documents', 'doc-1')).toMatchObject({ id: 'doc-1', title: 'Brief' });
    expect(await store.list('documents')).toHaveLength(1);
    await store.remove('documents', 'doc-1');
    expect(await store.get('documents', 'doc-1')).toBeNull();
  });
});
