// api/index.ts
import express from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";

// src/server/audit.ts
import { randomUUID } from "node:crypto";
var AUDIT_COLLECTION = "securityAuditLog";
var AuditLog = class {
  constructor(store, retentionDays) {
    this.store = store;
    this.retentionDays = retentionDays;
  }
  store;
  retentionDays;
  async record(input) {
    const entry = { ...input, id: `aud_${randomUUID().replace(/-/g, "").slice(0, 20)}`, createdAt: (/* @__PURE__ */ new Date()).toISOString() };
    return this.store.save(AUDIT_COLLECTION, entry);
  }
  async list() {
    const entries = await this.store.list(AUDIT_COLLECTION);
    return entries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  async cleanup() {
    const cutoff = Date.now() - this.retentionDays * 864e5;
    const entries = await this.store.list(AUDIT_COLLECTION);
    let removed = 0;
    for (const entry of entries) {
      if (Date.parse(entry.createdAt) <= cutoff) {
        await this.store.remove(AUDIT_COLLECTION, entry.id);
        removed += 1;
      }
    }
    return { removed, retentionDays: this.retentionDays };
  }
};

// src/server/storage/gcs.ts
import { Storage } from "@google-cloud/storage";

// src/server/storage/memory.ts
var PENDING_UPLOAD_PREFIX = "pending/uploads/";
var MemoryObjectStorage = class {
  kind = "memory";
  objects = /* @__PURE__ */ new Map();
  uploads = /* @__PURE__ */ new Map();
  downloads = /* @__PURE__ */ new Map();
  pendingObjects = /* @__PURE__ */ new Map();
  async createUploadUrl(path, contentType, expiresSeconds) {
    const token = crypto.randomUUID().replace(/-/g, "");
    const expiresAt = Date.now() + expiresSeconds * 1e3;
    this.uploads.set(token, { path, contentType, expiresAt });
    if (path.startsWith(PENDING_UPLOAD_PREFIX)) this.pendingObjects.set(path, { expiresAt });
    return `/api/__mock_upload/${token}`;
  }
  async createDownloadUrl(path, fileName, disposition, expiresSeconds) {
    const token = crypto.randomUUID().replace(/-/g, "");
    this.downloads.set(token, { path, fileName, disposition, expiresAt: Date.now() + expiresSeconds * 1e3 });
    return `/api/__mock_download/${token}`;
  }
  async consumeUpload(token, bytes, contentType) {
    const pending = this.uploads.get(token);
    if (!pending || pending.expiresAt < Date.now()) throw new Error("Upload URL expired.");
    this.objects.set(pending.path, { path: pending.path, bytes, contentType: contentType || pending.contentType });
    this.uploads.delete(token);
    this.pendingObjects.delete(pending.path);
  }
  async readDownload(token) {
    const pending = this.downloads.get(token);
    if (!pending || pending.expiresAt < Date.now()) return null;
    return this.objects.get(pending.path) ?? null;
  }
  async readHead(path, length) {
    const object = this.objects.get(path);
    if (!object) return null;
    return object.bytes.subarray(0, length);
  }
  async read(path) {
    const object = this.objects.get(path);
    return object ? object.bytes.slice() : null;
  }
  async stat(path) {
    const object = this.objects.get(path);
    if (!object) return null;
    return { size: object.bytes.byteLength, contentType: object.contentType };
  }
  async save(path, bytes, contentType) {
    this.objects.set(path, { path, bytes, contentType });
  }
  async delete(path, _generation) {
    this.objects.delete(path);
    this.pendingObjects.delete(path);
  }
  async list(prefix, _options = {}) {
    return [...this.objects.values()].filter((object) => object.path.startsWith(prefix)).map((object) => ({ path: object.path, size: object.bytes.byteLength, contentType: object.contentType }));
  }
  async deletePrefix(prefix, options = {}) {
    const references = await this.list(prefix, options);
    for (const reference of references) await this.delete(reference.path, reference.generation);
    return references.map((reference) => reference.path);
  }
  async bucketExists() {
    return true;
  }
  async describeBucket() {
    return {
      name: "memory",
      location: null,
      storageClass: null,
      versioningEnabled: false,
      noncurrentVersionTtlDays: null,
      retentionPolicy: null,
      publicAccessPrevention: "unspecified",
      uniformBucketLevelAccess: true,
      softDeleteRetentionSeconds: null
    };
  }
  async cleanupExpiredUploads({ now, cutoff, preservePaths }) {
    let expiredTokens = 0;
    for (const [token, pending] of this.uploads) {
      if (pending.expiresAt <= now.getTime()) {
        this.uploads.delete(token);
        expiredTokens += 1;
      }
    }
    for (const [token, pending] of this.downloads) {
      if (pending.expiresAt <= now.getTime()) {
        this.downloads.delete(token);
        expiredTokens += 1;
      }
    }
    const deletedPaths = [];
    for (const [path, pending] of this.pendingObjects) {
      if (pending.expiresAt <= cutoff.getTime() && !preservePaths.has(path)) {
        this.objects.delete(path);
        this.pendingObjects.delete(path);
        deletedPaths.push(path);
      }
    }
    return { deletedPaths, expiredTokens };
  }
};

// src/server/storage/gcs.ts
function asRecord(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}
function asString(value) {
  return typeof value === "string" && value.trim() ? value : null;
}
function asNumber(value) {
  if (value === null || value === void 0 || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}
var GcsObjectStorage = class {
  kind = "gcs";
  bucket;
  constructor(config) {
    const credentials = JSON.parse(config.credentialsJson);
    const storage = new Storage({ projectId: config.projectId, credentials });
    this.bucket = storage.bucket(config.bucket);
  }
  async createUploadUrl(path, contentType, expiresSeconds) {
    const [url] = await this.bucket.file(path).getSignedUrl({
      version: "v4",
      action: "write",
      expires: Date.now() + expiresSeconds * 1e3,
      contentType
    });
    return url;
  }
  async createDownloadUrl(path, fileName, disposition, expiresSeconds) {
    const safe = fileName.replace(/["\r\n]/g, "");
    const [url] = await this.bucket.file(path).getSignedUrl({
      version: "v4",
      action: "read",
      expires: Date.now() + expiresSeconds * 1e3,
      responseDisposition: `${disposition}; filename="${safe}"`
    });
    return url;
  }
  async readHead(path, length) {
    try {
      const [buffer] = await this.bucket.file(path).download({ start: 0, end: Math.max(0, length - 1) });
      return new Uint8Array(buffer);
    } catch {
      return null;
    }
  }
  async read(path) {
    try {
      const [buffer] = await this.bucket.file(path).download();
      return new Uint8Array(buffer);
    } catch {
      return null;
    }
  }
  async stat(path) {
    try {
      const [metadata] = await this.bucket.file(path).getMetadata();
      return { size: Number(metadata.size ?? 0), contentType: String(metadata.contentType ?? "") };
    } catch {
      return null;
    }
  }
  async save(path, bytes, contentType) {
    await this.bucket.file(path).save(Buffer.from(bytes), { contentType, resumable: false });
  }
  async delete(path, generation) {
    const file = generation ? this.bucket.file(path, { generation }) : this.bucket.file(path);
    await file.delete({ ignoreNotFound: true });
  }
  async list(prefix, options = {}) {
    const [files] = await this.bucket.getFiles({ prefix, versions: options.versions ?? false });
    return files.map((file) => {
      const metadata = asRecord(file.metadata);
      const generation = asString(metadata.generation) ?? file.generation?.toString() ?? void 0;
      return {
        path: file.name,
        size: asNumber(metadata.size) ?? 0,
        contentType: asString(metadata.contentType) ?? "",
        ...generation ? { generation } : {},
        ...asString(metadata.updated) ? { updatedAt: asString(metadata.updated) ?? void 0 } : {}
      };
    });
  }
  async deletePrefix(prefix, options = {}) {
    const references = await this.list(prefix, options);
    for (const reference of references) await this.delete(reference.path, reference.generation);
    return references.map((reference) => reference.path);
  }
  async bucketExists() {
    const [exists] = await this.bucket.exists();
    return exists;
  }
  async describeBucket() {
    const [metadata] = await this.bucket.getMetadata();
    const raw = asRecord(metadata);
    const iam = asRecord(raw.iamConfiguration);
    const retention = asRecord(raw.retentionPolicy);
    const retentionSeconds = asNumber(retention.retentionPeriod);
    const rules = Array.isArray(asRecord(raw.lifecycle).rule) ? asRecord(raw.lifecycle).rule.map(asRecord) : [];
    const noncurrentRule = rules.find((rule) => {
      const action = asRecord(rule.action);
      const condition = asRecord(rule.condition);
      return action.type === "Delete" && (asNumber(condition.daysSinceNoncurrent) !== null || asNumber(condition.numNewerVersions) !== null);
    });
    const noncurrentCondition = noncurrentRule ? asRecord(noncurrentRule.condition) : {};
    const softDelete = asRecord(raw.softDeletePolicy);
    return {
      name: asString(raw.name) ?? this.bucket.name,
      location: asString(raw.location),
      storageClass: asString(raw.storageClass),
      versioningEnabled: asRecord(raw.versioning).enabled === true,
      noncurrentVersionTtlDays: asNumber(noncurrentCondition.daysSinceNoncurrent),
      retentionPolicy: retentionSeconds === null ? null : {
        retentionDays: retentionSeconds / 86400,
        effectiveTime: asString(retention.effectiveTime),
        isLocked: Boolean(retention.isLocked ?? retention.lockTime)
      },
      publicAccessPrevention: asString(iam.publicAccessPrevention),
      uniformBucketLevelAccess: asRecord(iam.uniformBucketLevelAccess).enabled === true || asRecord(raw.bucketPolicyOnly).enabled === true,
      softDeleteRetentionSeconds: asNumber(softDelete.retentionDurationSeconds)
    };
  }
  async cleanupExpiredUploads({ cutoff, preservePaths }) {
    const [files] = await this.bucket.getFiles({ prefix: PENDING_UPLOAD_PREFIX });
    const deletedPaths = [];
    for (const file of files) {
      if (preservePaths.has(file.name)) continue;
      const timeCreated = file.metadata.timeCreated ? new Date(String(file.metadata.timeCreated)) : null;
      if (!timeCreated || Number.isNaN(timeCreated.getTime()) || timeCreated >= cutoff) continue;
      await file.delete({ ignoreNotFound: true });
      deletedPaths.push(file.name);
    }
    return { deletedPaths, expiredTokens: 0 };
  }
};

// src/server/supabase.ts
import { createClient } from "@supabase/supabase-js";
function createSupabaseClient(config) {
  return createClient(config.supabaseUrl, config.supabaseKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
      detectSessionInUrl: false
    }
  });
}
function sanitizeJson(value) {
  if (value === void 0 || typeof value === "function" || typeof value === "symbol") return void 0;
  if (Array.isArray(value)) return value.map((item) => sanitizeJson(item)).filter((item) => item !== void 0);
  if (value && typeof value === "object") {
    if (value instanceof Date) return value.toISOString();
    const output = {};
    for (const [key, item] of Object.entries(value)) {
      const clean = sanitizeJson(item);
      if (clean !== void 0) output[key] = clean;
    }
    return output;
  }
  return value;
}

// src/server/storage/supabase.ts
function requireData(data, error, action) {
  if (error) throw new Error(`Supabase storage ${action} failed: ${error.message}`);
  if (data === null) throw new Error(`Supabase storage ${action} returned no data.`);
  return data;
}
function asRecord2(value) {
  return value && typeof value === "object" ? value : {};
}
var SupabaseObjectStorage = class {
  kind = "supabase";
  client;
  bucket;
  constructor(config, client) {
    this.client = client ?? createSupabaseClient(config);
    this.bucket = config.bucket;
  }
  files() {
    return this.client.storage.from(this.bucket);
  }
  async createUploadUrl(path, _contentType, _expiresSeconds) {
    const { data, error } = await this.files().createSignedUploadUrl(path, { upsert: true });
    return requireData(data, error, "create signed upload URL").signedUrl;
  }
  async createDownloadUrl(path, fileName, disposition, expiresSeconds) {
    const { data, error } = await this.files().createSignedUrl(
      path,
      expiresSeconds,
      disposition === "attachment" ? { download: fileName } : void 0
    );
    return requireData(data, error, "create signed download URL").signedUrl;
  }
  async readHead(path, length) {
    const bytes = await this.read(path);
    return bytes ? bytes.slice(0, Math.max(0, length)) : null;
  }
  async read(path) {
    try {
      const { data, error } = await this.files().download(path);
      if (error || !data) return null;
      return new Uint8Array(await data.arrayBuffer());
    } catch {
      return null;
    }
  }
  async stat(path) {
    try {
      const { data, error } = await this.files().info(path);
      if (error || !data) return null;
      const metadata = asRecord2(data);
      return {
        size: Number(metadata.size ?? 0),
        contentType: String(metadata.contentType ?? metadata.content_type ?? "")
      };
    } catch {
      return null;
    }
  }
  async save(path, bytes, contentType) {
    const { error } = await this.files().upload(path, Buffer.from(bytes), {
      contentType,
      cacheControl: "3600",
      upsert: true
    });
    if (error) throw new Error(`Supabase storage upload failed: ${error.message}`);
  }
  async delete(path, generation) {
    const { error } = await this.files().remove([generation ? { path, versionId: generation } : path]);
    if (error) throw new Error(`Supabase storage delete failed: ${error.message}`);
  }
  async list(prefix, options = {}) {
    const output = [];
    let cursor;
    do {
      const { data, error } = await this.files().listV2({
        prefix,
        limit: 1e3,
        cursor,
        noncurrentVersions: options.versions ? "include" : "exclude",
        deleteMarkers: "exclude"
      });
      const page = requireData(data, error, "list objects");
      for (const object of page.objects) {
        const metadata = asRecord2(object.metadata);
        output.push({
          path: object.key ?? object.name,
          size: Number(metadata.size ?? 0),
          contentType: String(metadata.mimetype ?? metadata.mimeType ?? ""),
          ...object.version ? { generation: object.version } : {},
          ...object.updated_at ? { updatedAt: object.updated_at } : {}
        });
      }
      cursor = page.hasNext ? page.nextCursor : void 0;
    } while (cursor);
    return output;
  }
  async deletePrefix(prefix, options = {}) {
    const references = await this.list(prefix, options);
    for (const reference of references) await this.delete(reference.path, reference.generation);
    return references.map((reference) => reference.path);
  }
  async bucketExists() {
    try {
      const { data, error } = await this.client.storage.getBucket(this.bucket);
      if (error) return false;
      return Boolean(data);
    } catch {
      return false;
    }
  }
  async describeBucket() {
    const { data, error } = await this.client.storage.getBucket(this.bucket);
    const bucket = requireData(data, error, "describe bucket");
    return {
      name: bucket.name,
      location: null,
      storageClass: "SUPABASE_STANDARD",
      versioningEnabled: bucket.versioning_status === "ENABLED",
      noncurrentVersionTtlDays: null,
      retentionPolicy: null,
      publicAccessPrevention: bucket.public ? "disabled" : "enforced",
      uniformBucketLevelAccess: !bucket.public,
      softDeleteRetentionSeconds: null
    };
  }
  async cleanupExpiredUploads({ cutoff, preservePaths }) {
    const references = await this.list(PENDING_UPLOAD_PREFIX);
    const deletedPaths = [];
    for (const reference of references) {
      if (preservePaths.has(reference.path) || !reference.updatedAt) continue;
      const updatedAt = new Date(reference.updatedAt);
      if (Number.isNaN(updatedAt.getTime()) || updatedAt >= cutoff) continue;
      await this.delete(reference.path, reference.generation);
      deletedPaths.push(reference.path);
    }
    return { deletedPaths, expiredTokens: 0 };
  }
};

// src/server/store/firestore.ts
import { Firestore, FieldValue, Timestamp } from "@google-cloud/firestore";
var TIMESTAMP_FIELDS = /* @__PURE__ */ new Set(["createdAt", "updatedAt", "deletedAt", "archivedAt", "completedAt", "lastAccessedAt", "readAt", "expiresAt"]);
function stripUndefined(value) {
  if (Array.isArray(value)) return value.map(stripUndefined);
  if (value && typeof value === "object" && !(value instanceof Date)) {
    const output = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== void 0) output[key] = stripUndefined(entry);
    }
    return output;
  }
  return value;
}
function toTimestamp(value) {
  if (!value || typeof value !== "string") return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return Timestamp.fromDate(date);
}
function revive(id2, data) {
  const output = { ...data, id: id2 };
  for (const field of TIMESTAMP_FIELDS) {
    const value = output[field];
    if (value && typeof value === "object" && "toDate" in value && typeof value.toDate === "function") {
      output[field] = value.toDate().toISOString();
    }
  }
  return output;
}
var FirestoreStore = class {
  db;
  constructor(config) {
    const credentials = JSON.parse(config.credentialsJson);
    this.db = new Firestore({
      projectId: config.projectId,
      credentials,
      preferRest: true,
      databaseId: "(default)"
    });
  }
  async list(collection) {
    const snapshot = await this.db.collection(collection).limit(1e3).get();
    return snapshot.docs.map((doc) => revive(doc.id, doc.data()));
  }
  async get(collection, id2) {
    const doc = await this.db.collection(collection).doc(id2).get();
    if (!doc.exists) return null;
    return revive(doc.id, doc.data() ?? {});
  }
  async save(collection, entity) {
    const entityWithTimestamps = entity;
    const ref = this.db.collection(collection).doc(entity.id);
    const existing = await ref.get();
    const payload = stripUndefined({ ...entity });
    delete payload.id;
    payload.updatedAt = FieldValue.serverTimestamp();
    payload.createdAt = existing.exists ? toTimestamp(entityWithTimestamps.createdAt) ?? FieldValue.serverTimestamp() : FieldValue.serverTimestamp();
    for (const field of TIMESTAMP_FIELDS) {
      if (field === "createdAt" || field === "updatedAt") continue;
      if (payload[field] === null) continue;
      const converted = toTimestamp(payload[field]);
      if (converted) payload[field] = converted;
    }
    await ref.set(payload);
    const saved = await ref.get();
    return revive(saved.id, saved.data() ?? {});
  }
  async remove(collection, id2) {
    await this.db.collection(collection).doc(id2).delete();
  }
};

// src/server/store/supabase.ts
function requireData2(data, error, action) {
  if (error) throw new Error(`Supabase ${action} failed: ${error.message}`);
  if (data === null) throw new Error(`Supabase ${action} returned no data.`);
  return data;
}
var SupabaseStore = class {
  client;
  constructor(config, client) {
    this.client = client ?? createSupabaseClient(config);
  }
  async list(collection) {
    const { data, error } = await this.client.from("workspace_records").select("id,data").eq("collection", collection);
    const rows = requireData2(data, error, "list");
    return rows.map((row) => ({ ...row.data ?? {}, id: row.id }));
  }
  async get(collection, id2) {
    const { data, error } = await this.client.from("workspace_records").select("id,data").eq("collection", collection).eq("id", id2).maybeSingle();
    if (error) throw new Error(`Supabase get failed: ${error.message}`);
    if (!data) return null;
    const row = data;
    return { ...row.data ?? {}, id: row.id };
  }
  async save(collection, entity) {
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const saved = {
      ...entity,
      createdAt: entity.createdAt ?? now,
      updatedAt: entity.updatedAt ?? now
    };
    const payload = {
      collection,
      id: entity.id,
      data: sanitizeJson(saved)
    };
    const { error } = await this.client.from("workspace_records").upsert(payload, { onConflict: "collection,id" });
    requireData2(payload, error, "save");
    return saved;
  }
  async remove(collection, id2) {
    const { error } = await this.client.from("workspace_records").delete().eq("collection", collection).eq("id", id2);
    if (error) throw new Error(`Supabase remove failed: ${error.message}`);
  }
};

// src/server/backend.ts
function createCloudBackend(config) {
  if (config.cloudProvider === "supabase") {
    return {
      store: new SupabaseStore(config),
      objects: new SupabaseObjectStorage(config)
    };
  }
  return {
    store: new FirestoreStore(config),
    objects: new GcsObjectStorage(config)
  };
}

// src/server/auth.ts
import { createHash, timingSafeEqual } from "node:crypto";

// src/shared/roles.ts
var ROLES = ["viewer", "editor", "admin"];
var ROLE_RANK = { viewer: 0, editor: 1, admin: 2 };
function isRole(value) {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(ROLE_RANK, value);
}
function hasRole(current, required) {
  return current !== void 0 && ROLE_RANK[current] >= ROLE_RANK[required];
}

// src/server/http.ts
var ApiError = class extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
  status;
  code;
  details;
};
function ok(data, message = "Operation completed successfully") {
  return { success: true, data, message };
}

