import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { AppConfig } from './config';

export function createSupabaseClient(config: Pick<AppConfig, 'supabaseUrl' | 'supabaseKey'>): SupabaseClient {
  return createClient(config.supabaseUrl, config.supabaseKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
      detectSessionInUrl: false,
    },
  });
}

export function sanitizeJson(value: unknown): unknown {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') return undefined;
  if (Array.isArray(value)) return value.map((item) => sanitizeJson(item)).filter((item) => item !== undefined);
  if (value && typeof value === 'object') {
    if (value instanceof Date) return value.toISOString();
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      const clean = sanitizeJson(item);
      if (clean !== undefined) output[key] = clean;
    }
    return output;
  }
  return value;
}
