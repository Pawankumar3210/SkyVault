import type { AppConfig } from './config';
import { GcsObjectStorage } from './storage/gcs';
import { SupabaseObjectStorage } from './storage/supabase';
import type { ObjectStorage } from './storage/memory';
import { FirestoreStore } from './store/firestore';
import { SupabaseStore } from './store/supabase';
import type { DataStore } from './store/memory';

export interface CloudBackend {
  store: DataStore;
  objects: ObjectStorage;
}

export function createCloudBackend(config: AppConfig): CloudBackend {
  if (config.cloudProvider === 'supabase') {
    return {
      store: new SupabaseStore(config),
      objects: new SupabaseObjectStorage(config),
    };
  }
  return {
    store: new FirestoreStore(config),
    objects: new GcsObjectStorage(config),
  };
}