// src/server/auth.ts
var INVITE_HEADER = "X-Sky-Vault-Invite";
var VERIFIED_PRINCIPAL = /* @__PURE__ */ Symbol("skyVaultPrincipal");
function hashCode(value) {
  return createHash("sha256").update(value).digest("hex");
}
function createInvite(input) {
  return {
    codeHash: hashCode(input.code),
    role: input.role,
    ...input.memberId ? { memberId: input.memberId } : {},
    label: input.label?.trim() || `${input.role} invite`
  };
}
function parseInviteCodes(value, problems) {
  if (!value?.trim()) return [];
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    problems.push("INVITE_CODES is not valid JSON.");
    return [];
  }
  if (!Array.isArray(parsed)) {
    problems.push("INVITE_CODES must be a JSON array.");
    return [];
  }
  const invites = [];
  const seen = /* @__PURE__ */ new Set();
  parsed.forEach((entry, index) => {
    const position = index + 1;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      problems.push(`INVITE_CODES entry ${position} is not an object.`);
      return;
    }
    const item = entry;
    if (typeof item.code !== "string" || !item.code.trim() || !isRole(item.role)) {
      problems.push(`INVITE_CODES entry ${position} is missing a code or a valid role.`);
      return;
    }
    if (item.memberId !== void 0 && (typeof item.memberId !== "string" || !/^[a-zA-Z0-9_-]{1,80}$/.test(item.memberId))) {
      problems.push(`INVITE_CODES entry ${position} has an invalid memberId.`);
      return;
    }
    if (item.label !== void 0 && (typeof item.label !== "string" || item.label.length > 120)) {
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
function principalFromInvite(invite) {
  return {
    role: invite.role,
    ...invite.memberId ? { memberId: invite.memberId } : {},
    label: invite.label,
    principalKey: invite.codeHash
  };
}
function verifyInvite(invites, code) {
  if (typeof code !== "string" || !code) return null;
  const candidate = Buffer.from(hashCode(code), "hex");
  let matched;
  for (const invite of invites) {
    const expected = Buffer.from(invite.codeHash, "hex");
    if (expected.length === candidate.length && timingSafeEqual(expected, candidate)) matched = invite;
  }
  return matched ? principalFromInvite(matched) : null;
}
function effectiveAuthRequired(settings) {
  return settings.mode === "cloud" && settings.authRequired;
}
function authMiddleware(settings) {
  return (req, _res, next) => {
    const request = req;
    if (!effectiveAuthRequired(settings)) {
      request.principal = {
        role: "admin",
        label: settings.mode === "demo" ? "Demo Mode" : "Unauthenticated access",
        principalKey: hashCode(settings.mode === "demo" ? "demo" : "anonymous")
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
    else request.inviteError = "INVALID_INVITE_CODE";
    next();
  };
}
function requireRole(settings, required) {
  return (req, _res, next) => {
    if (!effectiveAuthRequired(settings)) {
      next();
      return;
    }
    const request = req;
    _res.locals.auditOutcome = "allowed";
    if (request.inviteError) {
      _res.locals.auditOutcome = "invalid_invite";
      next(new ApiError(401, "INVALID_INVITE_CODE", "The invite code is not valid."));
      return;
    }
    if (!request.principal) {
      _res.locals.auditOutcome = "auth_required";
      next(new ApiError(401, "AUTH_REQUIRED", "An invite code is required for this workspace."));
      return;
    }
    if (!hasRole(request.principal.role, required)) {
      _res.locals.auditOutcome = "insufficient_role";
      next(new ApiError(403, "INSUFFICIENT_ROLE", `This action requires the ${required} role.`));
      return;
    }
    next();
  };
}
function withPrincipal(input, principal) {
  if (!principal) return input;
  const next = { ...input };
  Object.defineProperty(next, VERIFIED_PRINCIPAL, { value: principal });
  return next;
}
function principalFromInput(input) {
  if (!input || typeof input !== "object") return void 0;
  return input[VERIFIED_PRINCIPAL];
}

// src/server/config.ts
function numberFrom(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}
function booleanFrom(value, fallback) {
  const parsed = value?.trim().toLowerCase();
  if (parsed === "true") return true;
  if (parsed === "false") return false;
  return fallback;
}
function loadConfig(env = process.env) {
  const mode = env.APP_MODE === "cloud" ? "cloud" : "demo";
  const problems = [];
  const requestedProvider = env.CLOUD_PROVIDER?.trim().toLowerCase();
  const cloudProvider = requestedProvider === "gcp" || requestedProvider === "supabase" ? requestedProvider : env.SUPABASE_URL?.trim() ? "supabase" : "gcp";
  const credentialsJson = env.GOOGLE_APPLICATION_CREDENTIALS_JSON?.trim() ?? "";
  const supabaseUrl = env.SUPABASE_URL?.trim() ?? "";
  const supabaseKey = env.SUPABASE_SERVICE_ROLE_KEY?.trim() ?? "";
  const authFlag = env.AUTH_REQUIRED?.trim().toLowerCase();
  const authRequired = mode === "cloud" && authFlag !== "false";
  const invites = mode === "cloud" ? parseInviteCodes(env.INVITE_CODES, problems) : [];
  if (mode === "cloud") {
    if (authFlag && authFlag !== "true" && authFlag !== "false") problems.push("AUTH_REQUIRED must be true or false.");
    if (authRequired && invites.length === 0) problems.push("AUTH_REQUIRED is enabled but INVITE_CODES has no valid invite codes.");
    if (cloudProvider === "supabase") {
      if (!supabaseUrl) problems.push("SUPABASE_URL is missing.");
      else {
        try {
          const parsed = new URL(supabaseUrl);
          if (!["http:", "https:"].includes(parsed.protocol)) problems.push("SUPABASE_URL must use http or https.");
        } catch {
          problems.push("SUPABASE_URL is not a valid URL.");
        }
      }
      if (!supabaseKey) problems.push("SUPABASE_SERVICE_ROLE_KEY is missing.");
      if (!env.SUPABASE_STORAGE_BUCKET?.trim()) problems.push("SUPABASE_STORAGE_BUCKET is missing.");
    } else {
      if (!env.GCP_PROJECT_ID?.trim()) problems.push("GCP_PROJECT_ID is missing.");
      if (!env.GCS_BUCKET_NAME?.trim()) problems.push("GCS_BUCKET_NAME is missing.");
      if (!credentialsJson) problems.push("GOOGLE_APPLICATION_CREDENTIALS_JSON is missing.");
      else {
        try {
          const parsed = JSON.parse(credentialsJson);
          if (!parsed.client_email || !parsed.private_key) {
            problems.push("Service account JSON must include client_email and private_key.");
          }
        } catch {
          problems.push("GOOGLE_APPLICATION_CREDENTIALS_JSON is not valid JSON.");
        }
      }
    }
  }
  return {
    mode,
    nodeEnv: env.NODE_ENV ?? "development",
    port: numberFrom(env.PORT, 8787),
    cloudProvider,
    projectId: env.GCP_PROJECT_ID?.trim() ?? "",
    bucket: (cloudProvider === "supabase" ? env.SUPABASE_STORAGE_BUCKET : env.GCS_BUCKET_NAME)?.trim() ?? "",
    region: env.GCP_REGION?.trim() || "us-central1",
    credentialsJson,
    supabaseUrl,
    supabaseKey,
    maxFileSizeMb: numberFrom(env.MAX_FILE_SIZE_MB, 10),
    storageSoftLimitMb: numberFrom(env.WORKSPACE_STORAGE_SOFT_LIMIT_MB, 500),
    uploadWarningPercentage: numberFrom(env.UPLOAD_WARNING_PERCENTAGE, 70),
    uploadExpirySeconds: numberFrom(env.UPLOAD_URL_EXPIRY_SECONDS, 300),
    downloadExpirySeconds: numberFrom(env.DOWNLOAD_URL_EXPIRY_SECONDS, 900),
    maxRetainedVersions: numberFrom(env.MAX_RETAINED_VERSIONS, 5),
    pendingUploadTtlSeconds: numberFrom(env.PENDING_UPLOAD_TTL_SECONDS, 3600),
    backupRetentionDays: numberFrom(env.BACKUP_RETENTION_DAYS, 7),
    backupIncludeBytes: booleanFrom(env.BACKUP_INCLUDE_BYTES, true),
    backupVersioningRequired: booleanFrom(env.BACKUP_VERSIONING_REQUIRED, false),
    auditRetentionDays: numberFrom(env.AUDIT_RETENTION_DAYS, 30),
    perPrincipalRateLimit: numberFrom(env.PER_PRINCIPAL_RATE_LIMIT, 60),
    authRequired,
    invites,
    corsOrigins: (env.CORS_ALLOWED_ORIGIN ?? "").split(",").map((origin) => origin.trim()).filter(Boolean),
    problems
  };
}

// src/server/observability.ts
import { randomUUID as randomUUID2 } from "node:crypto";
function sortedCounts(values) {
  return Object.fromEntries(Object.entries(values).sort(([a], [b]) => a.localeCompare(b)));
}
var RequestMetrics = class {
  total = 0;
  statusClasses = {};
  methods = {};
  routes = {};
  outcomes = {};
  record(input) {
    this.total += 1;
    const statusClass = `${Math.floor(input.status / 100)}xx`;
    this.statusClasses[statusClass] = (this.statusClasses[statusClass] ?? 0) + 1;
    this.methods[input.method] = (this.methods[input.method] ?? 0) + 1;
    this.routes[input.route] = (this.routes[input.route] ?? 0) + 1;
    this.outcomes[input.outcome] = (this.outcomes[input.outcome] ?? 0) + 1;
  }
  snapshot() {
    return {
      scope: "per-instance",
      generatedAt: (/* @__PURE__ */ new Date()).toISOString(),
      requests: this.total,
      statusClasses: sortedCounts(this.statusClasses),
      methods: sortedCounts(this.methods),
      routes: sortedCounts(this.routes),
      outcomes: sortedCounts(this.outcomes),
      errors: (this.statusClasses["5xx"] ?? 0) + (this.outcomes["error"] ?? 0)
    };
  }
};
function requestId(req) {
  return req.requestId ?? "unknown";
}
function routeTemplate(req) {
  const matched = req.route?.path;
  if (typeof matched === "string") return `${req.baseUrl}${matched}`;
  if (matched instanceof RegExp) return `${req.baseUrl}${matched.source}`;
  const segments = req.path.split("/").map((segment) => {
    if (/^[a-f0-9]{8}-[a-f0-9-]{27}$/i.test(segment)) return ":id";
    if (/^(act|sub|work|task|mem|doc|ver|bak|note|item|chk)_[a-z0-9]{8,}$/i.test(segment)) return ":id";
    if (segment.length > 24 && /^[a-z0-9_-]+$/i.test(segment)) return ":token";
    return segment;
  });
  return segments.join("/");
}
function logStructuredError(input) {
  console.error(JSON.stringify({ event: "error", ...input }));
}
function observe(options) {
  return (req, res, next) => {
    const started = performance.now();
    const authenticated = req;
    authenticated.requestId = randomUUID2();
    const id2 = authenticated.requestId;
    res.setHeader("X-Request-Id", id2);
    res.on("finish", () => {
      const durationMs = Math.round(performance.now() - started);
      const route = routeTemplate(req);
      const principal = authenticated.principal;
      const role = principal?.role ?? "anonymous";
      const outcome = res.locals.auditOutcome ?? (res.statusCode >= 500 ? "error" : "allowed");
      const log = {
        event: "request",
        requestId: id2,
        method: req.method,
        route,
        status: res.statusCode,
        durationMs,
        role,
        principalKey: principal?.principalKey ?? null
      };
      options.metrics.record({ method: req.method, route, status: res.statusCode, outcome });
      console.info(JSON.stringify(log));
      if (route === "/api/health") return;
      void options.audit.record({ ...log, outcome }).catch(() => {
        logStructuredError({ requestId: id2, method: req.method, route, status: res.statusCode, code: "AUDIT_WRITE_FAILED" });
      });
    });
    next();
  };
}

// src/server/service.ts
import { ZodError } from "zod";

// src/shared/constants.ts
var TIMEZONE = "Asia/Kolkata";
var DEFAULT_STATUS_OPTIONS = [
  { id: "not_started", label: "Not started" },
  { id: "in_progress", label: "In progress" },
  { id: "under_review", label: "Under review" },
  { id: "submitted", label: "Submitted" },
  { id: "completed", label: "Completed" }
];
var DEFAULT_CATEGORIES = [
  "Web Development",
  "Cloud Computing",
  "Machine Learning",
  "Big Data",
  "Software Engineering",
  "Research",
  "Other"
];
var DEFAULT_ROLES = [
  "Team Leader",
  "Backend Developer",
  "Frontend Developer",
  "Cloud Engineer",
  "Research Lead",
  "Documentation Lead",
  "Tester",
  "Presenter",
  "Contributor"
];
var TERMINAL_STATUSES = /* @__PURE__ */ new Set(["submitted", "completed"]);
var ALLOWED_EXTENSIONS = [
  "pdf",
  "docx",
  "doc",
  "pptx",
  "ppt",
  "xlsx",
  "xls",
  "csv",
  "txt",
  "png",
  "jpg",
  "jpeg",
  "zip"
];
var MIME_BY_EXTENSION = {
  pdf: ["application/pdf"],
  docx: ["application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  doc: ["application/msword"],
  pptx: ["application/vnd.openxmlformats-officedocument.presentationml.presentation"],
  ppt: ["application/vnd.ms-powerpoint"],
  xlsx: ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  xls: ["application/vnd.ms-excel"],
  csv: ["text/csv", "application/vnd.ms-excel", "text/plain"],
  txt: ["text/plain"],
  png: ["image/png"],
  jpg: ["image/jpeg"],
  jpeg: ["image/jpeg"],
  zip: ["application/zip", "application/x-zip-compressed"]
};

// src/shared/dates.ts
function zonedDateKey(date, timeZone = TIMEZONE) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(date);
  const year = parts.find((part) => part.type === "year")?.value ?? "1970";
  const month = parts.find((part) => part.type === "month")?.value ?? "01";
  const day = parts.find((part) => part.type === "day")?.value ?? "01";
  return `${year}-${month}-${day}`;
}
function addDaysToKey(dateKey2, days) {
  const [year, month, day] = dateKey2.split("-").map(Number);
  const utc = new Date(Date.UTC(year, month - 1, day));
  utc.setUTCDate(utc.getUTCDate() + days);
  return utc.toISOString().slice(0, 10);
}
function daysBetweenKeys(fromKey, toKey) {
  const from = Date.parse(`${fromKey}T00:00:00Z`);
  const to = Date.parse(`${toKey}T00:00:00Z`);
  return Math.round((to - from) / 864e5);
}
function classifyDeadline(dueDate, status, todayKey, terminalStatuses) {
  if (terminalStatuses.has(status)) return "completed";
  if (!dueDate) return "none";
  const days = daysBetweenKeys(todayKey, dueDate);
  if (days < 0) return "overdue";
  if (days === 0) return "today";
  if (days <= 3) return "three";
  if (days <= 7) return "seven";
  return "later";
}
function weekStartKey(dateKey2) {
  const [year, month, day] = dateKey2.split("-").map(Number);
  const utc = new Date(Date.UTC(year, month - 1, day));
  const weekday = utc.getUTCDay();
  const delta = weekday === 0 ? -6 : 1 - weekday;
  utc.setUTCDate(utc.getUTCDate() + delta);
  return utc.toISOString().slice(0, 10);
}

// src/shared/analytics.ts
function progressFromTasks(tasks) {
  const active = tasks.filter((task) => !task.isDeleted);
  if (active.length === 0) return null;
  const done = active.filter((task) => task.status === "done").length;
  return Math.round(done / active.length * 100);
}
function isOpenWork(item) {
  return !item.isDeleted && !item.isArchived && !TERMINAL_STATUSES.has(item.status);
}
function buildInsights(input) {
  const openItems = input.workItems.filter(isOpenWork);
  const soon = openItems.filter((item) => {
    const bucket = classifyDeadline(item.dueDate, item.status, input.todayKey, TERMINAL_STATUSES);
    return bucket === "today" || bucket === "three";
  });
  const insights = [];
  if (soon.length >= 3) {
    const incomplete = soon.filter((item) => item.progress < 100).length;
    insights.push({
      id: "cluster",
      level: "attention",
      title: `${soon.length} submissions sit within the next three days`,
      detail: `${incomplete} of them still have incomplete progress or unfinished checklist work.`
    });
  }
  const stalled = openItems.filter((item) => {
    const bucket = classifyDeadline(item.dueDate, item.status, input.todayKey, TERMINAL_STATUSES);
    const urgentWindow = bucket === "today" || bucket === "three" || bucket === "seven" || bucket === "overdue";
    return urgentWindow && (item.priority === "high" || item.priority === "critical") && item.progress < 40;
  });
  if (stalled.length > 0) {
    insights.push({
      id: "stalled",
      level: "watch",
      title: `${stalled.length} high-priority item${stalled.length === 1 ? "" : "s"} have little recorded progress`,
      detail: stalled.slice(0, 3).map((item) => item.title).join(", ")
    });
  }
  const openTasks = input.tasks.filter((task) => !task.isDeleted && task.status !== "done");
  const lateTasks = openTasks.filter((task) => {
    if (!task.dueDate) return false;
    return classifyDeadline(task.dueDate, "in_progress", input.todayKey, TERMINAL_STATUSES) !== "later" && classifyDeadline(task.dueDate, "in_progress", input.todayKey, TERMINAL_STATUSES) !== "none" && (task.dueDate <= input.todayKey || classifyDeadline(task.dueDate, "in_progress", input.todayKey, TERMINAL_STATUSES) === "three" || task.dueDate === input.todayKey);
  });
  const dueSoonTasks = openTasks.filter((task) => task.dueDate && task.dueDate <= addSafe(input.todayKey, 3));
  if (dueSoonTasks.length > 0) {
    insights.push({
      id: "tasks",
      level: dueSoonTasks.some((task) => task.dueDate && task.dueDate < input.todayKey) ? "attention" : "watch",
      title: `${dueSoonTasks.length} open task${dueSoonTasks.length === 1 ? "" : "s"} are due soon or overdue`,
      detail: "These are assigned tasks, not a verified measure of who did the work."
    });
  }
  const byMember = /* @__PURE__ */ new Map();
  for (const task of openTasks) {
    if (!task.assignedMemberId) continue;
    byMember.set(task.assignedMemberId, (byMember.get(task.assignedMemberId) ?? 0) + 1);
  }
  const loads = [...byMember.values()];
  if (loads.length >= 2) {
    const average = loads.reduce((sum, value) => sum + value, 0) / loads.length;
    const heavy = [...byMember.entries()].filter(([, count]) => count >= 4 && count >= average + 2);
    if (heavy.length > 0) {
      insights.push({
        id: "load",
        level: "info",
        title: `${heavy.length} teammate${heavy.length === 1 ? "" : "s"} have a higher assigned task count`,
        detail: "This compares open assignments only. It does not verify individual contribution."
      });
    }
  }
  if (insights.length === 0) {
    insights.push({
      id: "clear",
      level: "info",
      title: "No clustered deadline risk is visible",
      detail: "Upcoming work is spread out, or there are no open dated items in the current filter."
    });
  }
  void lateTasks;
  return insights;
}
function addSafe(dateKey2, days) {
  const [year, month, day] = dateKey2.split("-").map(Number);
  const utc = new Date(Date.UTC(year, month - 1, day + days));
  return utc.toISOString().slice(0, 10);
}
function storageSummary(documents, versions, settings) {
  const visible = documents.filter((document) => document.status === "ready");
  const byCategory = /* @__PURE__ */ new Map();
  let currentBytes = 0;
  for (const document of visible) {
    currentBytes += document.sizeBytes;
    const entry = byCategory.get(document.category) ?? { count: 0, bytes: 0 };
    entry.count += 1;
    entry.bytes += document.sizeBytes;
    byCategory.set(document.category, entry);
  }
  const versionBytes = versions.reduce((sum, version) => sum + version.sizeBytes, 0);
  const softLimitBytes = settings.storageSoftLimitMb * 1024 * 1024;
  return {
    fileCount: visible.length,
    totalBytes: currentBytes + versionBytes,
    softLimitBytes,
    warningBytes: Math.round(softLimitBytes * (settings.uploadWarningPercentage / 100)),
    byCategory: [...byCategory.entries()].map(([category, value]) => ({ category, ...value }))
  };
}
function buildAnalytics(snapshot, now, filters) {
  const todayKey = zonedDateKey(now, snapshot.settings.timezone);
  const subjectFilter = filters?.subjectId;
  const inRange = (item) => {
    if (!filters?.from && !filters?.to) return true;
    const createdKey = zonedDateKey(new Date(item.createdAt));
    const keys = [createdKey, item.dueDate].filter(Boolean);
    return keys.some((key) => (!filters.from || key >= filters.from) && (!filters.to || key <= filters.to));
  };
  const workItems = snapshot.workItems.filter((item) => !item.isDeleted && (!subjectFilter || item.subjectId === subjectFilter) && inRange(item));
  const workIds = new Set(workItems.map((item) => item.id));
  const tasks = snapshot.tasks.filter((task) => !task.isDeleted && (!subjectFilter || workIds.has(task.workItemId)));
  const subjects = snapshot.subjects.filter((subject) => !subject.isDeleted);
  const live = workItems.filter((item) => !item.isArchived);
  const countBucket = (bucket) => live.filter((item) => classifyDeadline(item.dueDate, item.status, todayKey, TERMINAL_STATUSES) === bucket).length;
  const workloadBySubject = subjects.filter((subject) => !subjectFilter || subject.id === subjectFilter).map((subject) => {
    const own = live.filter((item) => item.subjectId === subject.id);
    const done = own.filter((item) => TERMINAL_STATUSES.has(item.status)).length;
    return {
      subjectId: subject.id,
      name: subject.name,
      code: subject.code,
      color: subject.color,
      projects: own.filter((item) => item.type === "project").length,
      assignments: own.filter((item) => item.type === "assignment").length,
      labs: own.filter((item) => item.type === "lab").length,
      total: own.length,
      progress: own.length === 0 ? 0 : Math.round(done / own.length * 100)
    };
  }).filter((row) => !subjectFilter || row.subjectId === subjectFilter);
  const statusIds = snapshot.settings.statuses.map((status) => status.id);
  const statusDistribution = statusIds.map((status) => ({
    status,
    label: snapshot.settings.statuses.find((option) => option.id === status)?.label ?? status,
    count: live.filter((item) => item.status === status).length
  }));
  const priorities = ["low", "medium", "high", "critical"];
  const priorityDistribution = priorities.map((priority) => ({
    priority,
    count: live.filter((item) => item.priority === priority).length
  }));
  const completionTrend = lastWeeks(todayKey, 8).map((week) => ({
    week,
    completed: live.filter((item) => item.completedAt && weekStartKey(zonedDateKey(new Date(item.completedAt))) === week).length,
    created: live.filter((item) => weekStartKey(zonedDateKey(new Date(item.createdAt))) === week).length
  }));
  const deadlinesByWeek = lastWeeks(todayKey, 8).map((week) => ({
    week,
    count: live.filter((item) => item.dueDate && weekStartKey(item.dueDate) === week && !TERMINAL_STATUSES.has(item.status)).length
  }));
  const members = snapshot.members.filter((member) => !member.isDeleted);
  const tasksByMember = members.map((member) => {
    const assigned = tasks.filter((task) => task.assignedMemberId === member.id);
    const overdue = assigned.filter((task) => task.status !== "done" && task.dueDate && task.dueDate < todayKey).length;
    const completed = assigned.filter((task) => task.status === "done").length;
    return {
      memberId: member.id,
      name: member.name,
      assigned: assigned.length,
      completed,
      pending: assigned.length - completed,
      overdue
    };
  });
  const projects = live.filter((item) => item.type === "project");
  const assignments = live.filter((item) => item.type === "assignment");
  const labs = live.filter((item) => item.type === "lab");
  const completedWork = live.filter((item) => item.status === "completed").length;
  const terminal = live.filter((item) => TERMINAL_STATUSES.has(item.status)).length;
  return {
    activeProjects: projects.filter((item) => !TERMINAL_STATUSES.has(item.status)).length,
    pendingAssignments: assignments.filter((item) => !TERMINAL_STATUSES.has(item.status)).length,
    activeLabs: labs.filter((item) => !TERMINAL_STATUSES.has(item.status)).length,
    upcomingDeadlines: live.filter((item) => {
      const bucket = classifyDeadline(item.dueDate, item.status, todayKey, TERMINAL_STATUSES);
      return bucket === "today" || bucket === "three" || bucket === "seven";
    }).length,
    completedWork,
    overdueItems: countBucket("overdue"),
    totalProjects: projects.length,
    completedProjects: projects.filter((item) => item.status === "completed").length,
    inProgressProjects: projects.filter((item) => item.status === "in_progress" || item.status === "under_review").length,
    completedAssignments: assignments.filter((item) => TERMINAL_STATUSES.has(item.status)).length,
    submissionCompletionRate: live.length === 0 ? 0 : Math.round(terminal / live.length * 100),
    radar: {
      today: countBucket("today"),
      three: countBucket("three"),
      seven: countBucket("seven"),
      overdue: countBucket("overdue"),
      completed: live.filter((item) => TERMINAL_STATUSES.has(item.status)).length
    },
    workloadBySubject,
    statusDistribution,
    priorityDistribution,
    completionTrend,
    tasksByMember,
    deadlinesByWeek,
    insights: buildInsights({ workItems: live, tasks, todayKey }),
    storage: storageSummary(
      snapshot.documents.filter((document) => !subjectFilter || document.subjectId === subjectFilter),
      snapshot.versions,
      snapshot.settings
    )
  };
}
function lastWeeks(todayKey, count) {
  const start = weekStartKey(todayKey);
  const weeks = [];
  for (let index = count - 1; index >= 0; index -= 1) {
    weeks.push(addSafe(start, -7 * index));
  }
  return weeks;
}

// src/shared/records.ts
function createId(prefix) {
  const value = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return `${prefix}_${value.replace(/-/g, "").slice(0, 20)}`;
}
function actorFrom(input, memberName) {
  if (memberName) {
    return { actorMemberId: input?.memberId ?? null, actorDisplayName: memberName };
  }
  const displayName = input?.displayName?.trim();
  return {
    actorMemberId: input?.memberId ?? null,
    actorDisplayName: displayName || "Unassigned actor"
  };
}
function makeActivity(input) {
  const actor = actorFrom(input.actor, input.actorName);
  const identityVerified = input.identityVerified ?? input.actor?.identityVerified ?? false;
  const actorRole = input.actorRole ?? input.actor?.actorRole;
  return {
    id: createId("act"),
    eventType: input.eventType,
    description: input.description,
    actorMemberId: actor.actorMemberId,
    actorDisplayName: actor.actorDisplayName,
    identityVerified,
    ...identityVerified && actorRole ? { actorRole } : {},
    relatedEntityType: input.relatedEntityType,
    relatedEntityId: input.relatedEntityId,
    relatedSubjectId: input.relatedSubjectId ?? null,
    metadata: input.metadata ?? {},
    createdAt: input.now ?? (/* @__PURE__ */ new Date()).toISOString()
  };
}
function searchWorkspace(snapshot, query) {
  const q = query.trim().toLowerCase();
  if (q.length < 1) return [];
  const hits = [];
  const has = (...parts) => parts.some((part) => part?.toLowerCase().includes(q));
  for (const subject of snapshot.subjects.filter((item) => !item.isDeleted)) {
    if (has(subject.name, subject.code, subject.description)) {
      hits.push({ id: subject.id, type: "subject", title: subject.name, subtitle: subject.code, href: `/subjects/${subject.id}` });
    }
  }
  for (const item of snapshot.workItems.filter((entry) => !entry.isDeleted)) {
    if (has(item.title, item.description, item.category, item.tags.join(" "))) {
      const type = item.type === "project" ? "project" : item.type;
      hits.push({
        id: item.id,
        type,
        title: item.title,
        subtitle: item.type,
        href: item.type === "project" ? `/projects/${item.id}` : `/work/${item.id}`
      });
    }
  }
  for (const member of snapshot.members.filter((entry) => !entry.isDeleted)) {
    if (has(member.name, member.email, member.academicRole, member.skills.join(" "))) {
      hits.push({ id: member.id, type: "member", title: member.name, subtitle: member.academicRole || "Teammate", href: `/team/${member.id}` });
    }
  }
  for (const task of snapshot.tasks.filter((entry) => !entry.isDeleted)) {
    if (has(task.title, task.description)) {
      hits.push({ id: task.id, type: "task", title: task.title, subtitle: "Task", href: `/projects/${task.workItemId}?tab=tasks` });
    }
  }
  for (const document of snapshot.documents.filter((entry) => !entry.isDeleted && entry.status === "ready")) {
    if (has(document.displayName, document.originalName, document.tags.join(" "), document.description)) {
      hits.push({ id: document.id, type: "document", title: document.displayName, subtitle: document.category, href: `/vault?doc=${document.id}` });
    }
  }
  for (const template of snapshot.templates.filter((entry) => !entry.isDeleted)) {
    if (has(template.name, template.description, template.source)) {
      hits.push({ id: template.id, type: "template", title: template.name, subtitle: "Template", href: `/templates?template=${template.id}` });
    }
  }
  return hits.slice(0, 20);
}
function buildExport(snapshot, now = (/* @__PURE__ */ new Date()).toISOString()) {
  return {
    format: "sky-vault-workspace",
    version: 1,
    exportedAt: now,
    note: "Structured metadata only. File bytes, signed URLs, and credentials are not included.",
    subjects: snapshot.subjects,
    workItems: snapshot.workItems,
    tasks: snapshot.tasks,
    members: snapshot.members,
    documents: snapshot.documents.map((document) => ({ ...document })),
    versions: snapshot.versions,
    templates: snapshot.templates,
    checklists: snapshot.checklists,
    activities: snapshot.activities,
    settings: snapshot.settings
  };
}
function pageItems(items, page = 1, pageSize = 12) {
  const safePage = Math.max(1, page);
  const start = (safePage - 1) * pageSize;
  return { items: items.slice(start, start + pageSize), total: items.length, page: safePage, pageSize };
}

// src/shared/factory.ts
function newSubject(input, now) {
  return {
    id: createId("sub"),
    name: input.name,
    code: input.code.toUpperCase(),
    description: input.description ?? "",
    color: input.color,
    isDemo: false,
    isArchived: false,
    archivedAt: null,
    isDeleted: false,
    deletedAt: null,
    createdAt: now,
    updatedAt: now
  };
}
function newWorkItem(input, now) {
  const status = input.status ?? "not_started";
  return {
    id: createId("work"),
    title: input.title,
    type: input.type,
    projectType: input.type === "project" ? input.projectType ?? "group" : null,
    category: input.category ?? "",
    subjectId: input.subjectId,
    description: input.description ?? "",
    instructions: input.instructions ?? "",
    status,
    priority: input.priority ?? "medium",
    startDate: input.startDate ?? null,
    dueDate: input.dueDate ?? null,
    teamMemberIds: input.teamMemberIds ?? [],
    projectLeadId: input.projectLeadId ?? null,
    tags: input.tags ?? [],
    progress: input.progress ?? 0,
    deliverables: input.deliverables ?? [],
    submissionFormat: input.submissionFormat ?? "",
    notes: input.notes ?? "",
    labNumber: input.labNumber ?? "",
    experimentNumber: input.experimentNumber ?? "",
    objective: input.objective ?? "",
    requiredTools: input.requiredTools ?? "",
    milestones: (input.milestones ?? []).map((milestone) => ({
      id: milestone.id ?? createId("ms"),
      title: milestone.title,
      date: milestone.date,
      done: milestone.done ?? false
    })),
    isDemo: false,
    isArchived: false,
    archivedAt: null,
    isDeleted: false,
    deletedAt: null,
    completedAt: status === "completed" || status === "submitted" ? now : null,
    createdAt: now,
    updatedAt: now
  };
}
function newTask(input, now) {
  const status = input.status ?? "todo";
  return {
    id: createId("task"),
    title: input.title,
    description: input.description ?? "",
    workItemId: input.workItemId,
    assignedMemberId: input.assignedMemberId ?? null,
    priority: input.priority ?? "medium",
    status,
    dueDate: input.dueDate ?? null,
    completedAt: status === "done" ? now : null,
    isDemo: false,
    isDeleted: false,
    deletedAt: null,
    createdAt: now,
    updatedAt: now
  };
}
function newMember(input, now) {
  return {
    id: createId("mem"),
    name: input.name,
    email: input.email ?? "",
    phone: input.phone ?? "",
    studentId: input.studentId ?? "",
    academicRole: input.academicRole ?? "",
    skills: input.skills ?? [],
    notes: input.notes ?? "",
    isDemo: false,
    isDeleted: false,
    deletedAt: null,
    createdAt: now,
    updatedAt: now
  };
}
function newDocument(input, now) {
  return {
    id: input.id ?? createId("doc"),
    displayName: input.displayName,
    originalName: input.originalName,
    storageObjectPath: input.path,
    storageMode: input.storageMode,
    subjectId: input.subjectId ?? null,
    workItemId: input.workItemId ?? null,
    templateId: null,
    category: input.category,
    mimeType: input.mimeType ?? "application/octet-stream",
    sizeBytes: input.sizeBytes,
    version: 1,
    checksumSha256: null,
    pendingChecksumSha256: input.checksumSha256 ?? null,
    uploadedByLabel: input.actor.displayName || "Unassigned actor",
    uploadedByMemberId: input.actor.memberId ?? null,
    tags: input.tags ?? [],
    description: input.description ?? "",
    status: "pending",
    pendingPath: input.path,
    pendingOriginalName: input.originalName,
    pendingMimeType: input.mimeType ?? "application/octet-stream",
    pendingSizeBytes: input.sizeBytes,
    lastAccessedAt: null,
    isDemo: input.storageMode === "indexeddb",
    isArchived: false,
    archivedAt: null,
    isDeleted: false,
    deletedAt: null,
    createdAt: now,
    updatedAt: now
  };
}
function newTemplate(input, now) {
  return {
    id: createId("tpl"),
    name: input.name,
    subjectId: input.subjectId ?? null,
    templateCategory: input.templateCategory,
    documentId: input.documentId ?? null,
    description: input.description ?? "",
    source: input.source ?? "",
    versionLabel: input.versionLabel ?? "1",
    instructions: input.instructions ?? "",
    isOfficial: input.isOfficial ?? false,
    checklistItems: (input.checklistItems ?? []).map((item) => ({
      id: item.id ?? createId("chkitem"),
      label: item.label,
      done: item.done ?? false,
      group: item.group ?? ""
    })),
    isDemo: false,
    isDeleted: false,
    deletedAt: null,
    createdAt: now,
    updatedAt: now
  };
}
function newChecklist(input, now) {
  return {
    id: createId("chk"),
    workItemId: input.workItemId ?? null,
    templateId: input.templateId ?? null,
    title: input.title,
    items: input.items.map((item) => ({
      id: item.id ?? createId("item"),
      label: item.label,
      done: item.done ?? false,
      group: item.group ?? ""
    })),
    isDemo: false,
    isDeleted: false,
    deletedAt: null,
    createdAt: now,
    updatedAt: now
  };
}
function applyDefined(current, patch) {
  const next = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (value !== void 0) next[key] = value;
  }
  return next;
}

// src/shared/files.ts
var BLOCKED = /* @__PURE__ */ new Set([
  "exe",
  "bat",
  "cmd",
  "com",
  "msi",
  "sh",
  "bash",
  "ps1",
  "js",
  "mjs",
  "cjs",
  "html",
  "htm",
  "svg",
  "php",
  "jar",
  "dll",
  "scr",
  "apk",
  "app"
]);
function startsWith(bytes, signature) {
  if (bytes.length < signature.length) return false;
  return signature.every((value, index) => bytes[index] === value);
}
function extensionOf(fileName) {
  const base = fileName.split(/[/\\]/).pop() ?? "";
  const match = /\.([a-zA-Z0-9]+)$/.exec(base);
  return match ? match[1].toLowerCase() : "";
}
function sanitizeFileName(fileName) {
  const base = (fileName.split(/[/\\]/).pop() ?? "file").replace(/^\.+/, "");
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/_+/g, "_");
  return cleaned.slice(0, 120) || "file";
}
function slugify(value) {
  const slug = value.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return slug || "general";
}
function inspectFile(fileName, mimeType, bytes, sizeBytes, maxBytes) {
  if (!fileName.trim()) {
    return { ok: false, extension: null, mimeType, message: "Choose a file before uploading." };
  }
  if (sizeBytes <= 0) {
    return { ok: false, extension: null, mimeType, message: "The selected file is empty." };
  }
  if (sizeBytes > maxBytes) {
    const maxMb = Math.round(maxBytes / (1024 * 1024));
    return { ok: false, extension: null, mimeType, message: `Files must be ${maxMb} MB or smaller.` };
  }
  const extension = extensionOf(fileName);
  if (BLOCKED.has(extension)) {
    return { ok: false, extension: null, mimeType, message: "This file type is blocked for safety." };
  }
  if (!ALLOWED_EXTENSIONS.includes(extension)) {
    return {
      ok: false,
      extension: null,
      mimeType,
      message: "Use PDF, Office, CSV, TXT, PNG, JPG, or ZIP files."
    };
  }
  const allowed = extension;
  const accepted = MIME_BY_EXTENSION[allowed];
  const normalizedMime = mimeType.trim().toLowerCase() || accepted[0];
  if (normalizedMime && !accepted.includes(normalizedMime) && normalizedMime !== "application/octet-stream") {
    return { ok: false, extension: allowed, mimeType: normalizedMime, message: "The file type does not match its extension." };
  }
  if (!signatureMatches(allowed, bytes)) {
    return {
      ok: false,
      extension: allowed,
      mimeType: accepted[0],
      message: "The file contents do not match the expected format."
    };
  }
  return { ok: true, extension: allowed, mimeType: accepted[0], message: "File accepted." };
}
function signatureMatches(extension, bytes) {
  if (extension === "pdf") return startsWith(bytes, [37, 80, 68, 70]);
  if (extension === "png") return startsWith(bytes, [137, 80, 78, 71]);
  if (extension === "jpg" || extension === "jpeg") return startsWith(bytes, [255, 216, 255]);
  if (extension === "docx" || extension === "pptx" || extension === "xlsx" || extension === "zip") {
    return startsWith(bytes, [80, 75, 3, 4]) || startsWith(bytes, [80, 75, 5, 6]);
  }
  if (extension === "doc" || extension === "ppt" || extension === "xls") {
    return startsWith(bytes, [208, 207, 17, 224]);
  }
  const sample = bytes.subarray(0, Math.min(bytes.length, 8192));
  if (sample.includes(0)) return false;
  if (startsWith(sample, [77, 90]) || startsWith(sample, [127, 69, 76, 70])) return false;
  return true;
}
function buildObjectPath(input) {
  const safeName = sanitizeFileName(input.fileName);
  const folder = input.category === "template" ? "templates" : input.category === "report" ? "reports" : input.category === "presentation" ? "presentations" : input.category === "assignment" ? "assignments" : input.category === "laboratory" ? "laboratory" : input.category === "reference" ? "reference" : "reference";
  if (!input.subjectCode) {
    const area = input.category === "reference" ? "reference-materials" : "shared-resources";
    return `general/${area}/${input.documentId}/${safeName}`;
  }
  const subject = slugify(input.subjectCode);
  if (input.category === "template") {
    return `subjects/${subject}/templates/${input.documentId}/${safeName}`;
  }
  if (input.workItemId && (input.category === "report" || input.category === "presentation")) {
    return `subjects/${subject}/projects/${input.workItemId}/${folder}/${input.documentId}/${safeName}`;
  }
  if (input.workItemId) {
    return `subjects/${subject}/${folder}/${input.workItemId}/${input.documentId}/${safeName}`;
  }
  return `subjects/${subject}/${folder}/${input.documentId}/${safeName}`;
}

// src/shared/schemas.ts
import { z } from "zod";

// src/shared/types.ts
var WORK_TYPES = ["project", "assignment", "lab"];
var PROJECT_TYPES = ["group", "individual"];
var PRIORITIES = ["low", "medium", "high", "critical"];
var TASK_STATUSES = ["todo", "in_progress", "done"];
var DOCUMENT_CATEGORIES = [
  "template",
  "report",
  "presentation",
  "assignment",
  "laboratory",
  "reference",
  "other"
];
var TEMPLATE_CATEGORIES = [
  "project_report",
  "project_presentation",
  "assignment",
  "laboratory_report",
  "research_paper",
  "other"
];

// src/shared/schemas.ts
var id = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/, "Use a short identifier without spaces.");
var dateKey = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a YYYY-MM-DD date.");
var shortText = (max) => z.string().trim().min(1).max(max);
var optionalText = (max) => z.string().trim().max(max);
var tags = z.array(z.string().trim().min(1).max(40)).max(12);
var ExpectedUpdatedAtSchema = z.object({
  expectedUpdatedAt: z.string().datetime().optional()
});
var SubjectInputSchema = z.object({
  name: shortText(120),
  code: shortText(16),
  description: optionalText(2e3).optional(),
  color: z.string().regex(/^#[0-9A-Fa-f]{6}$/, "Choose a hex color.")
});
var WorkItemInputSchema = z.object({
  title: shortText(160),
  type: z.enum(WORK_TYPES),
  projectType: z.enum(PROJECT_TYPES).nullable().optional(),
  category: optionalText(80).optional(),
  subjectId: id,
  description: optionalText(8e3).optional(),
  instructions: optionalText(8e3).optional(),
  status: z.string().trim().min(1).max(40).optional(),
  priority: z.enum(PRIORITIES).optional(),
  startDate: dateKey.nullable().optional(),
  dueDate: dateKey.nullable().optional(),
  teamMemberIds: z.array(id).max(40).optional(),
  projectLeadId: id.nullable().optional(),
  tags: tags.optional(),
  progress: z.number().int().min(0).max(100).optional(),
  deliverables: z.array(z.string().trim().min(1).max(160)).max(40).optional(),
  submissionFormat: optionalText(160).optional(),
  notes: optionalText(4e3).optional(),
  labNumber: optionalText(40).optional(),
  experimentNumber: optionalText(40).optional(),
  objective: optionalText(4e3).optional(),
  requiredTools: optionalText(1e3).optional(),
  milestones: z.array(
    z.object({
      id: id.optional(),
      title: shortText(120),
      date: dateKey,
      done: z.boolean().optional()
    })
  ).max(20).optional()
});
var TaskInputSchema = z.object({
  title: shortText(160),
  description: optionalText(4e3).optional(),
  workItemId: id,
  assignedMemberId: id.nullable().optional(),
  priority: z.enum(PRIORITIES).optional(),
  status: z.enum(TASK_STATUSES).optional(),
  dueDate: dateKey.nullable().optional()
});
var MemberInputSchema = z.object({
  name: shortText(120),
  email: z.union([z.literal(""), z.string().trim().email().max(160)]).optional(),
  phone: optionalText(30).optional(),
  studentId: optionalText(40).optional(),
  academicRole: optionalText(80).optional(),
  skills: z.array(z.string().trim().min(1).max(40)).max(16).optional(),
  notes: optionalText(2e3).optional()
});
var DocumentMetaSchema = z.object({
  displayName: shortText(160),
  originalName: shortText(180),
  subjectId: id.nullable().optional(),
  workItemId: id.nullable().optional(),
  category: z.enum(DOCUMENT_CATEGORIES),
  mimeType: z.string().trim().max(120).optional(),
  sizeBytes: z.number().int().positive(),
  tags: tags.optional(),
  description: optionalText(2e3).optional(),
  headerBase64: z.string().max(256).optional(),
  checksumSha256: z.string().regex(/^[a-f0-9]{64}$/, "Use a lowercase SHA-256 checksum.").nullable().optional()
});
var TemplateInputSchema = z.object({
  name: shortText(160),
  subjectId: id.nullable().optional(),
  templateCategory: z.enum(TEMPLATE_CATEGORIES),
  description: optionalText(2e3).optional(),
  source: optionalText(160).optional(),
  versionLabel: optionalText(40).optional(),
  instructions: optionalText(4e3).optional(),
  isOfficial: z.boolean().optional(),
  checklistItems: z.array(
    z.object({
      id: id.optional(),
      label: shortText(160),
      done: z.boolean().optional(),
      group: optionalText(80).optional()
    })
  ).max(80).optional(),
  documentId: id.nullable().optional()
});
var ChecklistInputSchema = z.object({
  workItemId: id.nullable().optional(),
  templateId: id.nullable().optional(),
  title: shortText(160),
  items: z.array(
    z.object({
      id: id.optional(),
      label: shortText(160),
      done: z.boolean().optional(),
      group: optionalText(80).optional()
    })
  ).min(1).max(80)
});
var SettingsPatchSchema = z.object({
  semesterName: shortText(80).optional(),
  semesterSubtitle: shortText(160).optional(),
  maxFileSizeMb: z.number().positive().max(25).optional(),
  storageSoftLimitMb: z.number().positive().max(5e3).optional(),
  uploadWarningPercentage: z.number().int().min(50).max(95).optional(),
  maxRetainedVersions: z.number().int().min(1).max(10).optional(),
  projectCategories: z.array(shortText(80)).min(1).max(20).optional(),
  statuses: z.array(z.object({ id: z.string().regex(/^[a-z0-9_-]{1,40}$/), label: shortText(40) })).min(2).max(12).optional(),
  roles: z.array(shortText(80)).min(1).max(24).optional(),
  showActorDisclaimer: z.boolean().optional()
}).extend(ExpectedUpdatedAtSchema.shape);
var DocumentPatchSchema = z.object({
  displayName: z.string().max(160).optional(),
  description: optionalText(2e3).optional(),
  tags: tags.optional(),
  subjectId: id.nullable().optional(),
  workItemId: id.nullable().optional(),
  isArchived: z.boolean().optional()
}).extend(ExpectedUpdatedAtSchema.shape);
var ActorSchema = z.object({
  memberId: id.nullable().optional(),
  displayName: z.string().trim().max(120).optional()
});
var WorkItemPatchSchema = WorkItemInputSchema.partial().extend(ExpectedUpdatedAtSchema.shape);
var TaskPatchSchema = TaskInputSchema.partial().extend(ExpectedUpdatedAtSchema.shape);
var MemberPatchSchema = MemberInputSchema.partial().extend(ExpectedUpdatedAtSchema.shape);
var SubjectPatchSchema = SubjectInputSchema.partial().extend(ExpectedUpdatedAtSchema.shape);
var TemplatePatchSchema = TemplateInputSchema.partial().extend(ExpectedUpdatedAtSchema.shape);
var ChecklistPatchSchema = ChecklistInputSchema.partial().extend(ExpectedUpdatedAtSchema.shape);

// src/shared/text.ts
function buildSimplePdf(text) {
  const safe = text.replace(/[()\\]/g, " ").slice(0, 80) || "Sky Vault";
  const content = `BT /F1 18 Tf 72 720 Td (${safe}) Tj ET`;
  const objects = [
    "1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n",
    "2 0 obj<</Type/Pages/Count 1/Kids[3 0 R]>>endobj\n",
    "3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj\n",
    `4 0 obj<</Length ${content.length}>>stream
${content}
endstream
endobj
`,
    "5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\n"
  ];
  let body = "%PDF-1.4\n";
  const offsets = [0];
  for (const object of objects) {
    offsets.push(body.length);
    body += object;
  }
  const xrefStart = body.length;
  let xref = `xref
0 ${objects.length + 1}
`;
  xref += "0000000000 65535 f \n";
  for (let index = 1; index <= objects.length; index += 1) {
    xref += `${String(offsets[index]).padStart(10, "0")} 00000 n 
`;
  }
  const trailer = `trailer<</Size ${objects.length + 1}/Root 1 0 R>>
startxref
${xrefStart}
%%EOF`;
  return new TextEncoder().encode(body + xref + trailer);
}
function buildTextFile(text) {
  return new TextEncoder().encode(text);
}

// src/shared/seed.ts
function defaultSettings(now = (/* @__PURE__ */ new Date()).toISOString()) {
  return {
    id: "workspace",
    semesterName: "Semester 5",
    semesterSubtitle: "Shared academic workspace",
    timezone: TIMEZONE,
    maxFileSizeMb: 10,
    storageSoftLimitMb: 500,
    uploadWarningPercentage: 70,
    maxRetainedVersions: 5,
    projectCategories: [...DEFAULT_CATEGORIES],
    statuses: DEFAULT_STATUS_OPTIONS.map((status) => ({ ...status })),
    roles: [...DEFAULT_ROLES],
    showActorDisclaimer: true,
    updatedAt: now
  };
}
function buildSemesterSeed(now = /* @__PURE__ */ new Date()) {
  const today = zonedDateKey(now);
  const stamp = now.toISOString();
  const day = (offset) => addDaysToKey(today, offset);
  const iso = (offsetDays) => new Date(now.getTime() + offsetDays * 864e5).toISOString();
  const subjects = [
    ["sub_cct", "Cloud Computing", "CCT", "Service models, deployment, and cloud architecture.", "#47C9FF"],
    ["sub_bdt", "Big Data Tools and Techniques", "BDT", "Distributed data processing and analytics pipelines.", "#8DAAFF"],
    ["sub_ml", "Machine Learning", "ML", "Supervised learning, evaluation, and model workflow.", "#5EE0B5"],
    ["sub_flat", "Formal Languages and Automata Theory", "FLAT", "Automata, grammars, and computability.", "#F0B45A"],
    ["sub_dm", "Digital Marketing", "DM", "Campaign planning and digital channel analysis.", "#F08AA6"],
    ["sub_pehv", "Professional Ethics and Human Values", "PEHV", "Professional responsibility and case reflection.", "#C4B5FD"],
    ["sub_pe2", "Professional Elective II", "PE-II", "Elective study chosen by the class.", "#67E8F9"],
    ["sub_pe3", "Professional Elective III", "PE-III", "Second elective slot for the semester.", "#FDBA74"],
    ["sub_cctl", "Cloud Computing Laboratory", "CCTL", "Hands-on cloud storage, IAM, and deployment labs.", "#38BDF8"],
    ["sub_bdtl", "Big Data Tools Laboratory", "BDTL", "Laboratory exercises for large-scale data tools.", "#A5B4FC"],
    ["sub_mll", "Machine Learning Laboratory", "MLL", "Model training and evaluation practicals.", "#6EE7B7"],
    ["sub_vap", "Value Added Program I", "VAP-I", "Additional professional skill sessions.", "#F9A8D4"]
  ].map(([id2, name, code, description, color]) => ({
    id: id2,
    name,
    code,
    description,
    color,
    isDemo: true,
    isArchived: false,
    archivedAt: null,
    isDeleted: false,
    deletedAt: null,
    createdAt: iso(-40),
    updatedAt: iso(-2)
  }));
  const members = [
    ["mem_aarav", "Aarav Mehta", "aarav.mehta@example.edu", "Team Leader", ["Coordination", "Cloud architecture"]],
    ["mem_diya", "Diya Sharma", "diya.sharma@example.edu", "Frontend Developer", ["React", "Interface design"]],
    ["mem_kabir", "Kabir Nair", "kabir.nair@example.edu", "Cloud Engineer", ["GCP", "Storage", "APIs"]],
    ["mem_meera", "Meera Iyer", "meera.iyer@example.edu", "Documentation Lead", ["Reports", "Editing"]],
    ["mem_rohan", "Rohan Desai", "rohan.desai@example.edu", "Research Lead", ["Machine learning", "Evaluation"]],
    ["mem_ananya", "Ananya Rao", "ananya.rao@example.edu", "Tester", ["QA", "Presentations"]]
  ].map(([id2, name, email, academicRole, skills]) => ({
    id: id2,
    name,
    email,
    phone: "",
    studentId: "",
    academicRole,
    skills,
    notes: "Demonstration teammate. Not a real contact.",
    isDemo: true,
    isDeleted: false,
    deletedAt: null,
    createdAt: iso(-30),
    updatedAt: iso(-4)
  }));
  const baseWork = (partial) => ({
    projectType: partial.type === "project" ? "group" : null,
    category: "",
    description: "",
    instructions: "",
    startDate: day(-20),
    dueDate: null,
    teamMemberIds: [],
    projectLeadId: null,
    tags: ["demo"],
    progress: 0,
    deliverables: [],
    submissionFormat: "",
    notes: "Demonstration record for Semester 5.",
    labNumber: "",
    experimentNumber: "",
    objective: "",
    requiredTools: "",
    milestones: [],
    isDemo: true,
    isArchived: false,
    archivedAt: null,
    isDeleted: false,
    deletedAt: null,
    completedAt: partial.status === "completed" ? iso(-3) : null,
    createdAt: iso(-18),
    updatedAt: iso(-1),
    ...partial
  });
  const workItems = [
    baseWork({
      id: "work_skyvault",
      title: "Sky Vault academic workspace",
      type: "project",
      projectType: "group",
      category: "Cloud Computing",
      subjectId: "sub_cct",
      status: "in_progress",
      priority: "high",
      description: "A shared semester workspace for projects, deadlines, templates, and cloud documents.",
      dueDate: day(10),
      teamMemberIds: members.map((member) => member.id),
      projectLeadId: "mem_aarav",
      tags: ["demo", "cloud", "react"],
      progress: 55,
      deliverables: ["Architecture note", "Working prototype", "Project report", "Presentation"],
      submissionFormat: "Report PDF and demonstration",
      milestones: [
        { id: "ms_scope", title: "Scope freeze", date: day(-7), done: true },
        { id: "ms_api", title: "Cloud API review", date: day(3), done: false },
        { id: "ms_submit", title: "Final submission", date: day(10), done: false }
      ]
    }),
    baseWork({
      id: "work_retail",
      title: "Campus retail analytics pipeline",
      type: "project",
      category: "Big Data",
      subjectId: "sub_bdt",
      status: "under_review",
      priority: "medium",
      description: "Batch pipeline that summarizes hypothetical campus store transactions.",
      dueDate: day(4),
      teamMemberIds: ["mem_kabir", "mem_rohan", "mem_meera"],
      projectLeadId: "mem_kabir",
      progress: 72,
      tags: ["demo", "spark"]
    }),
    baseWork({
      id: "work_sentiment",
      title: "Student feedback sentiment classifier",
      type: "project",
      category: "Machine Learning",
      subjectId: "sub_ml",
      status: "in_progress",
      priority: "high",
      description: "Classify short course-feedback sentences into positive, neutral, and negative labels.",
      dueDate: day(6),
      teamMemberIds: ["mem_rohan", "mem_diya", "mem_ananya"],
      projectLeadId: "mem_rohan",
      progress: 38,
      tags: ["demo", "nlp"]
    }),
    baseWork({
      id: "work_automata",
      title: "Automata visualizer",
      type: "project",
      projectType: "individual",
      category: "Other",
      subjectId: "sub_flat",
      status: "in_progress",
      priority: "low",
      description: "Interactive DFA walker for classroom examples.",
      dueDate: day(18),
      teamMemberIds: ["mem_diya"],
      projectLeadId: "mem_diya",
      progress: 25
    }),
    baseWork({
      id: "work_fest",
      title: "Campus fest digital campaign",
      type: "project",
      category: "Other",
      subjectId: "sub_dm",
      status: "not_started",
      priority: "medium",
      description: "Plan channels, message, and a measurement sheet for a student fest.",
      dueDate: day(21),
      teamMemberIds: ["mem_ananya", "mem_meera"],
      projectLeadId: "mem_ananya",
      progress: 0
    }),
    baseWork({
      id: "work_ethics",
      title: "Ethics of generative study tools",
      type: "project",
      projectType: "individual",
      category: "Research",
      subjectId: "sub_pehv",
      status: "completed",
      priority: "medium",
      description: "Case reflection on citation, consent, and classroom use of generative tools.",
      dueDate: day(-12),
      teamMemberIds: ["mem_meera"],
      projectLeadId: "mem_meera",
      progress: 100,
      completedAt: iso(-8)
    }),
    baseWork({
      id: "work_edge",
      title: "Edge deployment reading note",
      type: "project",
      projectType: "individual",
      category: "Research",
      subjectId: "sub_pe2",
      status: "not_started",
      priority: "low",
      description: "Short elective note on deploying a small model closer to the user.",
      dueDate: day(25),
      teamMemberIds: ["mem_kabir"],
      projectLeadId: "mem_kabir",
      progress: 5
    }),
    baseWork({
      id: "work_asg_iaas",
      title: "IaaS, PaaS, and SaaS case study",
      type: "assignment",
      subjectId: "sub_cct",
      status: "in_progress",
      priority: "high",
      description: "Compare three service models with one concrete campus example each.",
      instructions: "Two pages. Cite the course notes. Submit PDF.",
      dueDate: today,
      submissionFormat: "PDF",
      progress: 60,
      teamMemberIds: ["mem_aarav"]
    }),
    baseWork({
      id: "work_asg_regression",
      title: "Linear regression worksheet",
      type: "assignment",
      subjectId: "sub_ml",
      status: "not_started",
      priority: "medium",
      description: "Fit and interpret a one-variable regression on the supplied practice table.",
      dueDate: day(2),
      submissionFormat: "PDF or notebook export",
      teamMemberIds: ["mem_rohan"]
    }),
    baseWork({
      id: "work_asg_dfa",
      title: "DFA minimization problem set",
      type: "assignment",
      subjectId: "sub_flat",
      status: "in_progress",
      priority: "high",
      description: "Minimize the given automata and explain unreachable states.",
      dueDate: day(-2),
      submissionFormat: "PDF",
      progress: 35,
      teamMemberIds: ["mem_diya"]
    }),
    baseWork({
      id: "work_asg_reflection",
      title: "Professional reflection note",
      type: "assignment",
      subjectId: "sub_pehv",
      status: "completed",
      priority: "low",
      description: "One-page reflection on a classroom integrity scenario.",
      dueDate: day(-6),
      progress: 100,
      completedAt: iso(-6),
      teamMemberIds: ["mem_meera"]
    }),
    baseWork({
      id: "work_asg_audit",
      title: "Competitor channel audit",
      type: "assignment",
      subjectId: "sub_dm",
      status: "not_started",
      priority: "low",
      description: "Compare three public campaign pages and list the calls to action.",
      dueDate: day(7),
      teamMemberIds: ["mem_ananya"]
    }),
    baseWork({
      id: "work_lab_cctl4",
      title: "Deploy a static site to object storage",
      type: "lab",
      subjectId: "sub_cctl",
      status: "in_progress",
      priority: "high",
      labNumber: "4",
      experimentNumber: "4",
      objective: "Publish a static page with private origin and a limited viewer permission.",
      requiredTools: "Cloud Storage, IAM viewer role",
      dueDate: day(1),
      progress: 50,
      teamMemberIds: ["mem_kabir"]
    }),
    baseWork({
      id: "work_lab_bdtl3",
      title: "Word count on a sample log",
      type: "lab",
      subjectId: "sub_bdtl",
      status: "not_started",
      priority: "medium",
      labNumber: "3",
      experimentNumber: "3",
      objective: "Count tokens in a small server log with a distributed-style workflow.",
      requiredTools: "Spark or the course sandbox",
      dueDate: day(5),
      teamMemberIds: ["mem_kabir", "mem_rohan"]
    }),
    baseWork({
      id: "work_lab_mll2",
      title: "Train a small text classifier",
      type: "lab",
      subjectId: "sub_mll",
      status: "in_progress",
      priority: "high",
      labNumber: "2",
      experimentNumber: "2",
      objective: "Train and report accuracy on a tiny labeled practice set.",
      requiredTools: "Python, scikit-learn",
      dueDate: day(-1),
      progress: 40,
      teamMemberIds: ["mem_rohan"]
    }),
    baseWork({
      id: "work_lab_cctl3",
      title: "Least-privilege IAM exercise",
      type: "lab",
      subjectId: "sub_cctl",
      status: "completed",
      priority: "medium",
      labNumber: "3",
      experimentNumber: "3",
      objective: "Replace a broad role with a role that can only read one bucket prefix.",
      requiredTools: "IAM",
      dueDate: day(-9),
      progress: 100,
      completedAt: iso(-9),
      teamMemberIds: ["mem_aarav"]
    })
  ];
  const tasks = [
    task("task_sv_shell", "Application shell and navigation", "work_skyvault", "mem_diya", "done", day(-10), 100),
    task("task_sv_schema", "Firestore collection design", "work_skyvault", "mem_kabir", "in_progress", day(2), null),
    task("task_sv_upload", "Signed upload flow", "work_skyvault", "mem_kabir", "todo", day(3), null),
    task("task_sv_dash", "Dashboard metrics", "work_skyvault", "mem_aarav", "in_progress", day(1), null),
    task("task_sv_report", "Draft the project report", "work_skyvault", "mem_meera", "todo", day(8), null),
    task("task_sv_qa", "Exhibition test pass", "work_skyvault", "mem_ananya", "todo", day(9), null),
    task("task_ml_data", "Prepare the labeled sample", "work_sentiment", "mem_rohan", "in_progress", day(2), null),
    task("task_ml_ui", "Results summary page", "work_sentiment", "mem_diya", "todo", day(5), null),
    task("task_bd_review", "Review pipeline notes", "work_retail", "mem_meera", "in_progress", day(3), null),
    task("task_lab_iam", "Capture IAM screenshots", "work_lab_cctl4", "mem_kabir", "todo", day(1), null)
  ].map((entry) => entry);
  function task(id2, title, workItemId, assignedMemberId, status, dueDate, _progress) {
    return {
      id: id2,
      title,
      description: "Demonstration task. Completion is self-reported.",
      workItemId,
      assignedMemberId,
      priority: status === "todo" ? "medium" : "high",
      status,
      dueDate,
      completedAt: status === "done" ? iso(-6) : null,
      isDemo: true,
      isDeleted: false,
      deletedAt: null,
      createdAt: iso(-12),
      updatedAt: iso(-1)
    };
  }
  const reportPdf = buildSimplePdf("Sky Vault project report template");
  const pptNote = buildTextFile("Sky Vault presentation template\n\n1. Title\n2. Problem\n3. Architecture\n4. Demo\n5. Limits\n");
  const labNote = buildTextFile("Laboratory report template\n\nAim\nApparatus\nProcedure\nResult\nConclusion\n");
  const draft = buildSimplePdf("Sky Vault draft report version 2");
  const previous = buildSimplePdf("Sky Vault draft report version 1");
  const reference = buildTextFile("Machine learning reference notes\n\nTraining, validation, and test splits should stay separate.\n");
  const doc = (partial) => ({
    storageMode: "indexeddb",
    subjectId: null,
    workItemId: null,
    templateId: null,
    version: 1,
    uploadedByLabel: "Meera Iyer",
    uploadedByMemberId: "mem_meera",
    tags: ["demo"],
    description: "Demonstration file stored in this browser, not in Google Cloud.",
    status: "ready",
    pendingPath: null,
    pendingOriginalName: null,
    pendingMimeType: null,
    pendingSizeBytes: null,
    lastAccessedAt: null,
    isDemo: true,
    isArchived: false,
    archivedAt: null,
    isDeleted: false,
    deletedAt: null,
    createdAt: iso(-5),
    updatedAt: iso(-1),
    ...partial
  });
  const documents = [
    doc({
      id: "doc_tpl_report",
      displayName: "Project report template",
      originalName: "project-report-template.pdf",
      category: "template",
      mimeType: "application/pdf",
      sizeBytes: reportPdf.byteLength,
      storageObjectPath: "subjects/cct/templates/doc_tpl_report/project-report-template.pdf",
      subjectId: "sub_cct",
      templateId: "tpl_report",
      description: "Official-style demonstration report template."
    }),
    doc({
      id: "doc_tpl_ppt",
      displayName: "Project presentation template",
      originalName: "presentation-template.txt",
      category: "template",
      mimeType: "text/plain",
      sizeBytes: pptNote.byteLength,
      storageObjectPath: "subjects/cct/templates/doc_tpl_ppt/presentation-template.txt",
      subjectId: "sub_cct",
      templateId: "tpl_ppt"
    }),
    doc({
      id: "doc_tpl_lab",
      displayName: "Laboratory report template",
      originalName: "lab-report-template.txt",
      category: "template",
      mimeType: "text/plain",
      sizeBytes: labNote.byteLength,
      storageObjectPath: "subjects/cctl/templates/doc_tpl_lab/lab-report-template.txt",
      subjectId: "sub_cctl",
      templateId: "tpl_lab"
    }),
    doc({
      id: "doc_sv_report",
      displayName: "Sky Vault draft report",
      originalName: "sky-vault-draft-v2.pdf",
      category: "report",
      mimeType: "application/pdf",
      sizeBytes: draft.byteLength,
      version: 2,
      storageObjectPath: "subjects/cct/projects/work_skyvault/reports/doc_sv_report/sky-vault-draft-v2.pdf",
      subjectId: "sub_cct",
      workItemId: "work_skyvault",
      uploadedByLabel: "Meera Iyer"
    }),
    doc({
      id: "doc_ml_ref",
      displayName: "Classifier reference notes",
      originalName: "classifier-notes.txt",
      category: "reference",
      mimeType: "text/plain",
      sizeBytes: reference.byteLength,
      storageObjectPath: "subjects/ml/reference/doc_ml_ref/classifier-notes.txt",
      subjectId: "sub_ml",
      workItemId: "work_sentiment",
      uploadedByLabel: "Rohan Desai",
      uploadedByMemberId: "mem_rohan"
    })
  ];
  const files = [
    { id: "doc_tpl_report", document: documents[0], bytes: reportPdf },
    { id: "doc_tpl_ppt", document: documents[1], bytes: pptNote },
    { id: "doc_tpl_lab", document: documents[2], bytes: labNote },
    { id: "doc_sv_report", document: documents[3], bytes: draft },
    { id: "doc_ml_ref", document: documents[4], bytes: reference },
    {
      id: "ver_sv_report_1",
      document: documents[3],
      bytes: previous,
      version: {
        id: "ver_sv_report_1",
        documentId: "doc_sv_report",
        version: 1,
        storageObjectPath: "subjects/cct/projects/work_skyvault/reports/doc_sv_report/sky-vault-draft-v1.pdf",
        sizeBytes: previous.byteLength,
        mimeType: "application/pdf",
        originalName: "sky-vault-draft-v1.pdf",
        uploadedByLabel: "Meera Iyer",
        createdAt: iso(-9)
      }
    }
  ];
  const checklist = (id2, workItemId, title, labels, doneCount) => ({
    id: id2,
    workItemId,
    templateId: null,
    title,
    items: labels.map((label, index) => ({
      id: `${id2}_${index + 1}`,
      label,
      done: index < doneCount,
      group: title
    })),
    isDemo: true,
    isDeleted: false,
    deletedAt: null,
    createdAt: iso(-4),
    updatedAt: iso(-1)
  });
  const checklists = [
    checklist("chk_sv_report", "work_skyvault", "Project report", ["Cover page", "Certificate", "Abstract", "Architecture", "Implementation", "Results", "Conclusion", "References"], 4),
    checklist("chk_sv_ppt", "work_skyvault", "PowerPoint", ["Title slide", "Problem statement", "Objectives", "Methodology", "Implementation", "Results", "Conclusion", "References"], 3)
  ];
  const templates = [
    {
      id: "tpl_report",
      name: "Project report template",
      subjectId: "sub_cct",
      templateCategory: "project_report",
      documentId: "doc_tpl_report",
      description: "Demonstration college report shell. Replace the sections to match your department.",
      source: "Department demonstration copy",
      versionLabel: "2026.1",
      instructions: "Keep the cover page and declaration. Do not treat the sample checklist as a faculty rule.",
      isOfficial: true,
      checklistItems: checklists[0].items.map((item) => ({ ...item, done: false })),
      isDemo: true,
      isDeleted: false,
      deletedAt: null,
      createdAt: iso(-15),
      updatedAt: iso(-5)
    },
    {
      id: "tpl_ppt",
      name: "Project presentation template",
      subjectId: "sub_cct",
      templateCategory: "project_presentation",
      documentId: "doc_tpl_ppt",
      description: "Slide outline for the semester review.",
      source: "Department demonstration copy",
      versionLabel: "2026.1",
      instructions: "Aim for a short demonstration, then the architecture.",
      isOfficial: true,
      checklistItems: checklists[1].items.map((item) => ({ ...item, done: false })),
      isDemo: true,
      isDeleted: false,
      deletedAt: null,
      createdAt: iso(-15),
      updatedAt: iso(-5)
    },
    {
      id: "tpl_lab",
      name: "Laboratory report template",
      subjectId: "sub_cctl",
      templateCategory: "laboratory_report",
      documentId: "doc_tpl_lab",
      description: "Simple aim, procedure, and result structure.",
      source: "Laboratory demonstration copy",
      versionLabel: "Lab-1",
      instructions: "Attach the result file separately in the vault.",
      isOfficial: true,
      checklistItems: ["Aim", "Procedure", "Observation", "Result", "Conclusion"].map((label, index) => ({
        id: `tpl_lab_${index + 1}`,
        label,
        done: false,
        group: "Lab report"
      })),
      isDemo: true,
      isDeleted: false,
      deletedAt: null,
      createdAt: iso(-15),
      updatedAt: iso(-5)
    }
  ];
  const activities = [
    activity("project_created", "Created the Sky Vault project.", "mem_aarav", "Aarav Mehta", "work_item", "work_skyvault", "sub_cct", iso(-18)),
    activity("teammate_added", "Added Diya Sharma to the workspace.", "mem_aarav", "Aarav Mehta", "member", "mem_diya", null, iso(-16)),
    activity("task_assigned", "Assigned the signed upload flow to Kabir Nair.", "mem_aarav", "Aarav Mehta", "task", "task_sv_upload", "sub_cct", iso(-6)),
    activity("document_uploaded", "Uploaded the project report template.", "mem_meera", "Meera Iyer", "document", "doc_tpl_report", "sub_cct", iso(-5)),
    activity("document_replaced", "Replaced the Sky Vault draft report with version 2.", "mem_meera", "Meera Iyer", "document", "doc_sv_report", "sub_cct", iso(-1)),
    activity("status_updated", "Moved campus retail analytics to under review.", "mem_kabir", "Kabir Nair", "work_item", "work_retail", "sub_bdt", iso(-2)),
    activity("deadline_changed", "Set the DFA problem set as overdue demonstration data.", "mem_diya", "Diya Sharma", "work_item", "work_asg_dfa", "sub_flat", iso(-2)),
    activity("assignment_submitted", "Marked the professional reflection note completed.", "mem_meera", "Meera Iyer", "work_item", "work_asg_reflection", "sub_pehv", iso(-6))
  ];
  function activity(eventType, description, actorMemberId, actorDisplayName, relatedEntityType, relatedEntityId, relatedSubjectId, createdAt) {
    return {
      id: `act_${relatedEntityId}_${eventType}`.slice(0, 80),
      eventType,
      description,
      actorMemberId,
      actorDisplayName,
      identityVerified: false,
      relatedEntityType,
      relatedEntityId,
      relatedSubjectId,
      metadata: { demo: true },
      createdAt
    };
  }
  return {
    snapshot: {
      subjects,
      workItems,
      tasks,
      members,
      documents,
      versions: files.flatMap((file) => file.version ? [file.version] : []),
      templates,
      checklists,
      activities,
      notifications: [],
      settings: defaultSettings(stamp)
    },
    files
  };
}

// src/server/checksum.ts
import { createHash as createHash2 } from "node:crypto";
var SHA256_HEX = /^[a-f0-9]{64}$/;
function sha256Hex(bytes) {
  return createHash2("sha256").update(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)).digest("hex");
}
function isSha256Hex(value) {
  return typeof value === "string" && SHA256_HEX.test(value);
}

// src/server/backup-archive.ts
var BACKUP_PREFIX = "backups/";
var MANIFEST_NAME = "manifest.json";
function backupPrefix(id2) {
  const safe = id2.replace(/[^a-zA-Z0-9_-]/g, "");
  return `${BACKUP_PREFIX}${safe}/`;
}
function manifestPath(id2) {
  return `${backupPrefix(id2)}${MANIFEST_NAME}`;
}
function archivedFilePath(id2, sha256) {
  return `${backupPrefix(id2)}files/${sha256}.bin`;
}
function canonicalJson(value) {
  const normalize = (input) => {
    if (Array.isArray(input)) return input.map(normalize);
    if (input && typeof input === "object") {
      const entries = Object.entries(input).sort(([left], [right]) => left.localeCompare(right));
      return Object.fromEntries(entries.map(([key, entry]) => [key, normalize(entry)]));
    }
    return input;
  };
  return JSON.stringify(normalize(value));
}
function manifestChecksum(manifest) {
  const copy = { ...manifest };
  delete copy.checksumSha256;
  return sha256Hex(new TextEncoder().encode(canonicalJson(copy)));
}
function buildManifest(input) {
  const manifest = {
    format: "sky-vault-backup",
    version: 2,
    backupId: input.backupId,
    reason: input.reason,
    createdAt: input.createdAt,
    expiresAt: input.expiresAt,
    includeBytes: true,
    checksumAlgorithm: "sha256",
    files: input.files,
    documents: input.documents,
    versions: input.versions,
    snapshot: input.snapshot
  };
  return { ...manifest, checksumSha256: manifestChecksum(manifest) };
}
function readManifest(bytes) {
  let parsed;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Error("The backup manifest is not valid JSON.");
  }
  if (!parsed || parsed.format !== "sky-vault-backup" || parsed.version !== 2 || !parsed.snapshot?.settings) {
    throw new Error("The backup manifest format is not supported.");
  }
  if (!Array.isArray(parsed.files) || !Array.isArray(parsed.documents) || !Array.isArray(parsed.versions)) {
    throw new Error("The backup manifest is missing file entries.");
  }
  if (!isSha256Hex(parsed.checksumSha256)) throw new Error("The backup manifest checksum is missing.");
  if (manifestChecksum(parsed) !== parsed.checksumSha256) throw new Error("The backup manifest checksum did not match its contents.");
  return parsed;
}
function canonicalPath(input) {
  const version = Number.isInteger(input.objectVersion) && Number(input.objectVersion) > 0 ? Number(input.objectVersion) : 1;
  return PENDING_UPLOAD_PREFIX + buildObjectPath({
    subjectCode: input.subjectCode,
    workItemId: input.workItemId,
    category: input.category,
    documentId: input.documentId,
    fileName: `${input.documentId}-v${version}-${input.fileName}`
  });
}
function canonicalDocumentPath(record, subjectCode) {
  return canonicalPath({
    subjectCode,
    workItemId: record.workItemId,
    category: record.category,
    documentId: record.id,
    fileName: record.originalName,
    objectVersion: record.version
  });
}
function canonicalVersionPath(record, subjectCode) {
  return canonicalPath({
    subjectCode,
    workItemId: record.workItemId,
    category: record.category ?? "other",
    documentId: record.documentId,
    fileName: record.originalName,
    objectVersion: record.objectVersion ?? record.version + 1
  });
}
function objectVersionFromPath(path, documentId, fallback) {
  const fileName = path.split("/").pop() ?? "";
  const prefix = `${documentId}-v`;
  if (!fileName.startsWith(prefix)) return fallback;
  const match = /^(\d+)-/.exec(fileName.slice(prefix.length));
  const parsed = match ? Number(match[1]) : NaN;
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

// src/server/backup-policy.ts
function analyzeBackupPolicy(config, found, metadata, checkedAt) {
  const findings = [];
  const add = (code, level, message) => findings.push({ code, level, message });
  if (!found || !metadata) {
    add("BUCKET_MISSING", "error", `Bucket ${config.bucket || "(unconfigured)"} is missing or inaccessible.`);
    return { bucket: config.bucket, checkedAt, found, ok: false, versioningRequired: config.backupVersioningRequired, backupRetentionDays: config.backupRetentionDays, findings, metadata };
  }
  if (config.cloudProvider === "supabase") {
    if (metadata.publicAccessPrevention !== "enforced") {
      add("PUBLIC_BUCKET", "error", "Supabase Storage bucket must be private.");
    }
    add("SUPABASE_STORAGE", "info", "Private Supabase Storage bucket connected; backups remain server-side.");
    return {
      bucket: config.bucket,
      checkedAt,
      found,
      ok: !findings.some((finding) => finding.level === "error"),
      versioningRequired: false,
      backupRetentionDays: config.backupRetentionDays,
      findings,
      metadata
    };
  }
  if (!metadata.versioningEnabled) {
    add("VERSIONING_DISABLED", config.backupVersioningRequired ? "error" : "warning", "Bucket versioning is disabled; deleted or overwritten archive objects cannot be recovered.");
  }
  if (metadata.noncurrentVersionTtlDays === null) {
    add("NONCURRENT_LIFECYCLE_MISSING", "warning", "No noncurrent-version deletion lifecycle was found; old archive generations accumulate once versioning is enabled.");
  }
  if (metadata.retentionPolicy) {
    if (metadata.retentionPolicy.retentionDays > config.backupRetentionDays) {
      add(
        "RETENTION_POLICY_EXCEEDS_BACKUP_RETENTION",
        metadata.retentionPolicy.isLocked ? "error" : "warning",
        `Bucket retention (${metadata.retentionPolicy.retentionDays.toFixed(1)} days) exceeds BACKUP_RETENTION_DAYS (${config.backupRetentionDays}); archive cleanup may be blocked.`
      );
    }
    if (metadata.retentionPolicy.isLocked) {
      add("RETENTION_POLICY_LOCKED", "error", "The bucket retention policy is locked and cannot be shortened by the application.");
    }
  }
  if (metadata.publicAccessPrevention !== "enforced") {
    add("PUBLIC_ACCESS_PREVENTION_MISSING", "error", "Public access prevention is not enforced on the bucket.");
  }
  if (!metadata.uniformBucketLevelAccess) {
    add("UNIFORM_BUCKET_ACCESS_MISSING", "error", "Uniform bucket-level access is not enabled.");
  }
  if (metadata.location && metadata.location.toLowerCase() !== config.region.toLowerCase()) {
    add("REGION_MISMATCH", "warning", `Bucket location ${metadata.location} differs from GCP_REGION ${config.region}.`);
  }
  if (metadata.storageClass && metadata.storageClass !== "STANDARD") {
    add("STORAGE_CLASS_UNEXPECTED", "warning", `Bucket storage class ${metadata.storageClass} may increase backup restore latency or retrieval cost.`);
  }
  if (metadata.softDeleteRetentionSeconds && metadata.softDeleteRetentionSeconds > 0) {
    add("SOFT_DELETE_ENABLED", "warning", "Soft delete is enabled; deleted archive objects remain recoverable until its retention window ends.");
  }
  return {
    bucket: config.bucket,
    checkedAt,
    found,
    ok: !findings.some((finding) => finding.level === "error"),
    versioningRequired: config.backupVersioningRequired,
    backupRetentionDays: config.backupRetentionDays,
    findings,
    metadata
  };
}

// src/server/scan.ts
var SignatureScanner = class {
  async scan(input) {
    const checksumSha256 = sha256Hex(input.bytes);
    const inspection = inspectFile(input.fileName, input.mimeType, input.bytes, input.sizeBytes, input.maxBytes);
    if (!inspection.ok) {
      return { ok: false, message: inspection.message, checksumSha256, extension: inspection.extension, mimeType: inspection.mimeType };
    }
    if (input.expectedChecksumSha256 && !isSha256Hex(input.expectedChecksumSha256)) {
      return { ok: false, message: "The declared checksum is not a lowercase SHA-256 hash.", checksumSha256, extension: inspection.extension, mimeType: inspection.mimeType };
    }
    if (input.expectedChecksumSha256 && input.expectedChecksumSha256 !== checksumSha256) {
      return { ok: false, message: "The file checksum did not match the declared checksum.", checksumSha256, extension: inspection.extension, mimeType: inspection.mimeType };
    }
    return { ok: true, message: inspection.message, checksumSha256, extension: inspection.extension, mimeType: inspection.mimeType };
  }
};

// src/server/service.ts
var C = {
  subjects: "subjects",
  workItems: "workItems",
  tasks: "tasks",
  members: "teamMembers",
  documents: "documents",
  versions: "documentVersions",
  templates: "templates",
  activities: "activities",
  notifications: "notifications",
  checklists: "checklists",
  settings: "settings"
};
var B = {
  backups: "workspaceBackups"
};
function splitPatch(patch) {
  const { expectedUpdatedAt, ...rest } = patch;
  return { patch: rest, expectedUpdatedAt };
}
var SENSITIVE_FIELD = /(secret|token|password|credential|private|authorization|invite|signature|headerBase64)/i;
function safeFields(value, depth = 0) {
  if (!value || typeof value !== "object" || Array.isArray(value) || depth > 2) return {};
  const output = {};
  for (const [key, entry] of Object.entries(value)) {
    if (SENSITIVE_FIELD.test(key) || entry === void 0) continue;
    if (typeof entry === "string") output[key] = entry.slice(0, 300);
    else if (typeof entry === "number" || typeof entry === "boolean" || entry === null) output[key] = entry;
    else if (Array.isArray(entry)) output[key] = entry.slice(0, 20).map((item) => typeof item === "object" && item !== null ? safeFields(item, depth + 1) : item);
    else output[key] = safeFields(entry, depth + 1);
  }
  return output;
}
function assertUnchanged(current, expectedUpdatedAt, submitted, path = "") {
  if (expectedUpdatedAt !== void 0 && expectedUpdatedAt !== current.updatedAt) {
    throw new ApiError(409, "CONFLICT", "This record changed since you opened it. Reload and try again.", {
      expectedUpdatedAt,
      currentUpdatedAt: current.updatedAt,
      current: safeFields(current),
      submitted: safeFields(submitted),
      path
    });
  }
}
function parse(schema, value) {
  try {
    return schema.parse(value);
  } catch (error) {
    if (error instanceof ZodError) {
      const issue = error.issues[0];
      throw new ApiError(400, "VALIDATION_ERROR", issue ? `${issue.path.join(".") || "input"}: ${issue.message}` : "Please review the submitted information.", error.issues);
    }
    throw error;
  }
}
function decodeHeader(value) {
  if (!value) return new Uint8Array();
  return new Uint8Array(Buffer.from(value, "base64"));
}
var WorkspaceService = class {
  constructor(store, objects, config, audit, scanner) {
    this.store = store;
    this.objects = objects;
    this.config = config;
    this.audit = audit;
    this.scanner = scanner ?? new SignatureScanner();
  }
  store;
  objects;
  config;
  audit;
  scanner;
  activeRestores = /* @__PURE__ */ new Set();
  now() {
    return (/* @__PURE__ */ new Date()).toISOString();
  }
  get cloudStorage() {
    return this.objects.kind !== "memory";
  }
  get storageMode() {
    return this.objects.kind === "supabase" ? "supabase" : this.objects.kind === "gcs" ? "gcs" : "indexeddb";
  }
  async scan(input) {
    const result = await this.scanner.scan(input);
    if (!result.ok) throw new ApiError(400, "FILE_REJECTED", result.message);
    return result;
  }
  async rejectPending(document, path, message) {
    if (path) await this.objects.delete(path).catch(() => void 0);
    const wasReplace = document.status === "ready";
    await this.store.save(C.documents, {
      ...document,
      status: wasReplace ? "ready" : "failed",
      pendingPath: null,
      pendingOriginalName: null,
      pendingMimeType: null,
      pendingSizeBytes: null,
      pendingChecksumSha256: null,
      updatedAt: this.now()
    }).catch(() => void 0);
    throw new ApiError(400, "FILE_REJECTED", message);
  }
  async actor(input) {
    const principal = principalFromInput(input);
    if (principal?.memberId) {
      return {
        actorMemberId: principal.memberId,
        actorDisplayName: principal.label,
        identityVerified: true,
        actorRole: principal.role
      };
    }
    const parsed = parse(ActorSchema, input ?? {});
    const context = { memberId: parsed.memberId ?? null, displayName: parsed.displayName ?? "" };
    if (context.memberId) {
      const member = await this.store.get(C.members, context.memberId);
      if (!member || member.isDeleted) throw new ApiError(400, "VALIDATION_ERROR", "Choose a current teammate.");
      return actorFrom(context, member.name);
    }
    return actorFrom(context);
  }
  async log(activity) {
    await this.store.save(C.activities, activity);
  }
  async snapshot() {
    const [subjects, workItems, tasks, members, documents, versions, templates, checklists, activities, notifications, settingsRow] = await Promise.all([
      this.store.list(C.subjects),
      this.store.list(C.workItems),
      this.store.list(C.tasks),
      this.store.list(C.members),
      this.store.list(C.documents),
      this.store.list(C.versions),
      this.store.list(C.templates),
      this.store.list(C.checklists),
      this.store.list(C.activities),
      this.store.list(C.notifications),
      this.store.get(C.settings, "workspace")
    ]);
    return {
      subjects,
      workItems,
      tasks,
      members,
      documents,
      versions,
      templates,
      checklists,
      activities,
      notifications,
      settings: settingsRow ?? defaultSettings(this.now())
    };
  }
  async settings() {
    return (await this.snapshot()).settings;
  }
  async updateSettings(input) {
    const { patch, expectedUpdatedAt } = splitPatch(parse(SettingsPatchSchema, input));
    const current = await this.settings();
    assertUnchanged(current, expectedUpdatedAt, patch, "/api/settings");
    if (patch.maxFileSizeMb && patch.maxFileSizeMb > this.config.maxFileSizeMb) {
      throw new ApiError(400, "VALIDATION_ERROR", `The server cap is ${this.config.maxFileSizeMb} MB.`);
    }
    const next = { ...current, ...patch, id: "workspace", timezone: "Asia/Kolkata", updatedAt: this.now() };
    return this.store.save(C.settings, next);
  }
  async listSubjects() {
    return (await this.store.list(C.subjects)).filter((subject) => !subject.isDeleted).sort((a, b) => a.name.localeCompare(b.name));
  }
  async getSubject(id2) {
    const subject = await this.store.get(C.subjects, id2);
    if (!subject || subject.isDeleted) throw new ApiError(404, "NOT_FOUND", "Subject not found.");
    return subject;
  }
  async createSubject(input, actorInput) {
    const data = parse(SubjectInputSchema, input);
    const subject = newSubject(data, this.now());
    await this.store.save(C.subjects, subject);
    const actor = await this.actor(actorInput);
    await this.log(makeActivity({
      eventType: "subject_created",
      description: `Added subject ${subject.name}.`,
      actor: { memberId: actor.actorMemberId, displayName: actor.actorDisplayName, identityVerified: actor.identityVerified, actorRole: actor.actorRole },
      actorName: actor.actorDisplayName,
      relatedEntityType: "subject",
      relatedEntityId: subject.id,
      relatedSubjectId: subject.id,
      now: this.now()
    }));
    return subject;
  }
  async updateSubject(id2, input) {
    const current = await this.getSubject(id2);
    const { patch, expectedUpdatedAt } = splitPatch(parse(SubjectPatchSchema, input));
    assertUnchanged(current, expectedUpdatedAt, patch, "/api/subjects/:id");
    const next = applyDefined(current, { ...patch, code: patch.code?.toUpperCase(), updatedAt: this.now() });
    return this.store.save(C.subjects, next);
  }
  async deleteSubject(id2) {
    const subject = await this.getSubject(id2);
    const next = { ...subject, isDeleted: true, deletedAt: this.now(), updatedAt: this.now() };
    return this.store.save(C.subjects, next);
  }
  async restoreSubject(id2) {
    const subject = await this.store.get(C.subjects, id2);
    if (!subject) throw new ApiError(404, "NOT_FOUND", "Subject not found.");
    return this.store.save(C.subjects, { ...subject, isDeleted: false, deletedAt: null, updatedAt: this.now() });
  }
  async listWorkItems(query) {
    const snap = await this.snapshot();
    const today = zonedDateKey(/* @__PURE__ */ new Date(), snap.settings.timezone);
    let items = snap.workItems.filter((item) => query.deleted === "true" ? item.isDeleted : !item.isDeleted);
    if (query.archived === "true") items = items.filter((item) => item.isArchived || TERMINAL_STATUSES.has(item.status));
    else if (query.archived !== "all") items = items.filter((item) => !item.isArchived);
    if (query.type) items = items.filter((item) => item.type === query.type);
    if (query.subjectId) items = items.filter((item) => item.subjectId === query.subjectId);
    if (query.status) items = items.filter((item) => item.status === query.status);
    if (query.priority) items = items.filter((item) => item.priority === query.priority);
    if (query.q) {
      const q = query.q.toLowerCase();
      items = items.filter((item) => `${item.title} ${item.description} ${item.tags.join(" ")}`.toLowerCase().includes(q));
    }
    if (query.pending === "1") items = items.filter((item) => !TERMINAL_STATUSES.has(item.status));
    if (query.active === "1") items = items.filter((item) => item.type === "project" && !TERMINAL_STATUSES.has(item.status));
    if (query.due) {
      items = items.filter((item) => {
        const bucket = classifyDeadline(item.dueDate, item.status, today, TERMINAL_STATUSES);
        if (query.due === "today") return bucket === "today";
        if (query.due === "three") return bucket === "three";
        if (query.due === "seven") return bucket === "seven" || bucket === "three" || bucket === "today";
        if (query.due === "overdue") return bucket === "overdue";
        if (query.due === "completed") return bucket === "completed";
        return true;
      });
    }
    items.sort((a, b) => (a.dueDate ?? "9999").localeCompare(b.dueDate ?? "9999") || b.updatedAt.localeCompare(a.updatedAt));
    return pageItems(items, Number(query.page ?? 1), Number(query.pageSize ?? 50));
  }
  async getWorkItem(id2) {
    const item = await this.store.get(C.workItems, id2);
    if (!item || item.isDeleted) throw new ApiError(404, "NOT_FOUND", "Academic work not found.");
    return item;
  }
  async createWorkItem(input, actorInput) {
    const data = parse(WorkItemInputSchema, input);
    await this.getSubject(data.subjectId);
    await this.assertMembers(data.teamMemberIds ?? [], data.projectLeadId ?? null);
    const item = newWorkItem(data, this.now());
    await this.store.save(C.workItems, item);
    const actor = await this.actor(actorInput);
    await this.log(makeActivity({
      eventType: item.type === "project" ? "project_created" : "project_created",
      description: `Created ${item.type} \u201C${item.title}\u201D.`,
      actor: { memberId: actor.actorMemberId, displayName: actor.actorDisplayName, identityVerified: actor.identityVerified, actorRole: actor.actorRole },
      actorName: actor.actorDisplayName,
      relatedEntityType: "work_item",
      relatedEntityId: item.id,
      relatedSubjectId: item.subjectId,
      now: this.now()
    }));
    return item;
  }
  async updateWorkItem(id2, input, actorInput) {
    const current = await this.getWorkItem(id2);
    const { patch, expectedUpdatedAt } = splitPatch(parse(WorkItemPatchSchema, input));
    assertUnchanged(current, expectedUpdatedAt, patch, "/api/work-items/:id");
    if (patch.subjectId) await this.getSubject(patch.subjectId);
    if (patch.teamMemberIds || patch.projectLeadId) await this.assertMembers(patch.teamMemberIds ?? current.teamMemberIds, patch.projectLeadId === void 0 ? current.projectLeadId : patch.projectLeadId);
    const next = applyDefined(current, { ...patch, updatedAt: this.now() });
    if (patch.milestones) {
      next.milestones = patch.milestones.map((milestone) => ({
        id: milestone.id ?? createId("ms"),
        title: milestone.title,
        date: milestone.date,
        done: milestone.done ?? false
      }));
    }
    if (patch.status && (patch.status === "completed" || patch.status === "submitted") && !next.completedAt) next.completedAt = this.now();
    if (patch.status && patch.status !== "completed" && patch.status !== "submitted") next.completedAt = null;
    await this.store.save(C.workItems, next);
    const actor = await this.actor(actorInput);
    const base = { actor: { memberId: actor.actorMemberId, displayName: actor.actorDisplayName, identityVerified: actor.identityVerified, actorRole: actor.actorRole }, actorName: actor.actorDisplayName, relatedEntityType: "work_item", relatedEntityId: id2, relatedSubjectId: next.subjectId, now: this.now() };
    if (patch.status && patch.status !== current.status) {
      await this.log(makeActivity({
        ...base,
        eventType: patch.status === "submitted" ? "assignment_submitted" : "status_updated",
        description: `Updated \u201C${next.title}\u201D to ${patch.status.replaceAll("_", " ")}.`
      }));
    } else if (patch.dueDate && patch.dueDate !== current.dueDate) {
      await this.log(makeActivity({ ...base, eventType: "deadline_changed", description: `Changed the deadline for \u201C${next.title}\u201D.` }));
    } else {
      await this.log(makeActivity({ ...base, eventType: "project_edited", description: `Edited \u201C${next.title}\u201D.` }));
    }
    return next;
  }
  async deleteWorkItem(id2) {
    const item = await this.getWorkItem(id2);
    return this.store.save(C.workItems, { ...item, isDeleted: true, deletedAt: this.now(), updatedAt: this.now() });
  }
  async restoreWorkItem(id2) {
    const item = await this.store.get(C.workItems, id2);
    if (!item) throw new ApiError(404, "NOT_FOUND", "Academic work not found.");
    return this.store.save(C.workItems, { ...item, isDeleted: false, deletedAt: null, isArchived: false, archivedAt: null, updatedAt: this.now() });
  }
  async listTasks(workItemId) {
    const tasks = (await this.store.list(C.tasks)).filter((task) => !task.isDeleted && (!workItemId || task.workItemId === workItemId));
    return tasks.sort((a, b) => (a.dueDate ?? "9999").localeCompare(b.dueDate ?? "9999"));
  }
  async createTask(input, actorInput) {
    const data = parse(TaskInputSchema, input);
    const work = await this.getWorkItem(data.workItemId);
    if (data.assignedMemberId) await this.assertMembers([data.assignedMemberId], null);
    const task = newTask(data, this.now());
    await this.store.save(C.tasks, task);
    await this.recalculateProgress(work.id);
    const actor = await this.actor(actorInput);
    await this.log(makeActivity({
      eventType: data.assignedMemberId ? "task_assigned" : "task_created",
      description: `Added task \u201C${task.title}\u201D.`,
      actor: { memberId: actor.actorMemberId, displayName: actor.actorDisplayName, identityVerified: actor.identityVerified, actorRole: actor.actorRole },
      actorName: actor.actorDisplayName,
      relatedEntityType: "task",
      relatedEntityId: task.id,
      relatedSubjectId: work.subjectId,
      now: this.now()
    }));
    return task;
  }
  async updateTask(id2, input, actorInput) {
    const current = await this.store.get(C.tasks, id2);
    if (!current || current.isDeleted) throw new ApiError(404, "NOT_FOUND", "Task not found.");
    const { patch, expectedUpdatedAt } = splitPatch(parse(TaskPatchSchema, input));
    assertUnchanged(current, expectedUpdatedAt, patch, "/api/tasks/:id");
    if (patch.assignedMemberId) await this.assertMembers([patch.assignedMemberId], null);
    const next = applyDefined(current, { ...patch, updatedAt: this.now() });
    if (patch.status === "done") next.completedAt = current.completedAt ?? this.now();
    if (patch.status && patch.status !== "done") next.completedAt = null;
    await this.store.save(C.tasks, next);
    await this.recalculateProgress(next.workItemId);
    if (patch.status && patch.status !== current.status) {
      const work = await this.getWorkItem(next.workItemId);
      const actor = await this.actor(actorInput);
      await this.log(makeActivity({
        eventType: "status_updated",
        description: `Updated task \u201C${next.title}\u201D to ${next.status.replaceAll("_", " ")}.`,
        actor: { memberId: actor.actorMemberId, displayName: actor.actorDisplayName, identityVerified: actor.identityVerified, actorRole: actor.actorRole },
        actorName: actor.actorDisplayName,
        relatedEntityType: "task",
        relatedEntityId: id2,
        relatedSubjectId: work.subjectId,
        now: this.now()
      }));
    }
    return next;
  }
  async deleteTask(id2) {
    const task = await this.store.get(C.tasks, id2);
    if (!task || task.isDeleted) throw new ApiError(404, "NOT_FOUND", "Task not found.");
    const saved = await this.store.save(C.tasks, { ...task, isDeleted: true, deletedAt: this.now(), updatedAt: this.now() });
    await this.recalculateProgress(task.workItemId);
    return saved;
  }
  async listMembers() {
    return (await this.store.list(C.members)).filter((member) => !member.isDeleted).sort((a, b) => a.name.localeCompare(b.name));
  }
  async getMember(id2) {
    const member = await this.store.get(C.members, id2);
    if (!member || member.isDeleted) throw new ApiError(404, "NOT_FOUND", "Teammate not found.");
    return member;
  }
  async createMember(input, actorInput) {
    const data = parse(MemberInputSchema, input);
    const member = newMember(data, this.now());
    await this.store.save(C.members, member);
    const actor = await this.actor(actorInput);
    await this.log(makeActivity({
      eventType: "teammate_added",
      description: `Added teammate ${member.name}.`,
      actor: { memberId: actor.actorMemberId, displayName: actor.actorDisplayName, identityVerified: actor.identityVerified, actorRole: actor.actorRole },
      actorName: actor.actorDisplayName,
      relatedEntityType: "member",
      relatedEntityId: member.id,
      now: this.now()
    }));
    return member;
  }
  async updateMember(id2, input) {
    const current = await this.getMember(id2);
    const { patch, expectedUpdatedAt } = splitPatch(parse(MemberPatchSchema, input));
    assertUnchanged(current, expectedUpdatedAt, patch, "/api/team-members/:id");
    return this.store.save(C.members, applyDefined(current, { ...patch, updatedAt: this.now() }));
  }
  async deleteMember(id2, reassignTo, actorInput) {
    const member = await this.getMember(id2);
    const tasks = (await this.store.list(C.tasks)).filter((task) => !task.isDeleted && task.assignedMemberId === id2);
    const leading = (await this.store.list(C.workItems)).filter((item) => !item.isDeleted && (item.projectLeadId === id2 || item.teamMemberIds.includes(id2)));
    if ((tasks.length > 0 || leading.length > 0) && reassignTo === void 0) {
      throw new ApiError(409, "REASSIGN_REQUIRED", "This teammate still has work. Reassign it or confirm removal.");
    }
    if (reassignTo) await this.getMember(reassignTo);
    for (const task of tasks) {
      await this.store.save(C.tasks, { ...task, assignedMemberId: reassignTo ?? null, updatedAt: this.now() });
    }
    for (const item of leading) {
      await this.store.save(C.workItems, {
        ...item,
        projectLeadId: item.projectLeadId === id2 ? reassignTo ?? null : item.projectLeadId,
        teamMemberIds: item.teamMemberIds.filter((memberId) => memberId !== id2),
        updatedAt: this.now()
      });
    }
    const actor = await this.actor(actorInput);
    await this.log(makeActivity({
      eventType: "teammate_removed",
      description: `Removed teammate ${member.name}.`,
      actor: { memberId: actor.actorMemberId, displayName: actor.actorDisplayName, identityVerified: actor.identityVerified, actorRole: actor.actorRole },
      actorName: actor.actorDisplayName,
      relatedEntityType: "member",
      relatedEntityId: id2,
      now: this.now()
    }));
    return this.store.save(C.members, { ...member, isDeleted: true, deletedAt: this.now(), updatedAt: this.now() });
  }
  async restoreMember(id2) {
    const member = await this.store.get(C.members, id2);
    if (!member) throw new ApiError(404, "NOT_FOUND", "Teammate not found.");
    return this.store.save(C.members, { ...member, isDeleted: false, deletedAt: null, updatedAt: this.now() });
  }
  async listDocuments(query) {
    let documents = (await this.store.list(C.documents)).filter((document) => document.status === "ready");
    if (query.deleted === "true") documents = documents.filter((document) => document.isDeleted);
    else documents = documents.filter((document) => !document.isDeleted);
    if (query.archived === "true") documents = documents.filter((document) => document.isArchived);
    else if (query.archived !== "all") documents = documents.filter((document) => !document.isArchived);
    if (query.category) documents = documents.filter((document) => document.category === query.category);
    if (query.subjectId) documents = documents.filter((document) => document.subjectId === query.subjectId);
    if (query.workItemId) documents = documents.filter((document) => document.workItemId === query.workItemId);
    if (query.q) {
      const q = query.q.toLowerCase();
      documents = documents.filter((document) => `${document.displayName} ${document.originalName} ${document.tags.join(" ")}`.toLowerCase().includes(q));
    }
    const sort = query.sort ?? "newest";
    documents.sort((a, b) => {
      if (sort === "name") return a.displayName.localeCompare(b.displayName);
      if (sort === "size") return b.sizeBytes - a.sizeBytes;
      if (sort === "accessed") return (b.lastAccessedAt ?? "").localeCompare(a.lastAccessedAt ?? "");
      return b.createdAt.localeCompare(a.createdAt);
    });
    return pageItems(documents, Number(query.page ?? 1), Number(query.pageSize ?? 24));
  }
  async createUpload(input, actorInput) {
    const data = parse(DocumentMetaSchema, input);
    const settings = await this.settings();
    const maxBytes = Math.min(settings.maxFileSizeMb, this.config.maxFileSizeMb) * 1024 * 1024;
    const header = decodeHeader(data.headerBase64);
    const scan = await this.scan({ fileName: data.originalName, mimeType: data.mimeType ?? "", bytes: header, sizeBytes: data.sizeBytes, maxBytes });
    if (!scan.extension) throw new ApiError(400, "FILE_REJECTED", "The file type could not be determined.");
    if (data.subjectId) await this.getSubject(data.subjectId);
    if (data.workItemId) await this.getWorkItem(data.workItemId);
    const subject = data.subjectId ? await this.store.get(C.subjects, data.subjectId) : null;
    const actor = await this.actor(actorInput);
    const document = newDocument({
      ...data,
      mimeType: scan.mimeType,
      path: "pending",
      storageMode: this.storageMode,
      actor: { memberId: actor.actorMemberId, displayName: actor.actorDisplayName }
    }, this.now());
    const objectPath = PENDING_UPLOAD_PREFIX + buildObjectPath({
      subjectCode: subject?.code,
      workItemId: data.workItemId,
      category: data.category,
      documentId: document.id,
      fileName: `${document.id}-v1-${data.originalName}`
    });
    document.storageObjectPath = objectPath;
    document.pendingPath = objectPath;
    document.storageMode = this.storageMode;
    await this.store.save(C.documents, document);
    const uploadUrl = await this.objects.createUploadUrl(document.storageObjectPath, scan.mimeType, this.config.uploadExpirySeconds);
    const usage = await this.usageBytes();
    return {
      document,
      uploadUrl,
      warning: usage + data.sizeBytes > settings.storageSoftLimitMb * 1024 * 1024 ? "This upload crosses the workspace storage soft limit." : null
    };
  }
  async completeUpload(id2, actorInput) {
    const document = await this.store.get(C.documents, id2);
    if (!document) throw new ApiError(404, "NOT_FOUND", "Document not found.");
    const path = document.pendingPath || document.storageObjectPath;
    const stat = await this.objects.stat(path);
    if (!stat) {
      await this.store.save(C.documents, { ...document, status: "failed", updatedAt: this.now() });
      throw new ApiError(400, "UPLOAD_INCOMPLETE", "The stored object was not found. Upload the file, then confirm it.");
    }
    if (stat.size !== document.pendingSizeBytes) {
      await this.rejectPending(document, path, "Uploaded size did not match the declared size.");
    }
    const bytes = await this.objects.read(path);
    if (!bytes) return this.rejectPending(document, path, "The stored object could not be read.");
    const settings = await this.settings();
    const maxBytes = Math.min(settings.maxFileSizeMb, this.config.maxFileSizeMb) * 1024 * 1024;
    const fileName = document.pendingOriginalName || document.originalName;
    let scan;
    try {
      scan = await this.scan({
        fileName,
        mimeType: document.pendingMimeType || stat.contentType,
        bytes,
        sizeBytes: stat.size,
        maxBytes,
        expectedChecksumSha256: document.pendingChecksumSha256 ?? null
      });
    } catch (error) {
      const message = error instanceof ApiError ? error.message : "The uploaded file failed validation.";
      return this.rejectPending(document, path, message);
    }
    const wasReplace = document.status === "ready" && document.pendingPath && document.pendingPath !== document.storageObjectPath;
    let versions = await this.versionsFor(id2);
    if (wasReplace) {
      const version = {
        id: createId("ver"),
        documentId: id2,
        version: document.version,
        storageObjectPath: document.storageObjectPath,
        sizeBytes: document.sizeBytes,
        mimeType: document.mimeType,
        originalName: document.originalName,
        checksumSha256: document.checksumSha256 ?? null,
        category: document.category,
        subjectId: document.subjectId,
        workItemId: document.workItemId,
        objectVersion: objectVersionFromPath(document.storageObjectPath, id2, document.version),
        uploadedByLabel: document.uploadedByLabel,
        createdAt: this.now()
      };
      await this.store.save(C.versions, version);
      versions = [version, ...versions];
    }
    const actor = await this.actor(actorInput);
    const ready = {
      ...document,
      status: "ready",
      storageObjectPath: path,
      originalName: fileName,
      mimeType: scan.mimeType,
      sizeBytes: stat.size,
      version: wasReplace ? document.version + 1 : document.version,
      checksumSha256: scan.checksumSha256,
      pendingChecksumSha256: null,
      uploadedByLabel: actor.actorDisplayName,
      uploadedByMemberId: actor.actorMemberId,
      pendingPath: null,
      pendingOriginalName: null,
      pendingMimeType: null,
      pendingSizeBytes: null,
      updatedAt: this.now()
    };
    try {
      await this.store.save(C.documents, ready);
    } catch (error) {
      await this.objects.delete(path);
      if (wasReplace) {
        const savedVersion = versions.find((version) => version.storageObjectPath === document.storageObjectPath);
        if (savedVersion) await this.store.remove(C.versions, savedVersion.id);
        try {
          await this.store.save(C.documents, { ...document, pendingPath: null, pendingOriginalName: null, pendingMimeType: null, pendingSizeBytes: null, pendingChecksumSha256: null, updatedAt: this.now() });
        } catch {
        }
      } else {
        try {
          await this.store.remove(C.documents, id2);
        } catch {
        }
      }
      throw error;
    }
    await this.trimVersions(versions);
    await this.log(makeActivity({
      eventType: wasReplace ? "document_replaced" : "document_uploaded",
      description: `${wasReplace ? "Replaced" : "Uploaded"} \u201C${ready.displayName}\u201D.`,
      actor: { memberId: actor.actorMemberId, displayName: actor.actorDisplayName, identityVerified: actor.identityVerified, actorRole: actor.actorRole },
      actorName: actor.actorDisplayName,
      relatedEntityType: "document",
      relatedEntityId: id2,
      relatedSubjectId: ready.subjectId,
      now: this.now()
    }));
    return ready;
  }
  async replaceUpload(id2, input) {
    const current = await this.readyDocument(id2);
    const replacement = parse(DocumentMetaSchema, input);
    const data = parse(DocumentMetaSchema, { ...replacement, displayName: current.displayName, category: current.category, subjectId: current.subjectId, workItemId: current.workItemId });
    const settings = await this.settings();
    const maxBytes = Math.min(settings.maxFileSizeMb, this.config.maxFileSizeMb) * 1024 * 1024;
    const header = decodeHeader(data.headerBase64);
    const scan = await this.scan({ fileName: data.originalName, mimeType: data.mimeType ?? "", bytes: header, sizeBytes: data.sizeBytes, maxBytes });
    const subject = current.subjectId ? await this.store.get(C.subjects, current.subjectId) : null;
    const path = PENDING_UPLOAD_PREFIX + buildObjectPath({
      subjectCode: subject?.code,
      workItemId: current.workItemId,
      category: current.category,
      documentId: current.id,
      fileName: `${current.id}-v${current.version + 1}-${data.originalName}`
    });
    const pending = {
      ...current,
      pendingPath: path,
      pendingOriginalName: data.originalName,
      pendingMimeType: scan.mimeType,
      pendingSizeBytes: data.sizeBytes,
      pendingChecksumSha256: data.checksumSha256 ?? null,
      updatedAt: this.now()
    };
    await this.store.save(C.documents, pending);
    const uploadUrl = await this.objects.createUploadUrl(path, scan.mimeType, this.config.uploadExpirySeconds);
    return { document: pending, uploadUrl };
  }
  async download(id2, disposition, versionId) {
    const document = await this.readyDocument(id2);
    let path = document.storageObjectPath;
    let fileName = document.originalName;
    if (versionId) {
      const version = (await this.versionsFor(id2)).find((item) => item.id === versionId);
      if (!version) throw new ApiError(404, "NOT_FOUND", "Version not found.");
      path = version.storageObjectPath;
      fileName = version.originalName;
    } else {
      await this.store.save(C.documents, { ...document, lastAccessedAt: this.now() });
    }
    const url = await this.objects.createDownloadUrl(path, fileName, disposition, this.config.downloadExpirySeconds);
    return { url, fileName, expiresInSeconds: this.config.downloadExpirySeconds };
  }
  async updateDocument(id2, input) {
    const document = await this.readyDocument(id2);
    const { patch, expectedUpdatedAt } = splitPatch(parse(DocumentPatchSchema, input));
    assertUnchanged(document, expectedUpdatedAt, patch, "/api/documents/:id");
    if (patch.displayName !== void 0 && !patch.displayName.trim()) throw new ApiError(400, "VALIDATION_ERROR", "A document needs a name.");
    const next = {
      ...document,
      displayName: patch.displayName?.trim() || document.displayName,
      description: patch.description ?? document.description,
      tags: patch.tags ?? document.tags,
      subjectId: patch.subjectId === void 0 ? document.subjectId : patch.subjectId,
      workItemId: patch.workItemId === void 0 ? document.workItemId : patch.workItemId,
      isArchived: patch.isArchived ?? document.isArchived,
      archivedAt: patch.isArchived ? document.archivedAt ?? this.now() : patch.isArchived === false ? null : document.archivedAt,
      updatedAt: this.now()
    };
    return this.store.save(C.documents, next);
  }
  async deleteDocument(id2, actorInput, purge = false) {
    const document = await this.store.get(C.documents, id2);
    if (!document) throw new ApiError(404, "NOT_FOUND", "Document not found.");
    if (purge) {
      await this.objects.delete(document.storageObjectPath);
      if (document.pendingPath) await this.objects.delete(document.pendingPath);
      for (const version of await this.versionsFor(id2)) {
        await this.objects.delete(version.storageObjectPath);
        await this.store.remove(C.versions, version.id);
      }
      await this.store.remove(C.documents, id2);
      return { id: id2, purged: true };
    }
    const actor = await this.actor(actorInput);
    await this.log(makeActivity({
      eventType: "document_deleted",
      description: `Moved \u201C${document.displayName}\u201D to trash.`,
      actor: { memberId: actor.actorMemberId, displayName: actor.actorDisplayName, identityVerified: actor.identityVerified, actorRole: actor.actorRole },
      actorName: actor.actorDisplayName,
      relatedEntityType: "document",
      relatedEntityId: id2,
      relatedSubjectId: document.subjectId,
      now: this.now()
    }));
    return this.store.save(C.documents, { ...document, isDeleted: true, deletedAt: this.now(), updatedAt: this.now() });
  }
  async restoreDocument(id2) {
    const document = await this.store.get(C.documents, id2);
    if (!document) throw new ApiError(404, "NOT_FOUND", "Document not found.");
    return this.store.save(C.documents, { ...document, isDeleted: false, deletedAt: null, updatedAt: this.now() });
  }
  async versions(id2) {
    await this.readyDocument(id2);
    return this.versionsFor(id2);
  }
  async restoreVersion(id2, versionId, actorInput) {
    const document = await this.readyDocument(id2);
    const version = (await this.versionsFor(id2)).find((item) => item.id === versionId);
    if (!version) throw new ApiError(404, "NOT_FOUND", "Version not found.");
    const previous = {
      id: createId("ver"),
      documentId: id2,
      version: document.version,
      storageObjectPath: document.storageObjectPath,
      sizeBytes: document.sizeBytes,
      mimeType: document.mimeType,
      originalName: document.originalName,
      checksumSha256: document.checksumSha256 ?? null,
      category: document.category,
      workItemId: document.workItemId,
      objectVersion: objectVersionFromPath(document.storageObjectPath, id2, document.version),
      uploadedByLabel: document.uploadedByLabel,
      createdAt: this.now()
    };
    await this.store.save(C.versions, previous);
    await this.store.remove(C.versions, version.id);
    const actor = await this.actor(actorInput);
    const next = {
      ...document,
      storageObjectPath: version.storageObjectPath,
      sizeBytes: version.sizeBytes,
      mimeType: version.mimeType,
      originalName: version.originalName,
      version: document.version + 1,
      checksumSha256: version.checksumSha256 ?? null,
      uploadedByLabel: actor.actorDisplayName,
      updatedAt: this.now()
    };
    await this.store.save(C.documents, next);
    await this.log(makeActivity({
      eventType: "document_replaced",
      description: `Restored an earlier version of \u201C${document.displayName}\u201D.`,
      actor: { memberId: actor.actorMemberId, displayName: actor.actorDisplayName, identityVerified: actor.identityVerified, actorRole: actor.actorRole },
      actorName: actor.actorDisplayName,
      relatedEntityType: "document",
      relatedEntityId: id2,
      relatedSubjectId: document.subjectId,
      now: this.now()
    }));
    return next;
  }
  async listTemplates() {
    return (await this.store.list(C.templates)).filter((template) => !template.isDeleted).sort((a, b) => a.name.localeCompare(b.name));
  }
  async createTemplate(input, actorInput) {
    const data = parse(TemplateInputSchema, input);
    if (data.subjectId) await this.getSubject(data.subjectId);
    const template = newTemplate(data, this.now());
    await this.store.save(C.templates, template);
    const actor = await this.actor(actorInput);
    await this.log(makeActivity({
      eventType: "template_added",
      description: `Added template \u201C${template.name}\u201D.`,
      actor: { memberId: actor.actorMemberId, displayName: actor.actorDisplayName, identityVerified: actor.identityVerified, actorRole: actor.actorRole },
      actorName: actor.actorDisplayName,
      relatedEntityType: "template",
      relatedEntityId: template.id,
      relatedSubjectId: template.subjectId,
      now: this.now()
    }));
    return template;
  }
  async updateTemplate(id2, input) {
    const current = await this.store.get(C.templates, id2);
    if (!current || current.isDeleted) throw new ApiError(404, "NOT_FOUND", "Template not found.");
    const { patch, expectedUpdatedAt } = splitPatch(parse(TemplatePatchSchema, input));
    assertUnchanged(current, expectedUpdatedAt, patch, "/api/templates/:id");
    const next = applyDefined(current, { ...patch, updatedAt: this.now() });
    if (patch.checklistItems) {
      next.checklistItems = patch.checklistItems.map((item) => ({
        id: item.id ?? createId("item"),
        label: item.label,
        done: item.done ?? false,
        group: item.group ?? ""
      }));
    }
    return this.store.save(C.templates, next);
  }
  async deleteTemplate(id2) {
    const current = await this.store.get(C.templates, id2);
    if (!current || current.isDeleted) throw new ApiError(404, "NOT_FOUND", "Template not found.");
    return this.store.save(C.templates, { ...current, isDeleted: true, deletedAt: this.now(), updatedAt: this.now() });
  }
  async restoreTemplate(id2) {
    const current = await this.store.get(C.templates, id2);
    if (!current) throw new ApiError(404, "NOT_FOUND", "Template not found.");
    return this.store.save(C.templates, { ...current, isDeleted: false, deletedAt: null, updatedAt: this.now() });
  }
  async listChecklists(workItemId) {
    return (await this.store.list(C.checklists)).filter((list) => !list.isDeleted && (!workItemId || list.workItemId === workItemId));
  }
  async createChecklist(input, actorInput) {
    const data = parse(ChecklistInputSchema, input);
    if (data.workItemId) await this.getWorkItem(data.workItemId);
    const checklist = newChecklist(data, this.now());
    await this.store.save(C.checklists, checklist);
    const actor = await this.actor(actorInput);
    await this.log(makeActivity({
      eventType: "checklist_updated",
      description: `Added checklist \u201C${checklist.title}\u201D.`,
      actor: { memberId: actor.actorMemberId, displayName: actor.actorDisplayName, identityVerified: actor.identityVerified, actorRole: actor.actorRole },
      actorName: actor.actorDisplayName,
      relatedEntityType: "checklist",
      relatedEntityId: checklist.id,
      now: this.now()
    }));
    return checklist;
  }
  async updateChecklist(id2, input) {
    const current = await this.store.get(C.checklists, id2);
    if (!current || current.isDeleted) throw new ApiError(404, "NOT_FOUND", "Checklist not found.");
    const { patch, expectedUpdatedAt } = splitPatch(parse(ChecklistPatchSchema, input));
    assertUnchanged(current, expectedUpdatedAt, patch, "/api/checklists/:id");
    const next = applyDefined(current, { ...patch, updatedAt: this.now() });
    if (patch.items) {
      next.items = patch.items.map((item) => ({ id: item.id ?? createId("item"), label: item.label, done: item.done ?? false, group: item.group ?? "" }));
    }
    return this.store.save(C.checklists, next);
  }
  async listActivities(query) {
    let items = await this.store.list(C.activities);
    if (query.type) items = items.filter((item) => item.eventType === query.type);
    if (query.subjectId) items = items.filter((item) => item.relatedSubjectId === query.subjectId);
    if (query.q) {
      const q = query.q.toLowerCase();
      items = items.filter((item) => item.description.toLowerCase().includes(q) || item.actorDisplayName.toLowerCase().includes(q));
    }
    items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return pageItems(items, Number(query.page ?? 1), Number(query.pageSize ?? 40));
  }
  async listNotifications() {
    return (await this.store.list(C.notifications)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  async dismissNotification(dedupeKey, title, body, href) {
    const existing = (await this.store.list(C.notifications)).find((item) => item.dedupeKey === dedupeKey);
    const notification = existing ?? {
      id: createId("note"),
      title,
      body,
      severity: "info",
      href,
      dedupeKey,
      readAt: null,
      createdAt: this.now()
    };
    notification.readAt = this.now();
    return this.store.save(C.notifications, notification);
  }
  async analytics(query) {
    const snapshot = await this.snapshot();
    return buildAnalytics(snapshot, /* @__PURE__ */ new Date(), { subjectId: query.subjectId, from: query.from, to: query.to });
  }
  async search(q) {
    return searchWorkspace(await this.snapshot(), q);
  }
  async exportWorkspace() {
    return buildExport(await this.snapshot(), this.now());
  }
  async archiveBytes(snapshot, id2, createdAt, expiresAt, reason) {
    const settings = await this.settings();
    const maxBytes = Math.min(settings.maxFileSizeMb, this.config.maxFileSizeMb) * 1024 * 1024;
    const codeById = new Map((snapshot.subjects ?? []).map((subject) => [subject.id, subject.code]));
    const files = [];
    const documents = [];
    const versions = [];
    const bytesBySha = /* @__PURE__ */ new Map();
    const register = async (fileName, mimeType, path, expectedChecksumSha256) => {
      const bytes = await this.objects.read(path);
      if (!bytes) throw new ApiError(400, "BACKUP_PREFLIGHT_FAILED", `Backup preflight could not read ${fileName}.`);
      let result;
      try {
        result = await this.scan({
          fileName,
          mimeType,
          bytes,
          sizeBytes: bytes.byteLength,
          maxBytes,
          expectedChecksumSha256: expectedChecksumSha256 ?? null
        });
      } catch (error) {
        const message = error instanceof ApiError ? error.message : "The file failed signature validation.";
        throw new ApiError(400, "BACKUP_PREFLIGHT_FAILED", `Backup preflight rejected ${fileName}: ${message}`);
      }
      const sha256 = result.checksumSha256;
      if (!bytesBySha.has(sha256)) {
        bytesBySha.set(sha256, bytes);
        files.push({ sha256, sizeBytes: bytes.byteLength, mimeType: result.mimeType, originalName: fileName });
      }
      return { sha256, sizeBytes: bytes.byteLength };
    };
    for (const document of snapshot.documents ?? []) {
      if (document.status !== "ready") continue;
      const archive = await register(document.originalName, document.mimeType, document.storageObjectPath, document.checksumSha256);
      documents.push({
        record: {
          ...document,
          storageObjectPath: canonicalDocumentPath(document, codeById.get(document.subjectId ?? "") ?? null),
          sizeBytes: archive.sizeBytes,
          checksumSha256: archive.sha256,
          pendingChecksumSha256: null
        },
        sha256: archive.sha256,
        objectVersion: document.version
      });
    }
    for (const version of snapshot.versions ?? []) {
      const archive = await register(version.originalName, version.mimeType, version.storageObjectPath, version.checksumSha256);
      versions.push({
        record: {
          ...version,
          storageObjectPath: canonicalVersionPath(version, codeById.get(version.subjectId ?? "") ?? null),
          sizeBytes: archive.sizeBytes,
          checksumSha256: archive.sha256
        },
        sha256: archive.sha256,
        objectVersion: objectVersionFromPath(version.storageObjectPath, version.documentId, version.version + 1)
      });
    }
    const manifest = buildManifest({ backupId: id2, reason, createdAt, expiresAt, files, documents, versions, snapshot });
    return { manifest, bytesBySha };
  }
  async createBackup(reason = "manual", options = {}) {
    const id2 = createId("bak");
    const normalizedReason = String(reason).slice(0, 80);
    const createdAt = this.now();
    const expiresAt = new Date(Date.parse(createdAt) + this.config.backupRetentionDays * 864e5).toISOString();
    const includeBytes = options.includeBytes ?? this.config.backupIncludeBytes;
    const snapshot = await this.snapshot();
    if (!includeBytes) {
      const backup = { id: id2, reason: normalizedReason, createdAt, expiresAt, includeBytes: false, snapshot };
      await this.store.save(B.backups, backup);
      return { id: id2, reason: normalizedReason, createdAt, expiresAt, includeBytes: false, fileCount: 0, byteCount: 0 };
    }
    try {
      const { manifest, bytesBySha } = await this.archiveBytes(snapshot, id2, createdAt, expiresAt, normalizedReason);
      for (const file of manifest.files) {
        const bytes = bytesBySha.get(file.sha256);
        if (!bytes) throw new ApiError(400, "BACKUP_PREFLIGHT_FAILED", `Archive bytes missing for ${file.originalName}.`);
        await this.objects.save(archivedFilePath(id2, file.sha256), bytes, file.mimeType);
      }
      await this.objects.save(manifestPath(id2), Buffer.from(canonicalJson(manifest), "utf8"), "application/json");
      const byteCount = manifest.files.reduce((sum, file) => sum + file.sizeBytes, 0);
      const backup = {
        id: id2,
        reason: normalizedReason,
        createdAt,
        expiresAt,
        includeBytes: true,
        archivePrefix: backupPrefix(id2),
        manifestPath: manifestPath(id2),
        checksumSha256: manifest.checksumSha256 ?? null,
        fileCount: manifest.files.length,
        byteCount
      };
      await this.store.save(B.backups, backup);
      return {
        id: id2,
        reason: normalizedReason,
        createdAt,
        expiresAt,
        includeBytes: true,
        archivePrefix: backup.archivePrefix,
        manifestPath: backup.manifestPath,
        checksumSha256: backup.checksumSha256,
        fileCount: manifest.files.length,
        byteCount
      };
    } catch (error) {
      await this.objects.deletePrefix(backupPrefix(id2), { versions: true }).catch(() => void 0);
      await this.store.remove(B.backups, id2).catch(() => void 0);
      throw error;
    }
  }
  async listBackups() {
    const backups = await this.store.list(B.backups);
    return backups.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((backup) => ({
      id: backup.id,
      reason: backup.reason,
      createdAt: backup.createdAt,
      expiresAt: backup.expiresAt,
      includeBytes: backup.includeBytes ?? false,
      fileCount: backup.fileCount ?? 0,
      byteCount: backup.byteCount ?? 0
    }));
  }
  async backupPolicy() {
    try {
      const found = await this.objects.bucketExists();
      const metadata = found ? await this.objects.describeBucket() : null;
      return analyzeBackupPolicy(this.config, found, metadata, this.now());
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const report = analyzeBackupPolicy(this.config, false, null, this.now());
      report.findings.unshift({ code: "BUCKET_METADATA_UNAVAILABLE", level: "error", message: `Bucket metadata could not be read: ${detail}` });
      report.ok = false;
      return report;
    }
  }
  async restoreBackup(id2, options = {}) {
    this.activeRestores.add(id2);
    try {
      const backup = await this.store.get(B.backups, id2);
      if (!backup) throw new ApiError(404, "NOT_FOUND", "Backup not found.");
      if (Date.parse(backup.expiresAt) <= Date.now()) throw new ApiError(410, "BACKUP_EXPIRED", "This backup has expired.");
      if (!backup.manifestPath) {
        if (!backup.snapshot) throw new ApiError(400, "BACKUP_INVALID", "The backup has neither a snapshot nor an archive manifest.");
        if (options.dryRun) {
          return { restored: false, backupId: id2, skippedCloudFiles: 0, verifiedFiles: 0, byteCount: 0, restoredCount: 0, counts: { restored: 0, skippedCloudFiles: 0, verifiedFiles: 0, byteCount: 0 }, dryRun: true };
        }
        await this.createBackup("before_restore");
        const skippedCloudFiles = await this.applySnapshot(backup.snapshot);
        return { restored: true, backupId: id2, skippedCloudFiles, verifiedFiles: 0, byteCount: 0, restoredCount: 0, counts: { restored: 0, skippedCloudFiles, verifiedFiles: 0, byteCount: 0 } };
      }
      const manifestBytes = await this.objects.read(backup.manifestPath);
      if (!manifestBytes) throw new ApiError(404, "NOT_FOUND", "Backup archive manifest not found.");
      let manifest;
      try {
        manifest = readManifest(manifestBytes);
      } catch (error) {
        throw new ApiError(400, "BACKUP_INVALID", error instanceof Error ? error.message : "The backup manifest could not be verified.");
      }
      if (manifest.backupId !== id2 || backup.checksumSha256 && backup.checksumSha256 !== manifest.checksumSha256) {
        throw new ApiError(400, "BACKUP_INVALID", "The backup manifest does not match its metadata pointer.");
      }
      const bytesBySha = /* @__PURE__ */ new Map();
      for (const file of manifest.files) {
        if (!/^[a-f0-9]{64}$/.test(file.sha256)) throw new ApiError(400, "BACKUP_INVALID", "The manifest contains an invalid file checksum.");
        const bytes = await this.objects.read(archivedFilePath(id2, file.sha256));
        if (!bytes) throw new ApiError(400, "BACKUP_INVALID", `Archive bytes missing for ${file.originalName}.`);
        try {
          await this.scan({
            fileName: file.originalName,
            mimeType: file.mimeType,
            bytes,
            sizeBytes: file.sizeBytes,
            maxBytes: this.config.maxFileSizeMb * 1024 * 1024,
            expectedChecksumSha256: file.sha256
          });
        } catch (error) {
          const message = error instanceof ApiError ? error.message : "The file failed validation.";
          throw new ApiError(400, "BACKUP_INVALID", `Archive verification failed for ${file.originalName}: ${message}`);
        }
        bytesBySha.set(file.sha256, bytes);
      }
      const byteCount = manifest.files.reduce((sum, file) => sum + file.sizeBytes, 0);
      const restoredCount = manifest.documents.length + manifest.versions.length;
      if (options.dryRun) {
        return { restored: false, backupId: id2, skippedCloudFiles: 0, verifiedFiles: manifest.files.length, byteCount, restoredCount, counts: { restored: restoredCount, skippedCloudFiles: 0, verifiedFiles: manifest.files.length, byteCount }, dryRun: true };
      }
      const safety = await this.createBackup("before_restore");
      const applied = await this.applyArchive(manifest, bytesBySha);
      return {
        restored: true,
        backupId: id2,
        skippedCloudFiles: 0,
        verifiedFiles: manifest.files.length,
        byteCount,
        restoredCount: applied,
        counts: { restored: applied, skippedCloudFiles: 0, verifiedFiles: manifest.files.length, byteCount },
        safetyBackupId: safety.id
      };
    } finally {
      this.activeRestores.delete(id2);
    }
  }
  async cleanupBackups() {
    const now = Date.now();
    const backups = await this.store.list(B.backups);
    const expired = backups.filter((backup) => Date.parse(backup.expiresAt) <= now && !this.activeRestores.has(backup.id));
    let deletedPrefixes = 0;
    for (const backup of expired) {
      if (backup.archivePrefix) {
        await this.objects.deletePrefix(backup.archivePrefix, { versions: true });
        deletedPrefixes += 1;
      }
      await this.store.remove(B.backups, backup.id);
    }
    return { removed: expired.length, deletedPrefixes };
  }
  async cleanupPendingUploads() {
    const now = this.now();
    const cutoff = new Date(Date.now() - this.config.pendingUploadTtlSeconds * 1e3);
    const documents = await this.store.list(C.documents);
    const versions = await this.store.list(C.versions);
    const preservePaths = /* @__PURE__ */ new Set();
    for (const document of documents) {
      if (document.status === "ready") preservePaths.add(document.storageObjectPath);
      else if (document.status === "pending" && document.pendingPath && Date.parse(document.updatedAt) > cutoff.getTime()) preservePaths.add(document.pendingPath);
    }
    for (const version of versions) preservePaths.add(version.storageObjectPath);
    const stale = documents.filter((document) => document.status === "pending" && Date.parse(document.updatedAt) <= cutoff.getTime());
    const deletedPaths = /* @__PURE__ */ new Set();
    for (const document of stale) {
      await this.store.save(C.documents, {
        ...document,
        status: "failed",
        pendingPath: null,
        pendingOriginalName: null,
        pendingMimeType: null,
        pendingSizeBytes: null,
        pendingChecksumSha256: null,
        updatedAt: now
      });
      for (const path of [document.pendingPath, document.storageObjectPath]) {
        if (path?.startsWith(PENDING_UPLOAD_PREFIX) && !preservePaths.has(path)) {
          await this.objects.delete(path);
          deletedPaths.add(path);
        }
      }
    }
    const storage = await this.objects.cleanupExpiredUploads?.({ now: new Date(now), cutoff, preservePaths }) ?? { deletedPaths: [], expiredTokens: 0 };
    for (const path of storage.deletedPaths) deletedPaths.add(path);
    return {
      markedFailed: stale.length,
      deletedPaths: deletedPaths.size,
      expiredTokens: storage.expiredTokens,
      ttlSeconds: this.config.pendingUploadTtlSeconds,
      cutoff: cutoff.toISOString()
    };
  }
  async maintenanceCleanup() {
    const backups = await this.cleanupBackups();
    const uploads = await this.cleanupPendingUploads();
    const audit = await this.audit?.cleanup();
    return { backups, uploads, ...audit ? { audit } : {} };
  }
  async importWorkspace(body) {
    if (body.confirm !== "REPLACE WORKSPACE") throw new ApiError(400, "CONFIRMATION_REQUIRED", "Type REPLACE WORKSPACE to import over the current records.");
    const snapshot = body.snapshot;
    if (!snapshot?.subjects || !snapshot.workItems || !snapshot.settings) throw new ApiError(400, "VALIDATION_ERROR", "The backup is missing workspace records.");
    await this.createBackup("before_import");
    if (this.cloudStorage) {
      const currentDocuments = await this.store.list(C.documents);
      const currentVersions = await this.store.list(C.versions);
      for (const document of currentDocuments) {
        await this.objects.delete(document.storageObjectPath);
        if (document.pendingPath) await this.objects.delete(document.pendingPath);
      }
      for (const version of currentVersions) await this.objects.delete(version.storageObjectPath);
    }
    const skippedCloudFiles = await this.applySnapshot(snapshot, { canonicalizePaths: true });
    return { imported: true, skippedCloudFiles };
  }
  async seedDemo(actorInput) {
    const bundle = buildSemesterSeed(/* @__PURE__ */ new Date());
    for (const subject of bundle.snapshot.subjects) await this.store.save(C.subjects, subject);
    for (const member of bundle.snapshot.members) await this.store.save(C.members, member);
    for (const item of bundle.snapshot.workItems) await this.store.save(C.workItems, item);
    for (const task of bundle.snapshot.tasks) await this.store.save(C.tasks, task);
    for (const template of bundle.snapshot.templates) await this.store.save(C.templates, template);
    for (const checklist of bundle.snapshot.checklists) await this.store.save(C.checklists, checklist);
    for (const activity of bundle.snapshot.activities) await this.store.save(C.activities, activity);
    for (const file of bundle.files) {
      const document = { ...file.document, storageMode: this.storageMode };
      if (file.version) {
        await this.objects.save(file.version.storageObjectPath, file.bytes, file.version.mimeType);
        await this.store.save(C.versions, file.version);
      } else {
        await this.objects.save(document.storageObjectPath, file.bytes, document.mimeType);
        await this.store.save(C.documents, document);
      }
    }
    if (!await this.store.get(C.settings, "workspace")) await this.store.save(C.settings, bundle.snapshot.settings);
    const actor = await this.actor(actorInput);
    await this.log(makeActivity({
      eventType: "workspace_imported",
      description: "Loaded the Semester 5 demonstration workspace.",
      actor: { memberId: actor.actorMemberId, displayName: actor.actorDisplayName, identityVerified: actor.identityVerified, actorRole: actor.actorRole },
      actorName: actor.actorDisplayName,
      relatedEntityType: "workspace",
      relatedEntityId: "workspace",
      now: this.now()
    }));
    return { seeded: true };
  }
  async resetDemo() {
    await this.createBackup("before_demo_reset");
    for (const collection of Object.values(C)) {
      const rows = await this.store.list(collection);
      for (const row of rows) {
        if (row.isDemo) {
          if (row.storageObjectPath) await this.objects.delete(row.storageObjectPath);
          await this.store.remove(collection, row.id);
        }
      }
    }
    return this.seedDemo({});
  }
  async clearWorkspace(confirm) {
    if (confirm !== "CLEAR WORKSPACE") throw new ApiError(400, "CONFIRMATION_REQUIRED", "Type CLEAR WORKSPACE to remove the shared records.");
    await this.createBackup("before_clear");
    const documents = await this.store.list(C.documents);
    const versions = await this.store.list(C.versions);
    for (const document of documents) {
      await this.objects.delete(document.storageObjectPath);
      if (document.pendingPath) await this.objects.delete(document.pendingPath);
    }
    for (const version of versions) await this.objects.delete(version.storageObjectPath);
    await this.clearCollections();
    await this.store.save(C.settings, defaultSettings(this.now()));
    return { cleared: true };
  }
  async clearCollections() {
    for (const collection of Object.values(C)) {
      const rows = await this.store.list(collection);
      for (const row of rows) await this.store.remove(collection, row.id);
    }
  }
  async applySnapshot(snapshot, options = {}) {
    await this.clearCollections();
    for (const subject of snapshot.subjects) await this.store.save(C.subjects, subject);
    for (const item of snapshot.workItems) await this.store.save(C.workItems, item);
    for (const task of snapshot.tasks ?? []) await this.store.save(C.tasks, task);
    for (const member of snapshot.members ?? []) await this.store.save(C.members, member);
    if (!this.cloudStorage) {
      const codeById = options.canonicalizePaths ? new Map(snapshot.subjects.map((subject) => [subject.id, subject.code])) : null;
      for (const document of snapshot.documents ?? []) {
        await this.store.save(C.documents, codeById ? {
          ...document,
          storageObjectPath: canonicalDocumentPath(document, codeById.get(document.subjectId ?? "") ?? null)
        } : document);
      }
      for (const version of snapshot.versions ?? []) {
        await this.store.save(C.versions, codeById ? {
          ...version,
          storageObjectPath: canonicalVersionPath(version, codeById.get(version.subjectId ?? "") ?? null)
        } : version);
      }
    }
    for (const template of snapshot.templates ?? []) await this.store.save(C.templates, template);
    for (const checklist of snapshot.checklists ?? []) await this.store.save(C.checklists, checklist);
    for (const activity of snapshot.activities ?? []) await this.store.save(C.activities, activity);
    await this.store.save(C.settings, { ...defaultSettings(this.now()), ...snapshot.settings, id: "workspace" });
    return this.cloudStorage && snapshot.documents ? snapshot.documents.length : 0;
  }
  async applyArchive(manifest, bytesBySha) {
    const snapshot = manifest.snapshot;
    await this.clearCollections();
    for (const subject of snapshot.subjects) await this.store.save(C.subjects, subject);
    for (const item of snapshot.workItems) await this.store.save(C.workItems, item);
    for (const task of snapshot.tasks ?? []) await this.store.save(C.tasks, task);
    for (const member of snapshot.members ?? []) await this.store.save(C.members, member);
    const subjects = await this.store.list(C.subjects);
    const codeById = new Map(subjects.map((subject) => [subject.id, subject.code]));
    const writes = [];
    const documentRecords = [];
    const versionRecords = [];
    for (const entry of manifest.documents) {
      const path = canonicalDocumentPath(entry.record, codeById.get(entry.record.subjectId ?? "") ?? null);
      const bytes = bytesBySha.get(entry.sha256);
      if (!bytes) throw new ApiError(400, "BACKUP_INVALID", `Restore bytes missing for ${entry.record.originalName}.`);
      writes.push({ path, sha256: entry.sha256, mimeType: entry.record.mimeType, fileName: entry.record.originalName });
      documentRecords.push({
        ...entry.record,
        storageObjectPath: path,
        sizeBytes: bytes.byteLength,
        checksumSha256: entry.sha256,
        pendingChecksumSha256: null
      });
    }
    for (const entry of manifest.versions) {
      const path = canonicalVersionPath(entry.record, codeById.get(entry.record.subjectId ?? "") ?? null);
      const bytes = bytesBySha.get(entry.sha256);
      if (!bytes) throw new ApiError(400, "BACKUP_INVALID", `Restore bytes missing for ${entry.record.originalName}.`);
      writes.push({ path, sha256: entry.sha256, mimeType: entry.record.mimeType, fileName: entry.record.originalName });
      versionRecords.push({
        ...entry.record,
        storageObjectPath: path,
        sizeBytes: bytes.byteLength,
        checksumSha256: entry.sha256,
        objectVersion: entry.objectVersion
      });
    }
    for (const write of writes) {
      const bytes = bytesBySha.get(write.sha256);
      if (!bytes) throw new ApiError(400, "BACKUP_INVALID", `Restore bytes missing for ${write.path}.`);
      await this.objects.save(write.path, bytes, write.mimeType);
    }
    for (const write of writes) {
      const stored = await this.objects.read(write.path);
      if (!stored) throw new ApiError(400, "BACKUP_INVALID", `Restored object was not found at ${write.path}.`);
      try {
        await this.scan({
          fileName: write.fileName,
          mimeType: write.mimeType,
          bytes: stored,
          sizeBytes: stored.byteLength,
          maxBytes: this.config.maxFileSizeMb * 1024 * 1024,
          expectedChecksumSha256: write.sha256
        });
      } catch (error) {
        const message = error instanceof ApiError ? error.message : "The restored file failed validation.";
        throw new ApiError(400, "BACKUP_INVALID", `Restored verification failed for ${write.path}: ${message}`);
      }
    }
    for (const record of documentRecords) await this.store.save(C.documents, record);
    for (const record of versionRecords) await this.store.save(C.versions, record);
    for (const template of snapshot.templates ?? []) await this.store.save(C.templates, template);
    for (const checklist of snapshot.checklists ?? []) await this.store.save(C.checklists, checklist);
    for (const activity of snapshot.activities ?? []) await this.store.save(C.activities, activity);
    await this.store.save(C.settings, { ...defaultSettings(this.now()), ...snapshot.settings, id: "workspace" });
    return writes.length;
  }
  async readyDocument(id2) {
    const document = await this.store.get(C.documents, id2);
    if (!document || document.status !== "ready" || document.isDeleted) throw new ApiError(404, "NOT_FOUND", "Document not found.");
    return document;
  }
  async versionsFor(id2) {
    return (await this.store.list(C.versions)).filter((version) => version.documentId === id2).sort((a, b) => b.version - a.version);
  }
  async trimVersions(versions) {
    const settings = await this.settings();
    const extra = versions.slice(settings.maxRetainedVersions);
    for (const version of extra) {
      await this.objects.delete(version.storageObjectPath);
      await this.store.remove(C.versions, version.id);
    }
  }
  async usageBytes() {
    const documents = await this.store.list(C.documents);
    const versions = await this.store.list(C.versions);
    return documents.reduce((sum, document) => sum + (document.status === "ready" ? document.sizeBytes : 0), 0) + versions.reduce((sum, version) => sum + version.sizeBytes, 0);
  }
  async recalculateProgress(workItemId) {
    const item = await this.store.get(C.workItems, workItemId);
    if (!item) return;
    const tasks = (await this.store.list(C.tasks)).filter((task) => task.workItemId === workItemId);
    const progress = progressFromTasks(tasks);
    if (progress == null) return;
    await this.store.save(C.workItems, { ...item, progress, updatedAt: this.now() });
  }
  async assertMembers(ids, leadId) {
    const members = await this.listMembers();
    const known = new Set(members.map((member) => member.id));
    for (const id2 of [...ids, ...leadId ? [leadId] : []]) {
      if (!known.has(id2)) throw new ApiError(400, "VALIDATION_ERROR", "Choose teammates from the directory.");
    }
  }
};

// src/server/store/memory.ts
var MemoryStore = class {
  collections = /* @__PURE__ */ new Map();
  bag(collection) {
    let map = this.collections.get(collection);
    if (!map) {
      map = /* @__PURE__ */ new Map();
      this.collections.set(collection, map);
    }
    return map;
  }
  async list(collection) {
    return [...this.bag(collection).values()];
  }
  async get(collection, id2) {
    return this.bag(collection).get(id2) ?? null;
  }
  async save(collection, entity) {
    const copy = structuredClone(entity);
    this.bag(collection).set(copy.id, copy);
    return copy;
  }
  async remove(collection, id2) {
    this.bag(collection).delete(id2);
  }
};

// api/index.ts
function createApp(deps = {}) {
  const config = deps.config ?? loadConfig();
  const cloudReady = config.mode === "cloud" && config.problems.length === 0;
  const backend = cloudReady ? createCloudBackend(config) : { store: new MemoryStore(), objects: new MemoryObjectStorage() };
  const store = deps.store ?? backend.store;
  const objects = deps.objects ?? backend.objects;
  const audit = deps.audit ?? new AuditLog(store, config.auditRetentionDays);
  const metrics = deps.metrics ?? new RequestMetrics();
  const service = new WorkspaceService(store, objects, config, audit);
  const app2 = express();
  app2.disable("x-powered-by");
  app2.set("trust proxy", 1);
  app2.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" }, contentSecurityPolicy: false }));
  app2.use(cors({
    origin: config.corsOrigins.length ? config.corsOrigins : false,
    methods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "X-Sky-Vault-Actor", INVITE_HEADER]
  }));
  app2.use(express.json({ limit: "1mb" }));
  app2.use(rateLimit({ windowMs: 6e4, limit: 120, standardHeaders: "draft-8", legacyHeaders: false }));
  app2.use(observe({ audit, metrics }));
  app2.use((req, res, next) => {
    const rewrittenRoute = typeof req.query.route === "string" ? req.query.route : "";
    if (rewrittenRoute.startsWith("/")) req.url = `/api${rewrittenRoute}`;
    if (config.mode === "cloud" && config.problems.length && req.path !== "/api/health") {
      res.status(503).json({ success: false, error: { code: "CLOUD_CONFIGURATION_ERROR", message: config.problems.join(" ") } });
      return;
    }
    next();
  });
  app2.use(authMiddleware(config));
  function principal(req) {
    return req.principal;
  }
  const principalLimits = /* @__PURE__ */ new Map();
  app2.use((req, res, next) => {
    const current = principal(req);
    if (!effectiveAuthRequired(config) || !current) {
      next();
      return;
    }
    const now = Date.now();
    let entry = principalLimits.get(current.principalKey);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + 6e4 };
      principalLimits.set(current.principalKey, entry);
    }
    if (principalLimits.size > 1e3) {
      for (const [key, value] of principalLimits) if (value.resetAt <= now) principalLimits.delete(key);
    }
    entry.count += 1;
    if (entry.count > config.perPrincipalRateLimit) {
      res.status(429).json({ success: false, error: { code: "RATE_LIMITED", message: "Too many requests for this invite. Try again shortly." } });
      return;
    }
    next();
  });
  function actor(req) {
    const body = req.body;
    const memberId = typeof body?.actor?.memberId === "string" ? body.actor.memberId : void 0;
    const displayName = typeof body?.actor?.displayName === "string" ? body.actor.displayName.slice(0, 80) : void 0;
    return withPrincipal({ memberId, displayName }, principal(req));
  }
  function id2(req) {
    return String(req.params.id ?? "");
  }
  function query(req) {
    return Object.fromEntries(Object.entries(req.query).map(([key, value]) => [key, typeof value === "string" ? value : void 0]));
  }
  function send(res, data, message) {
    res.json(ok(data, message));
  }
  function role(required) {
    return requireRole(config, required);
  }
  function route(method, path, required, handler) {
    const middleware = role(required);
    if (method === "get") app2.get(path, middleware, handler);
    else if (method === "post") app2.post(path, middleware, handler);
    else if (method === "patch") app2.patch(path, middleware, handler);
    else app2.delete(path, middleware, handler);
  }
  function asyncRoute(handler) {
    return (req, res, next) => {
      void handler(req, res).catch(next);
    };
  }
  app2.get("/api/health", (_req, res) => send(res, {
    mode: config.mode,
    provider: config.cloudProvider,
    configured: config.problems.length === 0,
    problems: config.problems,
    storage: objects.kind,
    auth: { required: effectiveAuthRequired(config), roles: ROLES, methods: ["invite-code"] }
  }));
  app2.post("/api/auth/verify", (req, res, next) => {
    try {
      const code = typeof req.body?.code === "string" ? req.body.code : "";
      const found = verifyInvite(config.invites, code);
      if (!found) {
        res.locals.auditOutcome = "invalid_code";
        throw new ApiError(401, "INVALID_INVITE_CODE", "The invite code is not valid.");
      }
      res.locals.auditOutcome = "verified";
      send(res, found);
    } catch (error) {
      next(error);
    }
  });
  app2.get("/api/auth/me", role("viewer"), (req, res) => send(res, principal(req)));
  route("get", "/api/workspace", "viewer", asyncRoute(async (_req, res) => send(res, await service.snapshot())));
  route("get", "/api/settings", "viewer", asyncRoute(async (_req, res) => send(res, await service.settings())));
  route("patch", "/api/settings", "admin", asyncRoute(async (req, res) => send(res, await service.updateSettings(req.body))));
  route("get", "/api/workspace/backups", "admin", asyncRoute(async (_req, res) => send(res, await service.listBackups())));
  route("get", "/api/workspace/backup-policy", "admin", asyncRoute(async (_req, res) => send(res, await service.backupPolicy())));
  route("post", "/api/workspace/backup", "admin", asyncRoute(async (req, res) => send(res, await service.createBackup(
    typeof req.body?.reason === "string" ? req.body.reason : "manual",
    { includeBytes: typeof req.body?.includeBytes === "boolean" ? req.body.includeBytes : void 0 }
  ), "Workspace backup created")));
  route("post", "/api/workspace/restore", "admin", asyncRoute(async (req, res) => send(res, await service.restoreBackup(String(req.body?.backupId ?? ""), { dryRun: req.body?.dryRun === true }), "Workspace backup restored")));
  route("get", "/api/subjects", "viewer", asyncRoute(async (_req, res) => send(res, await service.listSubjects())));
  route("post", "/api/subjects", "editor", asyncRoute(async (req, res) => send(res, await service.createSubject(req.body, actor(req)), "Subject created")));
  route("patch", "/api/subjects/:id", "editor", asyncRoute(async (req, res) => send(res, await service.updateSubject(id2(req), req.body))));
  route("delete", "/api/subjects/:id", "editor", asyncRoute(async (req, res) => send(res, await service.deleteSubject(id2(req)))));
  route("post", "/api/subjects/:id/restore", "editor", asyncRoute(async (req, res) => send(res, await service.restoreSubject(id2(req)))));
  route("get", "/api/work-items", "viewer", asyncRoute(async (req, res) => send(res, await service.listWorkItems(query(req)))));
  route("post", "/api/work-items", "editor", asyncRoute(async (req, res) => send(res, await service.createWorkItem(req.body, actor(req)), "Academic work created")));
  route("get", "/api/work-items/:id", "viewer", asyncRoute(async (req, res) => send(res, await service.getWorkItem(id2(req)))));
  route("patch", "/api/work-items/:id", "editor", asyncRoute(async (req, res) => send(res, await service.updateWorkItem(id2(req), req.body, actor(req)))));
  route("delete", "/api/work-items/:id", "editor", asyncRoute(async (req, res) => send(res, await service.deleteWorkItem(id2(req)))));
  route("post", "/api/work-items/:id/restore", "editor", asyncRoute(async (req, res) => send(res, await service.restoreWorkItem(id2(req)))));
  route("get", "/api/tasks", "viewer", asyncRoute(async (req, res) => send(res, await service.listTasks(typeof req.query.workItemId === "string" ? req.query.workItemId : void 0))));
  route("post", "/api/tasks", "editor", asyncRoute(async (req, res) => send(res, await service.createTask(req.body, actor(req)))));
  route("patch", "/api/tasks/:id", "editor", asyncRoute(async (req, res) => send(res, await service.updateTask(id2(req), req.body, actor(req)))));
  route("delete", "/api/tasks/:id", "editor", asyncRoute(async (req, res) => send(res, await service.deleteTask(id2(req)))));
  route("get", "/api/team-members", "viewer", asyncRoute(async (_req, res) => send(res, await service.listMembers())));
  route("post", "/api/team-members", "editor", asyncRoute(async (req, res) => send(res, await service.createMember(req.body, actor(req)))));
  route("patch", "/api/team-members/:id", "editor", asyncRoute(async (req, res) => send(res, await service.updateMember(id2(req), req.body))));
  route("delete", "/api/team-members/:id", "editor", asyncRoute(async (req, res) => send(res, await service.deleteMember(id2(req), req.body.reassignTo, actor(req)))));
  route("post", "/api/team-members/:id/restore", "editor", asyncRoute(async (req, res) => send(res, await service.restoreMember(id2(req)), "Teammate restored")));
  route("get", "/api/documents", "viewer", asyncRoute(async (req, res) => send(res, await service.listDocuments(query(req)))));
  route("post", "/api/documents/upload-url", "editor", asyncRoute(async (req, res) => send(res, await service.createUpload(req.body, actor(req)))));
  route("post", "/api/documents/:id/complete", "editor", asyncRoute(async (req, res) => send(res, await service.completeUpload(id2(req), actor(req)))));
  route("post", "/api/documents/:id/replace-url", "editor", asyncRoute(async (req, res) => send(res, await service.replaceUpload(id2(req), req.body))));
  route("get", "/api/documents/:id/download", "viewer", asyncRoute(async (req, res) => send(res, await service.download(id2(req), req.query.inline === "1" ? "inline" : "attachment", typeof req.query.versionId === "string" ? req.query.versionId : void 0))));
  route("get", "/api/documents/:id/versions", "viewer", asyncRoute(async (req, res) => send(res, await service.versions(id2(req)))));
  route("post", "/api/documents/:id/versions/:versionId/restore", "editor", asyncRoute(async (req, res) => send(res, await service.restoreVersion(id2(req), String(req.params.versionId), actor(req)))));
  route("patch", "/api/documents/:id", "editor", asyncRoute(async (req, res) => send(res, await service.updateDocument(id2(req), req.body))));
  route("delete", "/api/documents/:id", "editor", asyncRoute(async (req, res) => send(res, await service.deleteDocument(id2(req), actor(req)))));
  route("post", "/api/documents/:id/restore", "editor", asyncRoute(async (req, res) => send(res, await service.restoreDocument(id2(req)))));
  route("get", "/api/templates", "viewer", asyncRoute(async (_req, res) => send(res, await service.listTemplates())));
  route("post", "/api/templates", "editor", asyncRoute(async (req, res) => send(res, await service.createTemplate(req.body, actor(req)))));
  route("patch", "/api/templates/:id", "editor", asyncRoute(async (req, res) => send(res, await service.updateTemplate(id2(req), req.body))));
  route("delete", "/api/templates/:id", "editor", asyncRoute(async (req, res) => send(res, await service.deleteTemplate(id2(req)))));
  route("post", "/api/templates/:id/restore", "editor", asyncRoute(async (req, res) => send(res, await service.restoreTemplate(id2(req)), "Template restored")));
  route("get", "/api/checklists", "viewer", asyncRoute(async (req, res) => send(res, await service.listChecklists(typeof req.query.workItemId === "string" ? req.query.workItemId : void 0))));
  route("post", "/api/checklists", "editor", asyncRoute(async (req, res) => send(res, await service.createChecklist(req.body, actor(req)))));
  route("patch", "/api/checklists/:id", "editor", asyncRoute(async (req, res) => send(res, await service.updateChecklist(id2(req), req.body))));
  route("get", "/api/activities", "viewer", asyncRoute(async (req, res) => send(res, await service.listActivities(query(req)))));
  route("get", "/api/notifications", "viewer", asyncRoute(async (_req, res) => send(res, await service.listNotifications())));
  route("post", "/api/notifications/read", "editor", asyncRoute(async (req, res) => send(res, await service.dismissNotification(req.body.dedupeKey, req.body.title, req.body.body, req.body.href))));
  route("get", "/api/analytics", "viewer", asyncRoute(async (req, res) => send(res, await service.analytics(query(req)))));
  route("get", "/api/search", "viewer", asyncRoute(async (req, res) => send(res, await service.search(String(req.query.q ?? "")))));
  route("get", "/api/export", "admin", asyncRoute(async (_req, res) => send(res, await service.exportWorkspace())));
  route("post", "/api/import", "admin", asyncRoute(async (req, res) => send(res, await service.importWorkspace(req.body))));
  route("post", "/api/demo/seed", "admin", asyncRoute(async (req, res) => send(res, await service.seedDemo(actor(req)))));
  route("post", "/api/demo/reset", "admin", asyncRoute(async (_req, res) => send(res, await service.resetDemo())));
  route("post", "/api/workspace/clear", "admin", asyncRoute(async (req, res) => send(res, await service.clearWorkspace(req.body.confirm))));
  route("post", "/api/maintenance/cleanup", "admin", asyncRoute(async (_req, res) => send(res, await service.maintenanceCleanup(), "Maintenance cleanup completed")));
  route("get", "/api/audit", "admin", asyncRoute(async (req, res) => {
    const q = query(req);
    send(res, pageItems(await audit.list(), Number(q.page ?? 1), Number(q.pageSize ?? 50)));
  }));
  route("get", "/api/metrics", "admin", (_req, res) => send(res, metrics.snapshot()));
  app2.put("/api/__mock_upload/:token", role("admin"), express.raw({ type: "*/*", limit: `${config.maxFileSizeMb}mb` }), asyncRoute(async (req, res) => {
    if (!objects.consumeUpload) throw new ApiError(404, "NOT_FOUND", "Upload endpoint is unavailable in cloud mode.");
    await objects.consumeUpload(String(req.params.token), new Uint8Array(req.body), req.header("content-type") ?? "");
    res.status(200).end();
  }));
  route("get", "/api/__mock_download/:token", "admin", asyncRoute(async (req, res) => {
    if (!objects.readDownload) throw new ApiError(404, "NOT_FOUND", "Download endpoint is unavailable in cloud mode.");
    const file = await objects.readDownload(String(req.params.token));
    if (!file) throw new ApiError(404, "NOT_FOUND", "Download expired or file not found.");
    res.type(file.contentType).send(Buffer.from(file.bytes));
  }));
  app2.use((_req, _res, next) => next(new ApiError(404, "NOT_FOUND", "API route not found.")));
  app2.use((error, req, res, _next) => {
    const detail = error instanceof Error ? error.message : typeof error === "string" ? error : "Unknown error";
    const apiError = error instanceof ApiError ? error : new ApiError(500, "INTERNAL_ERROR", config.nodeEnv === "production" ? "Something went wrong. Please try again." : `Cloud request failed: ${detail}`);
    if (apiError.status >= 500) res.locals.auditOutcome = "error";
    if (!(error instanceof ApiError)) {
      logStructuredError({ requestId: requestId(req), method: req.method, route: routeTemplate(req), status: apiError.status, code: apiError.code });
      if (config.nodeEnv !== "production") console.error(JSON.stringify({ event: "error_detail", requestId: requestId(req), message: detail }));
    }
    res.status(apiError.status).json({ success: false, error: { code: apiError.code, message: apiError.message, ...apiError.details ? { details: apiError.details } : {} } });
  });
  return app2;
}
var app = createApp();
var index_default = app;
export {
  createApp,
  index_default as default
};
