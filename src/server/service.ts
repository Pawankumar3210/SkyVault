import { ZodError } from 'zod';
import { buildAnalytics } from '../shared/analytics';
import { TERMINAL_STATUSES } from '../shared/constants';
import { classifyDeadline, zonedDateKey } from '../shared/dates';
import { applyDefined, newChecklist, newDocument, newMember, newSubject, newTask, newTemplate, newWorkItem } from '../shared/factory';
import { buildObjectPath } from '../shared/files';
import { progressFromTasks } from '../shared/analytics';
import { actorFrom, buildExport, createId, makeActivity, pageItems, searchWorkspace } from '../shared/records';
import {
  ActorSchema,
  ChecklistInputSchema,
  ChecklistPatchSchema,
  DocumentMetaSchema,
  DocumentPatchSchema,
  MemberInputSchema,
  MemberPatchSchema,
  SettingsPatchSchema,
  SubjectInputSchema,
  SubjectPatchSchema,
  TaskInputSchema,
  TaskPatchSchema,
  TemplateInputSchema,
  TemplatePatchSchema,
  WorkItemInputSchema,
  WorkItemPatchSchema,
  type DocumentPatch,
} from '../shared/schemas';
import { buildSemesterSeed, defaultSettings } from '../shared/seed';
import type { Role } from '../shared/roles';
import type { AuditLog } from './audit';
import { principalFromInput } from './auth';
import {
  archivedFilePath,
  backupPrefix,
  buildManifest,
  canonicalDocumentPath,
  canonicalJson,
  canonicalVersionPath,
  manifestPath,
  objectVersionFromPath,
  readManifest,
  type BackupDocumentEntry,
  type BackupFileEntry,
  type BackupManifest,
  type BackupVersionEntry,
} from './backup-archive';
import { analyzeBackupPolicy, type BackupPolicyReport } from './backup-policy';
import type { AppConfig } from './config';
import { ApiError } from './http';
import { SignatureScanner, type FileScanner, type ScanInput } from './scan';
import { PENDING_UPLOAD_PREFIX, type ObjectStorage } from './storage/memory';
import type { DataStore } from './store/memory';
import type {
  Activity,
  ActorContext,
  AppNotification,
  Checklist,
  DocumentRecord,
  DocumentVersion,
  Subject,
  WorkspaceBackup,
  Task,
  TeamMember,
  TemplateRecord,
  WorkItem,
  WorkspaceSettings,
  WorkspaceSnapshot,
} from '../shared/types';

const C = {
  subjects: 'subjects',
  workItems: 'workItems',
  tasks: 'tasks',
  members: 'teamMembers',
  documents: 'documents',
  versions: 'documentVersions',
  templates: 'templates',
  activities: 'activities',
  notifications: 'notifications',
  checklists: 'checklists',
  settings: 'settings',
} as const;

const B = {
  backups: 'workspaceBackups',
} as const;

export interface RestoreBackupResult {
  restored: boolean;
  backupId: string;
  skippedCloudFiles: number;
  verifiedFiles: number;
  byteCount: number;
  restoredCount: number;
  counts: { restored: number; skippedCloudFiles: number; verifiedFiles: number; byteCount: number };
  dryRun?: boolean;
  safetyBackupId?: string;
}

function splitPatch<T extends { expectedUpdatedAt?: string }>(patch: T): { patch: Omit<T, 'expectedUpdatedAt'>; expectedUpdatedAt?: string } {
  const { expectedUpdatedAt, ...rest } = patch;
  return { patch: rest, expectedUpdatedAt };
}

const SENSITIVE_FIELD = /(secret|token|password|credential|private|authorization|invite|signature|headerBase64)/i;

function safeFields(value: unknown, depth = 0): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || depth > 2) return {};
  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (SENSITIVE_FIELD.test(key) || entry === undefined) continue;
    if (typeof entry === 'string') output[key] = entry.slice(0, 300);
    else if (typeof entry === 'number' || typeof entry === 'boolean' || entry === null) output[key] = entry;
    else if (Array.isArray(entry)) output[key] = entry.slice(0, 20).map((item) => typeof item === 'object' && item !== null ? safeFields(item, depth + 1) : item);
    else output[key] = safeFields(entry, depth + 1);
  }
  return output;
}

function assertUnchanged(current: { updatedAt: string }, expectedUpdatedAt?: string, submitted?: unknown, path = '') {
  if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== current.updatedAt) {
    throw new ApiError(409, 'CONFLICT', 'This record changed since you opened it. Reload and try again.', {
      expectedUpdatedAt,
      currentUpdatedAt: current.updatedAt,
      current: safeFields(current),
      submitted: safeFields(submitted),
      path,
    });
  }
}

function parse<T>(schema: { parse: (value: unknown) => T }, value: unknown): T {
  try {
    return schema.parse(value);
  } catch (error) {
    if (error instanceof ZodError) {
      const issue = error.issues[0];
      throw new ApiError(400, 'VALIDATION_ERROR', issue ? `${issue.path.join('.') || 'input'}: ${issue.message}` : 'Please review the submitted information.', error.issues);
    }
    throw error;
  }
}

function decodeHeader(value?: string): Uint8Array {
  if (!value) return new Uint8Array();
  return new Uint8Array(Buffer.from(value, 'base64'));
}

export class WorkspaceService {
  private scanner: FileScanner;
  private activeRestores = new Set<string>();

  constructor(
    private store: DataStore,
    private objects: ObjectStorage,
    private config: AppConfig,
    private audit?: AuditLog,
    scanner?: FileScanner,
  ) {
    this.scanner = scanner ?? new SignatureScanner();
  }

  private now() {
    return new Date().toISOString();
  }

  private get cloudStorage() {
    return this.objects.kind !== 'memory';
  }

  private get storageMode() {
    return this.objects.kind === 'supabase' ? 'supabase' : this.objects.kind === 'gcs' ? 'gcs' : 'indexeddb';
  }

  private async scan(input: ScanInput) {
    const result = await this.scanner.scan(input);
    if (!result.ok) throw new ApiError(400, 'FILE_REJECTED', result.message);
    return result;
  }

  private async rejectPending(document: DocumentRecord, path: string | null, message: string): Promise<never> {
    if (path) await this.objects.delete(path).catch(() => undefined);
    const wasReplace = document.status === 'ready';
    await this.store.save(C.documents, {
      ...document,
      status: wasReplace ? 'ready' : 'failed',
      pendingPath: null,
      pendingOriginalName: null,
      pendingMimeType: null,
      pendingSizeBytes: null,
      pendingChecksumSha256: null,
      updatedAt: this.now(),
    }).catch(() => undefined);
    throw new ApiError(400, 'FILE_REJECTED', message);
  }

  private async actor(input: unknown): Promise<{ actorMemberId: string | null; actorDisplayName: string; identityVerified?: boolean; actorRole?: Role }> {
    const principal = principalFromInput(input);
    if (principal?.memberId) {
      return {
        actorMemberId: principal.memberId,
        actorDisplayName: principal.label,
        identityVerified: true,
        actorRole: principal.role,
      };
    }
    const parsed = parse(ActorSchema, input ?? {});
    const context: ActorContext = { memberId: parsed.memberId ?? null, displayName: parsed.displayName ?? '' };
    if (context.memberId) {
      const member = await this.store.get<TeamMember>(C.members, context.memberId);
      if (!member || member.isDeleted) throw new ApiError(400, 'VALIDATION_ERROR', 'Choose a current teammate.');
      return actorFrom(context, member.name);
    }
    return actorFrom(context);
  }

  private async log(activity: Activity) {
    await this.store.save(C.activities, activity);
  }

  async snapshot(): Promise<WorkspaceSnapshot> {
    const [subjects, workItems, tasks, members, documents, versions, templates, checklists, activities, notifications, settingsRow] = await Promise.all([
      this.store.list<Subject>(C.subjects),
      this.store.list<WorkItem>(C.workItems),
      this.store.list<Task>(C.tasks),
      this.store.list<TeamMember>(C.members),
      this.store.list<DocumentRecord>(C.documents),
      this.store.list<DocumentVersion>(C.versions),
      this.store.list<TemplateRecord>(C.templates),
      this.store.list<Checklist>(C.checklists),
      this.store.list<Activity>(C.activities),
      this.store.list<AppNotification>(C.notifications),
      this.store.get<WorkspaceSettings>(C.settings, 'workspace'),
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
      settings: settingsRow ?? defaultSettings(this.now()),
    };
  }

  async settings() {
    return (await this.snapshot()).settings;
  }

  async updateSettings(input: unknown) {
    const { patch, expectedUpdatedAt } = splitPatch(parse(SettingsPatchSchema, input));
    const current = await this.settings();
    assertUnchanged(current, expectedUpdatedAt, patch, '/api/settings');
    if (patch.maxFileSizeMb && patch.maxFileSizeMb > this.config.maxFileSizeMb) {
      throw new ApiError(400, 'VALIDATION_ERROR', `The server cap is ${this.config.maxFileSizeMb} MB.`);
    }
    const next = { ...current, ...patch, id: 'workspace' as const, timezone: 'Asia/Kolkata' as const, updatedAt: this.now() };
    return this.store.save(C.settings, next);
  }

  async listSubjects() {
    return (await this.store.list<Subject>(C.subjects)).filter((subject) => !subject.isDeleted).sort((a, b) => a.name.localeCompare(b.name));
  }

  async getSubject(id: string) {
    const subject = await this.store.get<Subject>(C.subjects, id);
    if (!subject || subject.isDeleted) throw new ApiError(404, 'NOT_FOUND', 'Subject not found.');
    return subject;
  }

  async createSubject(input: unknown, actorInput: unknown) {
    const data = parse(SubjectInputSchema, input);
    const subject = newSubject(data, this.now());
    await this.store.save(C.subjects, subject);
    const actor = await this.actor(actorInput);
    await this.log(makeActivity({
      eventType: 'subject_created',
      description: `Added subject ${subject.name}.`,
      actor: { memberId: actor.actorMemberId, displayName: actor.actorDisplayName, identityVerified: actor.identityVerified, actorRole: actor.actorRole },
      actorName: actor.actorDisplayName,
      relatedEntityType: 'subject',
      relatedEntityId: subject.id,
      relatedSubjectId: subject.id,
      now: this.now(),
    }));
    return subject;
  }

  async updateSubject(id: string, input: unknown) {
    const current = await this.getSubject(id);
    const { patch, expectedUpdatedAt } = splitPatch(parse(SubjectPatchSchema, input));
    assertUnchanged(current, expectedUpdatedAt, patch, '/api/subjects/:id');
    const next = applyDefined(current, { ...patch, code: patch.code?.toUpperCase(), updatedAt: this.now() });
    return this.store.save(C.subjects, next);
  }

  async deleteSubject(id: string) {
    const subject = await this.getSubject(id);
    const next = { ...subject, isDeleted: true, deletedAt: this.now(), updatedAt: this.now() };
    return this.store.save(C.subjects, next);
  }

  async restoreSubject(id: string) {
    const subject = await this.store.get<Subject>(C.subjects, id);
    if (!subject) throw new ApiError(404, 'NOT_FOUND', 'Subject not found.');
    return this.store.save(C.subjects, { ...subject, isDeleted: false, deletedAt: null, updatedAt: this.now() });
  }

  async listWorkItems(query: Record<string, string | undefined>) {
    const snap = await this.snapshot();
    const today = zonedDateKey(new Date(), snap.settings.timezone);
    let items = snap.workItems.filter((item) => (query.deleted === 'true' ? item.isDeleted : !item.isDeleted));
    if (query.archived === 'true') items = items.filter((item) => item.isArchived || TERMINAL_STATUSES.has(item.status));
    else if (query.archived !== 'all') items = items.filter((item) => !item.isArchived);
    if (query.type) items = items.filter((item) => item.type === query.type);
    if (query.subjectId) items = items.filter((item) => item.subjectId === query.subjectId);
    if (query.status) items = items.filter((item) => item.status === query.status);
    if (query.priority) items = items.filter((item) => item.priority === query.priority);
    if (query.q) {
      const q = query.q.toLowerCase();
      items = items.filter((item) => `${item.title} ${item.description} ${item.tags.join(' ')}`.toLowerCase().includes(q));
    }
    if (query.pending === '1') items = items.filter((item) => !TERMINAL_STATUSES.has(item.status));
    if (query.active === '1') items = items.filter((item) => item.type === 'project' && !TERMINAL_STATUSES.has(item.status));
    if (query.due) {
      items = items.filter((item) => {
        const bucket = classifyDeadline(item.dueDate, item.status, today, TERMINAL_STATUSES);
        if (query.due === 'today') return bucket === 'today';
        if (query.due === 'three') return bucket === 'three';
        if (query.due === 'seven') return bucket === 'seven' || bucket === 'three' || bucket === 'today';
        if (query.due === 'overdue') return bucket === 'overdue';
        if (query.due === 'completed') return bucket === 'completed';
        return true;
      });
    }
    items.sort((a, b) => (a.dueDate ?? '9999').localeCompare(b.dueDate ?? '9999') || b.updatedAt.localeCompare(a.updatedAt));
    return pageItems(items, Number(query.page ?? 1), Number(query.pageSize ?? 50));
  }

  async getWorkItem(id: string) {
    const item = await this.store.get<WorkItem>(C.workItems, id);
    if (!item || item.isDeleted) throw new ApiError(404, 'NOT_FOUND', 'Academic work not found.');
    return item;
  }

  async createWorkItem(input: unknown, actorInput: unknown) {
    const data = parse(WorkItemInputSchema, input);
    await this.getSubject(data.subjectId);
    await this.assertMembers(data.teamMemberIds ?? [], data.projectLeadId ?? null);
    const item = newWorkItem(data, this.now());
    await this.store.save(C.workItems, item);
    const actor = await this.actor(actorInput);
    await this.log(makeActivity({
      eventType: item.type === 'project' ? 'project_created' : 'project_created',
      description: `Created ${item.type} “${item.title}”.`,
      actor: { memberId: actor.actorMemberId, displayName: actor.actorDisplayName, identityVerified: actor.identityVerified, actorRole: actor.actorRole },
      actorName: actor.actorDisplayName,
      relatedEntityType: 'work_item',
      relatedEntityId: item.id,
      relatedSubjectId: item.subjectId,
      now: this.now(),
    }));
    return item;
  }

  async updateWorkItem(id: string, input: unknown, actorInput: unknown) {
    const current = await this.getWorkItem(id);
    const { patch, expectedUpdatedAt } = splitPatch(parse(WorkItemPatchSchema, input));
    assertUnchanged(current, expectedUpdatedAt, patch, '/api/work-items/:id');
    if (patch.subjectId) await this.getSubject(patch.subjectId);
    if (patch.teamMemberIds || patch.projectLeadId) await this.assertMembers(patch.teamMemberIds ?? current.teamMemberIds, patch.projectLeadId === undefined ? current.projectLeadId : patch.projectLeadId);
    const next = applyDefined<WorkItem>(current, { ...patch, updatedAt: this.now() } as Partial<WorkItem>);
    if (patch.milestones) {
      next.milestones = patch.milestones.map((milestone) => ({
        id: milestone.id ?? createId('ms'),
        title: milestone.title,
        date: milestone.date,
        done: milestone.done ?? false,
      }));
    }
    if (patch.status && (patch.status === 'completed' || patch.status === 'submitted') && !next.completedAt) next.completedAt = this.now();
    if (patch.status && patch.status !== 'completed' && patch.status !== 'submitted') next.completedAt = null;
    await this.store.save(C.workItems, next);
    const actor = await this.actor(actorInput);
    const base = { actor: { memberId: actor.actorMemberId, displayName: actor.actorDisplayName, identityVerified: actor.identityVerified, actorRole: actor.actorRole }, actorName: actor.actorDisplayName, relatedEntityType: 'work_item', relatedEntityId: id, relatedSubjectId: next.subjectId, now: this.now() };
    if (patch.status && patch.status !== current.status) {
      await this.log(makeActivity({
        ...base,
        eventType: patch.status === 'submitted' ? 'assignment_submitted' : 'status_updated',
        description: `Updated “${next.title}” to ${patch.status.replaceAll('_', ' ')}.`,
      }));
    } else if (patch.dueDate && patch.dueDate !== current.dueDate) {
      await this.log(makeActivity({ ...base, eventType: 'deadline_changed', description: `Changed the deadline for “${next.title}”.` }));
    } else {
      await this.log(makeActivity({ ...base, eventType: 'project_edited', description: `Edited “${next.title}”.` }));
    }
    return next;
  }

  async deleteWorkItem(id: string) {
    const item = await this.getWorkItem(id);
    return this.store.save(C.workItems, { ...item, isDeleted: true, deletedAt: this.now(), updatedAt: this.now() });
  }

  async restoreWorkItem(id: string) {
    const item = await this.store.get<WorkItem>(C.workItems, id);
    if (!item) throw new ApiError(404, 'NOT_FOUND', 'Academic work not found.');
    return this.store.save(C.workItems, { ...item, isDeleted: false, deletedAt: null, isArchived: false, archivedAt: null, updatedAt: this.now() });
  }

  async listTasks(workItemId?: string) {
    const tasks = (await this.store.list<Task>(C.tasks)).filter((task) => !task.isDeleted && (!workItemId || task.workItemId === workItemId));
    return tasks.sort((a, b) => (a.dueDate ?? '9999').localeCompare(b.dueDate ?? '9999'));
  }

  async createTask(input: unknown, actorInput: unknown) {
    const data = parse(TaskInputSchema, input);
    const work = await this.getWorkItem(data.workItemId);
    if (data.assignedMemberId) await this.assertMembers([data.assignedMemberId], null);
    const task = newTask(data, this.now());
    await this.store.save(C.tasks, task);
    await this.recalculateProgress(work.id);
    const actor = await this.actor(actorInput);
    await this.log(makeActivity({
      eventType: data.assignedMemberId ? 'task_assigned' : 'task_created',
      description: `Added task “${task.title}”.`,
      actor: { memberId: actor.actorMemberId, displayName: actor.actorDisplayName, identityVerified: actor.identityVerified, actorRole: actor.actorRole },
      actorName: actor.actorDisplayName,
      relatedEntityType: 'task',
      relatedEntityId: task.id,
      relatedSubjectId: work.subjectId,
      now: this.now(),
    }));
    return task;
  }

  async updateTask(id: string, input: unknown, actorInput: unknown) {
    const current = await this.store.get<Task>(C.tasks, id);
    if (!current || current.isDeleted) throw new ApiError(404, 'NOT_FOUND', 'Task not found.');
    const { patch, expectedUpdatedAt } = splitPatch(parse(TaskPatchSchema, input));
    assertUnchanged(current, expectedUpdatedAt, patch, '/api/tasks/:id');
    if (patch.assignedMemberId) await this.assertMembers([patch.assignedMemberId], null);
    const next = applyDefined(current, { ...patch, updatedAt: this.now() });
    if (patch.status === 'done') next.completedAt = current.completedAt ?? this.now();
    if (patch.status && patch.status !== 'done') next.completedAt = null;
    await this.store.save(C.tasks, next);
    await this.recalculateProgress(next.workItemId);
    if (patch.status && patch.status !== current.status) {
      const work = await this.getWorkItem(next.workItemId);
      const actor = await this.actor(actorInput);
      await this.log(makeActivity({
        eventType: 'status_updated',
        description: `Updated task “${next.title}” to ${next.status.replaceAll('_', ' ')}.`,
        actor: { memberId: actor.actorMemberId, displayName: actor.actorDisplayName, identityVerified: actor.identityVerified, actorRole: actor.actorRole },
        actorName: actor.actorDisplayName,
        relatedEntityType: 'task',
        relatedEntityId: id,
        relatedSubjectId: work.subjectId,
        now: this.now(),
      }));
    }
    return next;
  }

  async deleteTask(id: string) {
    const task = await this.store.get<Task>(C.tasks, id);
    if (!task || task.isDeleted) throw new ApiError(404, 'NOT_FOUND', 'Task not found.');
    const saved = await this.store.save(C.tasks, { ...task, isDeleted: true, deletedAt: this.now(), updatedAt: this.now() });
    await this.recalculateProgress(task.workItemId);
    return saved;
  }

  async listMembers() {
    return (await this.store.list<TeamMember>(C.members)).filter((member) => !member.isDeleted).sort((a, b) => a.name.localeCompare(b.name));
  }

  async getMember(id: string) {
    const member = await this.store.get<TeamMember>(C.members, id);
    if (!member || member.isDeleted) throw new ApiError(404, 'NOT_FOUND', 'Teammate not found.');
    return member;
  }

  async createMember(input: unknown, actorInput: unknown) {
    const data = parse(MemberInputSchema, input);
    const member = newMember(data, this.now());
    await this.store.save(C.members, member);
    const actor = await this.actor(actorInput);
    await this.log(makeActivity({
      eventType: 'teammate_added',
      description: `Added teammate ${member.name}.`,
      actor: { memberId: actor.actorMemberId, displayName: actor.actorDisplayName, identityVerified: actor.identityVerified, actorRole: actor.actorRole },
      actorName: actor.actorDisplayName,
      relatedEntityType: 'member',
      relatedEntityId: member.id,
      now: this.now(),
    }));
    return member;
  }

  async updateMember(id: string, input: unknown) {
    const current = await this.getMember(id);
    const { patch, expectedUpdatedAt } = splitPatch(parse(MemberPatchSchema, input));
    assertUnchanged(current, expectedUpdatedAt, patch, '/api/team-members/:id');
    return this.store.save(C.members, applyDefined(current, { ...patch, updatedAt: this.now() }));
  }

  async deleteMember(id: string, reassignTo: string | null | undefined, actorInput: unknown) {
    const member = await this.getMember(id);
    const tasks = (await this.store.list<Task>(C.tasks)).filter((task) => !task.isDeleted && task.assignedMemberId === id);
    const leading = (await this.store.list<WorkItem>(C.workItems)).filter((item) => !item.isDeleted && (item.projectLeadId === id || item.teamMemberIds.includes(id)));
    if ((tasks.length > 0 || leading.length > 0) && reassignTo === undefined) {
      throw new ApiError(409, 'REASSIGN_REQUIRED', 'This teammate still has work. Reassign it or confirm removal.');
    }
    if (reassignTo) await this.getMember(reassignTo);
    for (const task of tasks) {
      await this.store.save(C.tasks, { ...task, assignedMemberId: reassignTo ?? null, updatedAt: this.now() });
    }
    for (const item of leading) {
      await this.store.save(C.workItems, {
        ...item,
        projectLeadId: item.projectLeadId === id ? reassignTo ?? null : item.projectLeadId,
        teamMemberIds: item.teamMemberIds.filter((memberId) => memberId !== id),
        updatedAt: this.now(),
      });
    }
    const actor = await this.actor(actorInput);
    await this.log(makeActivity({
      eventType: 'teammate_removed',
      description: `Removed teammate ${member.name}.`,
      actor: { memberId: actor.actorMemberId, displayName: actor.actorDisplayName, identityVerified: actor.identityVerified, actorRole: actor.actorRole },
      actorName: actor.actorDisplayName,
      relatedEntityType: 'member',
      relatedEntityId: id,
      now: this.now(),
    }));
    return this.store.save(C.members, { ...member, isDeleted: true, deletedAt: this.now(), updatedAt: this.now() });
  }

  async restoreMember(id: string) {
    const member = await this.store.get<TeamMember>(C.members, id);
    if (!member) throw new ApiError(404, 'NOT_FOUND', 'Teammate not found.');
    return this.store.save(C.members, { ...member, isDeleted: false, deletedAt: null, updatedAt: this.now() });
  }

  async listDocuments(query: Record<string, string | undefined>) {
    let documents = (await this.store.list<DocumentRecord>(C.documents)).filter((document) => document.status === 'ready');
    if (query.deleted === 'true') documents = documents.filter((document) => document.isDeleted);
    else documents = documents.filter((document) => !document.isDeleted);
    if (query.archived === 'true') documents = documents.filter((document) => document.isArchived);
    else if (query.archived !== 'all') documents = documents.filter((document) => !document.isArchived);
    if (query.category) documents = documents.filter((document) => document.category === query.category);
    if (query.subjectId) documents = documents.filter((document) => document.subjectId === query.subjectId);
    if (query.workItemId) documents = documents.filter((document) => document.workItemId === query.workItemId);
    if (query.q) {
      const q = query.q.toLowerCase();
      documents = documents.filter((document) => `${document.displayName} ${document.originalName} ${document.tags.join(' ')}`.toLowerCase().includes(q));
    }
    const sort = query.sort ?? 'newest';
    documents.sort((a, b) => {
      if (sort === 'name') return a.displayName.localeCompare(b.displayName);
      if (sort === 'size') return b.sizeBytes - a.sizeBytes;
      if (sort === 'accessed') return (b.lastAccessedAt ?? '').localeCompare(a.lastAccessedAt ?? '');
      return b.createdAt.localeCompare(a.createdAt);
    });
    return pageItems(documents, Number(query.page ?? 1), Number(query.pageSize ?? 24));
  }

  async createUpload(input: unknown, actorInput: unknown) {
    const data = parse(DocumentMetaSchema, input);
    const settings = await this.settings();
    const maxBytes = Math.min(settings.maxFileSizeMb, this.config.maxFileSizeMb) * 1024 * 1024;
    const header = decodeHeader(data.headerBase64);
    const scan = await this.scan({ fileName: data.originalName, mimeType: data.mimeType ?? '', bytes: header, sizeBytes: data.sizeBytes, maxBytes });
    if (!scan.extension) throw new ApiError(400, 'FILE_REJECTED', 'The file type could not be determined.');
    if (data.subjectId) await this.getSubject(data.subjectId);
    if (data.workItemId) await this.getWorkItem(data.workItemId);
    const subject = data.subjectId ? await this.store.get<Subject>(C.subjects, data.subjectId) : null;
    const actor = await this.actor(actorInput);
    const document = newDocument({
      ...data,
      mimeType: scan.mimeType,
      path: 'pending',
      storageMode: this.storageMode,
      actor: { memberId: actor.actorMemberId, displayName: actor.actorDisplayName },
    }, this.now());
    const objectPath = PENDING_UPLOAD_PREFIX + buildObjectPath({
      subjectCode: subject?.code,
      workItemId: data.workItemId,
      category: data.category,
      documentId: document.id,
      fileName: `${document.id}-v1-${data.originalName}`,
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
      warning: usage + data.sizeBytes > settings.storageSoftLimitMb * 1024 * 1024 ? 'This upload crosses the workspace storage soft limit.' : null,
    };
  }

  async completeUpload(id: string, actorInput: unknown) {
    const document = await this.store.get<DocumentRecord>(C.documents, id);
    if (!document) throw new ApiError(404, 'NOT_FOUND', 'Document not found.');
    const path = document.pendingPath || document.storageObjectPath;
    const stat = await this.objects.stat(path);
    if (!stat) {
      await this.store.save(C.documents, { ...document, status: 'failed', updatedAt: this.now() });
      throw new ApiError(400, 'UPLOAD_INCOMPLETE', 'The stored object was not found. Upload the file, then confirm it.');
    }
    if (stat.size !== document.pendingSizeBytes) {
      await this.rejectPending(document, path, 'Uploaded size did not match the declared size.');
    }
    const bytes = await this.objects.read(path);
    if (!bytes) return this.rejectPending(document, path, 'The stored object could not be read.');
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
        expectedChecksumSha256: document.pendingChecksumSha256 ?? null,
      });
    } catch (error) {
      const message = error instanceof ApiError ? error.message : 'The uploaded file failed validation.';
      return this.rejectPending(document, path, message);
    }
    const wasReplace = document.status === 'ready' && document.pendingPath && document.pendingPath !== document.storageObjectPath;
    let versions = await this.versionsFor(id);
    if (wasReplace) {
      const version: DocumentVersion = {
        id: createId('ver'),
        documentId: id,
        version: document.version,
        storageObjectPath: document.storageObjectPath,
        sizeBytes: document.sizeBytes,
        mimeType: document.mimeType,
        originalName: document.originalName,
        checksumSha256: document.checksumSha256 ?? null,
        category: document.category,
        subjectId: document.subjectId,
        workItemId: document.workItemId,
        objectVersion: objectVersionFromPath(document.storageObjectPath, id, document.version),
        uploadedByLabel: document.uploadedByLabel,
        createdAt: this.now(),
      };
      await this.store.save(C.versions, version);
      versions = [version, ...versions];
    }
    const actor = await this.actor(actorInput);
    const ready: DocumentRecord = {
      ...document,
      status: 'ready',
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
      updatedAt: this.now(),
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
        } catch { /* Preserve the original storage object even if Firestore is still unavailable. */ }
      } else {
        try { await this.store.remove(C.documents, id); } catch { /* The upload object is already cleaned up. */ }
      }
      throw error;
    }
    await this.trimVersions(versions);
    await this.log(makeActivity({
      eventType: wasReplace ? 'document_replaced' : 'document_uploaded',
      description: `${wasReplace ? 'Replaced' : 'Uploaded'} “${ready.displayName}”.`,
      actor: { memberId: actor.actorMemberId, displayName: actor.actorDisplayName, identityVerified: actor.identityVerified, actorRole: actor.actorRole },
      actorName: actor.actorDisplayName,
      relatedEntityType: 'document',
      relatedEntityId: id,
      relatedSubjectId: ready.subjectId,
      now: this.now(),
    }));
    return ready;
  }

  async replaceUpload(id: string, input: unknown) {
    const current = await this.readyDocument(id);
    const replacement = parse(DocumentMetaSchema, input);
    const data = parse(DocumentMetaSchema, { ...replacement, displayName: current.displayName, category: current.category, subjectId: current.subjectId, workItemId: current.workItemId });
    const settings = await this.settings();
    const maxBytes = Math.min(settings.maxFileSizeMb, this.config.maxFileSizeMb) * 1024 * 1024;
    const header = decodeHeader(data.headerBase64);
    const scan = await this.scan({ fileName: data.originalName, mimeType: data.mimeType ?? '', bytes: header, sizeBytes: data.sizeBytes, maxBytes });
    const subject = current.subjectId ? await this.store.get<Subject>(C.subjects, current.subjectId) : null;
    const path = PENDING_UPLOAD_PREFIX + buildObjectPath({
      subjectCode: subject?.code,
      workItemId: current.workItemId,
      category: current.category,
      documentId: current.id,
      fileName: `${current.id}-v${current.version + 1}-${data.originalName}`,
    });
    const pending: DocumentRecord = {
      ...current,
      pendingPath: path,
      pendingOriginalName: data.originalName,
      pendingMimeType: scan.mimeType,
      pendingSizeBytes: data.sizeBytes,
      pendingChecksumSha256: data.checksumSha256 ?? null,
      updatedAt: this.now(),
    };
    await this.store.save(C.documents, pending);
    const uploadUrl = await this.objects.createUploadUrl(path, scan.mimeType, this.config.uploadExpirySeconds);
    return { document: pending, uploadUrl };
  }

  async download(id: string, disposition: 'inline' | 'attachment', versionId?: string) {
    const document = await this.readyDocument(id);
    let path = document.storageObjectPath;
    let fileName = document.originalName;
    if (versionId) {
      const version = (await this.versionsFor(id)).find((item) => item.id === versionId);
      if (!version) throw new ApiError(404, 'NOT_FOUND', 'Version not found.');
      path = version.storageObjectPath;
      fileName = version.originalName;
    } else {
      await this.store.save(C.documents, { ...document, lastAccessedAt: this.now() });
    }
    const url = await this.objects.createDownloadUrl(path, fileName, disposition, this.config.downloadExpirySeconds);
    return { url, fileName, expiresInSeconds: this.config.downloadExpirySeconds };
  }

  async updateDocument(id: string, input: DocumentPatch) {
    const document = await this.readyDocument(id);
    const { patch, expectedUpdatedAt } = splitPatch(parse(DocumentPatchSchema, input));
    assertUnchanged(document, expectedUpdatedAt, patch, '/api/documents/:id');
    if (patch.displayName !== undefined && !patch.displayName.trim()) throw new ApiError(400, 'VALIDATION_ERROR', 'A document needs a name.');
    const next = {
      ...document,
      displayName: patch.displayName?.trim() || document.displayName,
      description: patch.description ?? document.description,
      tags: patch.tags ?? document.tags,
      subjectId: patch.subjectId === undefined ? document.subjectId : patch.subjectId,
      workItemId: patch.workItemId === undefined ? document.workItemId : patch.workItemId,
      isArchived: patch.isArchived ?? document.isArchived,
      archivedAt: patch.isArchived ? document.archivedAt ?? this.now() : patch.isArchived === false ? null : document.archivedAt,
      updatedAt: this.now(),
    };
    return this.store.save(C.documents, next);
  }

  async deleteDocument(id: string, actorInput: unknown, purge = false) {
    const document = await this.store.get<DocumentRecord>(C.documents, id);
    if (!document) throw new ApiError(404, 'NOT_FOUND', 'Document not found.');
    if (purge) {
      await this.objects.delete(document.storageObjectPath);
      if (document.pendingPath) await this.objects.delete(document.pendingPath);
      for (const version of await this.versionsFor(id)) {
        await this.objects.delete(version.storageObjectPath);
        await this.store.remove(C.versions, version.id);
      }
      await this.store.remove(C.documents, id);
      return { id, purged: true };
    }
    const actor = await this.actor(actorInput);
    await this.log(makeActivity({
      eventType: 'document_deleted',
      description: `Moved “${document.displayName}” to trash.`,
      actor: { memberId: actor.actorMemberId, displayName: actor.actorDisplayName, identityVerified: actor.identityVerified, actorRole: actor.actorRole },
      actorName: actor.actorDisplayName,
      relatedEntityType: 'document',
      relatedEntityId: id,
      relatedSubjectId: document.subjectId,
      now: this.now(),
    }));
    return this.store.save(C.documents, { ...document, isDeleted: true, deletedAt: this.now(), updatedAt: this.now() });
  }

  async restoreDocument(id: string) {
    const document = await this.store.get<DocumentRecord>(C.documents, id);
    if (!document) throw new ApiError(404, 'NOT_FOUND', 'Document not found.');
    return this.store.save(C.documents, { ...document, isDeleted: false, deletedAt: null, updatedAt: this.now() });
  }

  async versions(id: string) {
    await this.readyDocument(id);
    return this.versionsFor(id);
  }

  async restoreVersion(id: string, versionId: string, actorInput: unknown) {
    const document = await this.readyDocument(id);
    const version = (await this.versionsFor(id)).find((item) => item.id === versionId);
    if (!version) throw new ApiError(404, 'NOT_FOUND', 'Version not found.');
    const previous: DocumentVersion = {
      id: createId('ver'),
      documentId: id,
      version: document.version,
      storageObjectPath: document.storageObjectPath,
      sizeBytes: document.sizeBytes,
      mimeType: document.mimeType,
      originalName: document.originalName,
      checksumSha256: document.checksumSha256 ?? null,
      category: document.category,
      workItemId: document.workItemId,
      objectVersion: objectVersionFromPath(document.storageObjectPath, id, document.version),
      uploadedByLabel: document.uploadedByLabel,
      createdAt: this.now(),
    };
    await this.store.save(C.versions, previous);
    await this.store.remove(C.versions, version.id);
    const actor = await this.actor(actorInput);
    const next: DocumentRecord = {
      ...document,
      storageObjectPath: version.storageObjectPath,
      sizeBytes: version.sizeBytes,
      mimeType: version.mimeType,
      originalName: version.originalName,
      version: document.version + 1,
      checksumSha256: version.checksumSha256 ?? null,
      uploadedByLabel: actor.actorDisplayName,
      updatedAt: this.now(),
    };
    await this.store.save(C.documents, next);
    await this.log(makeActivity({
      eventType: 'document_replaced',
      description: `Restored an earlier version of “${document.displayName}”.`,
      actor: { memberId: actor.actorMemberId, displayName: actor.actorDisplayName, identityVerified: actor.identityVerified, actorRole: actor.actorRole },
      actorName: actor.actorDisplayName,
      relatedEntityType: 'document',
      relatedEntityId: id,
      relatedSubjectId: document.subjectId,
      now: this.now(),
    }));
    return next;
  }

  async listTemplates() {
    return (await this.store.list<TemplateRecord>(C.templates)).filter((template) => !template.isDeleted).sort((a, b) => a.name.localeCompare(b.name));
  }

  async createTemplate(input: unknown, actorInput: unknown) {
    const data = parse(TemplateInputSchema, input);
    if (data.subjectId) await this.getSubject(data.subjectId);
    const template = newTemplate(data, this.now());
    await this.store.save(C.templates, template);
    const actor = await this.actor(actorInput);
    await this.log(makeActivity({
      eventType: 'template_added',
      description: `Added template “${template.name}”.`,
      actor: { memberId: actor.actorMemberId, displayName: actor.actorDisplayName, identityVerified: actor.identityVerified, actorRole: actor.actorRole },
      actorName: actor.actorDisplayName,
      relatedEntityType: 'template',
      relatedEntityId: template.id,
      relatedSubjectId: template.subjectId,
      now: this.now(),
    }));
    return template;
  }

  async updateTemplate(id: string, input: unknown) {
    const current = await this.store.get<TemplateRecord>(C.templates, id);
    if (!current || current.isDeleted) throw new ApiError(404, 'NOT_FOUND', 'Template not found.');
    const { patch, expectedUpdatedAt } = splitPatch(parse(TemplatePatchSchema, input));
    assertUnchanged(current, expectedUpdatedAt, patch, '/api/templates/:id');
    const next = applyDefined<TemplateRecord>(current, { ...patch, updatedAt: this.now() } as Partial<TemplateRecord>);
    if (patch.checklistItems) {
      next.checklistItems = patch.checklistItems.map((item) => ({
        id: item.id ?? createId('item'),
        label: item.label,
        done: item.done ?? false,
        group: item.group ?? '',
      }));
    }
    return this.store.save(C.templates, next);
  }

  async deleteTemplate(id: string) {
    const current = await this.store.get<TemplateRecord>(C.templates, id);
    if (!current || current.isDeleted) throw new ApiError(404, 'NOT_FOUND', 'Template not found.');
    return this.store.save(C.templates, { ...current, isDeleted: true, deletedAt: this.now(), updatedAt: this.now() });
  }

  async restoreTemplate(id: string) {
    const current = await this.store.get<TemplateRecord>(C.templates, id);
    if (!current) throw new ApiError(404, 'NOT_FOUND', 'Template not found.');
    return this.store.save(C.templates, { ...current, isDeleted: false, deletedAt: null, updatedAt: this.now() });
  }

  async listChecklists(workItemId?: string) {
    return (await this.store.list<Checklist>(C.checklists)).filter((list) => !list.isDeleted && (!workItemId || list.workItemId === workItemId));
  }

  async createChecklist(input: unknown, actorInput: unknown) {
    const data = parse(ChecklistInputSchema, input);
    if (data.workItemId) await this.getWorkItem(data.workItemId);
    const checklist = newChecklist(data, this.now());
    await this.store.save(C.checklists, checklist);
    const actor = await this.actor(actorInput);
    await this.log(makeActivity({
      eventType: 'checklist_updated',
      description: `Added checklist “${checklist.title}”.`,
      actor: { memberId: actor.actorMemberId, displayName: actor.actorDisplayName, identityVerified: actor.identityVerified, actorRole: actor.actorRole },
      actorName: actor.actorDisplayName,
      relatedEntityType: 'checklist',
      relatedEntityId: checklist.id,
      now: this.now(),
    }));
    return checklist;
  }

  async updateChecklist(id: string, input: unknown) {
    const current = await this.store.get<Checklist>(C.checklists, id);
    if (!current || current.isDeleted) throw new ApiError(404, 'NOT_FOUND', 'Checklist not found.');
    const { patch, expectedUpdatedAt } = splitPatch(parse(ChecklistPatchSchema, input));
    assertUnchanged(current, expectedUpdatedAt, patch, '/api/checklists/:id');
    const next = applyDefined<Checklist>(current, { ...patch, updatedAt: this.now() } as Partial<Checklist>);
    if (patch.items) {
      next.items = patch.items.map((item) => ({ id: item.id ?? createId('item'), label: item.label, done: item.done ?? false, group: item.group ?? '' }));
    }
    return this.store.save(C.checklists, next);
  }

  async listActivities(query: Record<string, string | undefined>) {
    let items = await this.store.list<Activity>(C.activities);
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
    return (await this.store.list<AppNotification>(C.notifications)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async dismissNotification(dedupeKey: string, title: string, body: string, href: string) {
    const existing = (await this.store.list<AppNotification>(C.notifications)).find((item) => item.dedupeKey === dedupeKey);
    const notification: AppNotification = existing ?? {
      id: createId('note'),
      title,
      body,
      severity: 'info',
      href,
      dedupeKey,
      readAt: null,
      createdAt: this.now(),
    };
    notification.readAt = this.now();
    return this.store.save(C.notifications, notification);
  }

  async analytics(query: Record<string, string | undefined>) {
    const snapshot = await this.snapshot();
    return buildAnalytics(snapshot, new Date(), { subjectId: query.subjectId, from: query.from, to: query.to });
  }

  async search(q: string) {
    return searchWorkspace(await this.snapshot(), q);
  }

  async exportWorkspace() {
    return buildExport(await this.snapshot(), this.now());
  }

  private async archiveBytes(snapshot: WorkspaceSnapshot, id: string, createdAt: string, expiresAt: string, reason: string) {
    const settings = await this.settings();
    const maxBytes = Math.min(settings.maxFileSizeMb, this.config.maxFileSizeMb) * 1024 * 1024;
    const codeById = new Map((snapshot.subjects ?? []).map((subject) => [subject.id, subject.code]));
    const files: BackupFileEntry[] = [];
    const documents: BackupDocumentEntry[] = [];
    const versions: BackupVersionEntry[] = [];
    const bytesBySha = new Map<string, Uint8Array>();

    const register = async (fileName: string, mimeType: string, path: string, expectedChecksumSha256: string | null | undefined) => {
      const bytes = await this.objects.read(path);
      if (!bytes) throw new ApiError(400, 'BACKUP_PREFLIGHT_FAILED', `Backup preflight could not read ${fileName}.`);
      let result;
      try {
        result = await this.scan({
          fileName,
          mimeType,
          bytes,
          sizeBytes: bytes.byteLength,
          maxBytes,
          expectedChecksumSha256: expectedChecksumSha256 ?? null,
        });
      } catch (error) {
        const message = error instanceof ApiError ? error.message : 'The file failed signature validation.';
        throw new ApiError(400, 'BACKUP_PREFLIGHT_FAILED', `Backup preflight rejected ${fileName}: ${message}`);
      }
      const sha256 = result.checksumSha256;
      if (!bytesBySha.has(sha256)) {
        bytesBySha.set(sha256, bytes);
        files.push({ sha256, sizeBytes: bytes.byteLength, mimeType: result.mimeType, originalName: fileName });
      }
      return { sha256, sizeBytes: bytes.byteLength };
    };

    for (const document of snapshot.documents ?? []) {
      if (document.status !== 'ready') continue;
      const archive = await register(document.originalName, document.mimeType, document.storageObjectPath, document.checksumSha256);
      documents.push({
        record: {
          ...document,
          storageObjectPath: canonicalDocumentPath(document, codeById.get(document.subjectId ?? '') ?? null),
          sizeBytes: archive.sizeBytes,
          checksumSha256: archive.sha256,
          pendingChecksumSha256: null,
        },
        sha256: archive.sha256,
        objectVersion: document.version,
      });
    }
    for (const version of snapshot.versions ?? []) {
      const archive = await register(version.originalName, version.mimeType, version.storageObjectPath, version.checksumSha256);
      versions.push({
        record: {
          ...version,
          storageObjectPath: canonicalVersionPath(version, codeById.get(version.subjectId ?? '') ?? null),
          sizeBytes: archive.sizeBytes,
          checksumSha256: archive.sha256,
        },
        sha256: archive.sha256,
        objectVersion: objectVersionFromPath(version.storageObjectPath, version.documentId, version.version + 1),
      });
    }
    const manifest = buildManifest({ backupId: id, reason, createdAt, expiresAt, files, documents, versions, snapshot });
    return { manifest, bytesBySha };
  }

  async createBackup(reason = 'manual', options: { includeBytes?: boolean } = {}) {
    const id = createId('bak');
    const normalizedReason = String(reason).slice(0, 80);
    const createdAt = this.now();
    const expiresAt = new Date(Date.parse(createdAt) + this.config.backupRetentionDays * 86_400_000).toISOString();
    const includeBytes = options.includeBytes ?? this.config.backupIncludeBytes;
    const snapshot = await this.snapshot();

    if (!includeBytes) {
      const backup: WorkspaceBackup = { id, reason: normalizedReason, createdAt, expiresAt, includeBytes: false, snapshot };
      await this.store.save(B.backups, backup);
      return { id, reason: normalizedReason, createdAt, expiresAt, includeBytes: false, fileCount: 0, byteCount: 0 };
    }

    try {
      const { manifest, bytesBySha } = await this.archiveBytes(snapshot, id, createdAt, expiresAt, normalizedReason);
      for (const file of manifest.files) {
        const bytes = bytesBySha.get(file.sha256);
        if (!bytes) throw new ApiError(400, 'BACKUP_PREFLIGHT_FAILED', `Archive bytes missing for ${file.originalName}.`);
        await this.objects.save(archivedFilePath(id, file.sha256), bytes, file.mimeType);
      }
      await this.objects.save(manifestPath(id), Buffer.from(canonicalJson(manifest), 'utf8'), 'application/json');
      const byteCount = manifest.files.reduce((sum, file) => sum + file.sizeBytes, 0);
      const backup: WorkspaceBackup = {
        id,
        reason: normalizedReason,
        createdAt,
        expiresAt,
        includeBytes: true,
        archivePrefix: backupPrefix(id),
        manifestPath: manifestPath(id),
        checksumSha256: manifest.checksumSha256 ?? null,
        fileCount: manifest.files.length,
        byteCount,
      };
      await this.store.save(B.backups, backup);
      return {
        id,
        reason: normalizedReason,
        createdAt,
        expiresAt,
        includeBytes: true,
        archivePrefix: backup.archivePrefix,
        manifestPath: backup.manifestPath,
        checksumSha256: backup.checksumSha256,
        fileCount: manifest.files.length,
        byteCount,
      };
    } catch (error) {
      await this.objects.deletePrefix(backupPrefix(id), { versions: true }).catch(() => undefined);
      await this.store.remove(B.backups, id).catch(() => undefined);
      throw error;
    }
  }

  async listBackups() {
    const backups = await this.store.list<WorkspaceBackup>(B.backups);
    return backups
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((backup) => ({
        id: backup.id,
        reason: backup.reason,
        createdAt: backup.createdAt,
        expiresAt: backup.expiresAt,
        includeBytes: backup.includeBytes ?? false,
        fileCount: backup.fileCount ?? 0,
        byteCount: backup.byteCount ?? 0,
      }));
  }

  async backupPolicy(): Promise<BackupPolicyReport> {
    try {
      const found = await this.objects.bucketExists();
      const metadata = found ? await this.objects.describeBucket() : null;
      return analyzeBackupPolicy(this.config, found, metadata, this.now());
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const report = analyzeBackupPolicy(this.config, false, null, this.now());
      report.findings.unshift({ code: 'BUCKET_METADATA_UNAVAILABLE', level: 'error', message: `Bucket metadata could not be read: ${detail}` });
      report.ok = false;
      return report;
    }
  }

  async restoreBackup(id: string, options: { dryRun?: boolean } = {}): Promise<RestoreBackupResult> {
    this.activeRestores.add(id);
    try {
      const backup = await this.store.get<WorkspaceBackup>(B.backups, id);
      if (!backup) throw new ApiError(404, 'NOT_FOUND', 'Backup not found.');
      if (Date.parse(backup.expiresAt) <= Date.now()) throw new ApiError(410, 'BACKUP_EXPIRED', 'This backup has expired.');

      if (!backup.manifestPath) {
        if (!backup.snapshot) throw new ApiError(400, 'BACKUP_INVALID', 'The backup has neither a snapshot nor an archive manifest.');
        if (options.dryRun) {
          return { restored: false, backupId: id, skippedCloudFiles: 0, verifiedFiles: 0, byteCount: 0, restoredCount: 0, counts: { restored: 0, skippedCloudFiles: 0, verifiedFiles: 0, byteCount: 0 }, dryRun: true };
        }
        await this.createBackup('before_restore');
        const skippedCloudFiles = await this.applySnapshot(backup.snapshot);
        return { restored: true, backupId: id, skippedCloudFiles, verifiedFiles: 0, byteCount: 0, restoredCount: 0, counts: { restored: 0, skippedCloudFiles, verifiedFiles: 0, byteCount: 0 } };
      }

      const manifestBytes = await this.objects.read(backup.manifestPath);
      if (!manifestBytes) throw new ApiError(404, 'NOT_FOUND', 'Backup archive manifest not found.');
      let manifest: BackupManifest;
      try {
        manifest = readManifest(manifestBytes);
      } catch (error) {
        throw new ApiError(400, 'BACKUP_INVALID', error instanceof Error ? error.message : 'The backup manifest could not be verified.');
      }
      if (manifest.backupId !== id || (backup.checksumSha256 && backup.checksumSha256 !== manifest.checksumSha256)) {
        throw new ApiError(400, 'BACKUP_INVALID', 'The backup manifest does not match its metadata pointer.');
      }
      const bytesBySha = new Map<string, Uint8Array>();
      for (const file of manifest.files) {
        if (!/^[a-f0-9]{64}$/.test(file.sha256)) throw new ApiError(400, 'BACKUP_INVALID', 'The manifest contains an invalid file checksum.');
        const bytes = await this.objects.read(archivedFilePath(id, file.sha256));
        if (!bytes) throw new ApiError(400, 'BACKUP_INVALID', `Archive bytes missing for ${file.originalName}.`);
        try {
          await this.scan({
            fileName: file.originalName,
            mimeType: file.mimeType,
            bytes,
            sizeBytes: file.sizeBytes,
            maxBytes: this.config.maxFileSizeMb * 1024 * 1024,
            expectedChecksumSha256: file.sha256,
          });
        } catch (error) {
          const message = error instanceof ApiError ? error.message : 'The file failed validation.';
          throw new ApiError(400, 'BACKUP_INVALID', `Archive verification failed for ${file.originalName}: ${message}`);
        }
        bytesBySha.set(file.sha256, bytes);
      }
      const byteCount = manifest.files.reduce((sum, file) => sum + file.sizeBytes, 0);
      const restoredCount = manifest.documents.length + manifest.versions.length;
      if (options.dryRun) {
        return { restored: false, backupId: id, skippedCloudFiles: 0, verifiedFiles: manifest.files.length, byteCount, restoredCount, counts: { restored: restoredCount, skippedCloudFiles: 0, verifiedFiles: manifest.files.length, byteCount }, dryRun: true };
      }
      const safety = await this.createBackup('before_restore');
      const applied = await this.applyArchive(manifest, bytesBySha);
      return {
        restored: true,
        backupId: id,
        skippedCloudFiles: 0,
        verifiedFiles: manifest.files.length,
        byteCount,
        restoredCount: applied,
        counts: { restored: applied, skippedCloudFiles: 0, verifiedFiles: manifest.files.length, byteCount },
        safetyBackupId: safety.id,
      };
    } finally {
      this.activeRestores.delete(id);
    }
  }

  async cleanupBackups() {
    const now = Date.now();
    const backups = await this.store.list<WorkspaceBackup>(B.backups);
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
    const cutoff = new Date(Date.now() - this.config.pendingUploadTtlSeconds * 1000);
    const documents = await this.store.list<DocumentRecord>(C.documents);
    const versions = await this.store.list<DocumentVersion>(C.versions);
    const preservePaths = new Set<string>();
    for (const document of documents) {
      if (document.status === 'ready') preservePaths.add(document.storageObjectPath);
      else if (document.status === 'pending' && document.pendingPath && Date.parse(document.updatedAt) > cutoff.getTime()) preservePaths.add(document.pendingPath);
    }
    for (const version of versions) preservePaths.add(version.storageObjectPath);
    const stale = documents.filter((document) => document.status === 'pending' && Date.parse(document.updatedAt) <= cutoff.getTime());
    const deletedPaths = new Set<string>();
    for (const document of stale) {
      await this.store.save(C.documents, {
        ...document,
        status: 'failed',
        pendingPath: null,
        pendingOriginalName: null,
        pendingMimeType: null,
        pendingSizeBytes: null,
        pendingChecksumSha256: null,
        updatedAt: now,
      });
      for (const path of [document.pendingPath, document.storageObjectPath]) {
        if (path?.startsWith(PENDING_UPLOAD_PREFIX) && !preservePaths.has(path)) {
          await this.objects.delete(path);
          deletedPaths.add(path);
        }
      }
    }
    const storage = await this.objects.cleanupExpiredUploads?.({ now: new Date(now), cutoff, preservePaths }) ?? { deletedPaths: [] as string[], expiredTokens: 0 };
    for (const path of storage.deletedPaths) deletedPaths.add(path);
    return {
      markedFailed: stale.length,
      deletedPaths: deletedPaths.size,
      expiredTokens: storage.expiredTokens,
      ttlSeconds: this.config.pendingUploadTtlSeconds,
      cutoff: cutoff.toISOString(),
    };
  }

  async maintenanceCleanup() {
    const backups = await this.cleanupBackups();
    const uploads = await this.cleanupPendingUploads();
    const audit = await this.audit?.cleanup();
    return { backups, uploads, ...(audit ? { audit } : {}) };
  }

  async importWorkspace(body: { confirm?: string; snapshot?: WorkspaceSnapshot }) {
    if (body.confirm !== 'REPLACE WORKSPACE') throw new ApiError(400, 'CONFIRMATION_REQUIRED', 'Type REPLACE WORKSPACE to import over the current records.');
    const snapshot = body.snapshot;
    if (!snapshot?.subjects || !snapshot.workItems || !snapshot.settings) throw new ApiError(400, 'VALIDATION_ERROR', 'The backup is missing workspace records.');
    await this.createBackup('before_import');
    if (this.cloudStorage) {
      const currentDocuments = await this.store.list<DocumentRecord>(C.documents);
      const currentVersions = await this.store.list<DocumentVersion>(C.versions);
      for (const document of currentDocuments) {
        await this.objects.delete(document.storageObjectPath);
        if (document.pendingPath) await this.objects.delete(document.pendingPath);
      }
      for (const version of currentVersions) await this.objects.delete(version.storageObjectPath);
    }
    const skippedCloudFiles = await this.applySnapshot(snapshot, { canonicalizePaths: true });
    return { imported: true, skippedCloudFiles };
  }

  async seedDemo(actorInput: unknown) {
    const bundle = buildSemesterSeed(new Date());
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
    if (!(await this.store.get(C.settings, 'workspace'))) await this.store.save(C.settings, bundle.snapshot.settings);
    const actor = await this.actor(actorInput);
    await this.log(makeActivity({
      eventType: 'workspace_imported',
      description: 'Loaded the Semester 5 demonstration workspace.',
      actor: { memberId: actor.actorMemberId, displayName: actor.actorDisplayName, identityVerified: actor.identityVerified, actorRole: actor.actorRole },
      actorName: actor.actorDisplayName,
      relatedEntityType: 'workspace',
      relatedEntityId: 'workspace',
      now: this.now(),
    }));
    return { seeded: true };
  }

  async resetDemo() {
    await this.createBackup('before_demo_reset');
    for (const collection of Object.values(C)) {
      const rows = await this.store.list<{ id: string; isDemo?: boolean; storageObjectPath?: string }>(collection);
      for (const row of rows) {
        if (row.isDemo) {
          if (row.storageObjectPath) await this.objects.delete(row.storageObjectPath);
          await this.store.remove(collection, row.id);
        }
      }
    }
    return this.seedDemo({});
  }

  async clearWorkspace(confirm?: string) {
    if (confirm !== 'CLEAR WORKSPACE') throw new ApiError(400, 'CONFIRMATION_REQUIRED', 'Type CLEAR WORKSPACE to remove the shared records.');
    await this.createBackup('before_clear');
    const documents = await this.store.list<DocumentRecord>(C.documents);
    const versions = await this.store.list<DocumentVersion>(C.versions);
    for (const document of documents) {
      await this.objects.delete(document.storageObjectPath);
      if (document.pendingPath) await this.objects.delete(document.pendingPath);
    }
    for (const version of versions) await this.objects.delete(version.storageObjectPath);
    await this.clearCollections();
    await this.store.save(C.settings, defaultSettings(this.now()));
    return { cleared: true };
  }

  private async clearCollections() {
    for (const collection of Object.values(C)) {
      const rows = await this.store.list<{ id: string }>(collection);
      for (const row of rows) await this.store.remove(collection, row.id);
    }
  }

  private async applySnapshot(snapshot: WorkspaceSnapshot, options: { canonicalizePaths?: boolean } = {}) {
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
          storageObjectPath: canonicalDocumentPath(document, codeById.get(document.subjectId ?? '') ?? null),
        } : document);
      }
      for (const version of snapshot.versions ?? []) {
        await this.store.save(C.versions, codeById ? {
          ...version,
          storageObjectPath: canonicalVersionPath(version, codeById.get(version.subjectId ?? '') ?? null),
        } : version);
      }
    }
    for (const template of snapshot.templates ?? []) await this.store.save(C.templates, template);
    for (const checklist of snapshot.checklists ?? []) await this.store.save(C.checklists, checklist);
    for (const activity of snapshot.activities ?? []) await this.store.save(C.activities, activity);
    await this.store.save(C.settings, { ...defaultSettings(this.now()), ...snapshot.settings, id: 'workspace' });
    return this.cloudStorage && snapshot.documents ? snapshot.documents.length : 0;
  }

  private async applyArchive(manifest: BackupManifest, bytesBySha: Map<string, Uint8Array>) {
    const snapshot = manifest.snapshot;
    await this.clearCollections();
    for (const subject of snapshot.subjects) await this.store.save(C.subjects, subject);
    for (const item of snapshot.workItems) await this.store.save(C.workItems, item);
    for (const task of snapshot.tasks ?? []) await this.store.save(C.tasks, task);
    for (const member of snapshot.members ?? []) await this.store.save(C.members, member);

    const subjects = await this.store.list<Subject>(C.subjects);
    const codeById = new Map(subjects.map((subject) => [subject.id, subject.code]));
    const writes: { path: string; sha256: string; mimeType: string; fileName: string }[] = [];
    const documentRecords: DocumentRecord[] = [];
    const versionRecords: DocumentVersion[] = [];

    for (const entry of manifest.documents) {
      const path = canonicalDocumentPath(entry.record, codeById.get(entry.record.subjectId ?? '') ?? null);
      const bytes = bytesBySha.get(entry.sha256);
      if (!bytes) throw new ApiError(400, 'BACKUP_INVALID', `Restore bytes missing for ${entry.record.originalName}.`);
      writes.push({ path, sha256: entry.sha256, mimeType: entry.record.mimeType, fileName: entry.record.originalName });
      documentRecords.push({
        ...entry.record,
        storageObjectPath: path,
        sizeBytes: bytes.byteLength,
        checksumSha256: entry.sha256,
        pendingChecksumSha256: null,
      });
    }
    for (const entry of manifest.versions) {
      const path = canonicalVersionPath(entry.record, codeById.get(entry.record.subjectId ?? '') ?? null);
      const bytes = bytesBySha.get(entry.sha256);
      if (!bytes) throw new ApiError(400, 'BACKUP_INVALID', `Restore bytes missing for ${entry.record.originalName}.`);
      writes.push({ path, sha256: entry.sha256, mimeType: entry.record.mimeType, fileName: entry.record.originalName });
      versionRecords.push({
        ...entry.record,
        storageObjectPath: path,
        sizeBytes: bytes.byteLength,
        checksumSha256: entry.sha256,
        objectVersion: entry.objectVersion,
      });
    }

    for (const write of writes) {
      const bytes = bytesBySha.get(write.sha256);
      if (!bytes) throw new ApiError(400, 'BACKUP_INVALID', `Restore bytes missing for ${write.path}.`);
      await this.objects.save(write.path, bytes, write.mimeType);
    }
    for (const write of writes) {
      const stored = await this.objects.read(write.path);
      if (!stored) throw new ApiError(400, 'BACKUP_INVALID', `Restored object was not found at ${write.path}.`);
      try {
        await this.scan({
          fileName: write.fileName,
          mimeType: write.mimeType,
          bytes: stored,
          sizeBytes: stored.byteLength,
          maxBytes: this.config.maxFileSizeMb * 1024 * 1024,
          expectedChecksumSha256: write.sha256,
        });
      } catch (error) {
        const message = error instanceof ApiError ? error.message : 'The restored file failed validation.';
        throw new ApiError(400, 'BACKUP_INVALID', `Restored verification failed for ${write.path}: ${message}`);
      }
    }

    for (const record of documentRecords) await this.store.save(C.documents, record);
    for (const record of versionRecords) await this.store.save(C.versions, record);
    for (const template of snapshot.templates ?? []) await this.store.save(C.templates, template);
    for (const checklist of snapshot.checklists ?? []) await this.store.save(C.checklists, checklist);
    for (const activity of snapshot.activities ?? []) await this.store.save(C.activities, activity);
    await this.store.save(C.settings, { ...defaultSettings(this.now()), ...snapshot.settings, id: 'workspace' });
    return writes.length;
  }

  private async readyDocument(id: string) {
    const document = await this.store.get<DocumentRecord>(C.documents, id);
    if (!document || document.status !== 'ready' || document.isDeleted) throw new ApiError(404, 'NOT_FOUND', 'Document not found.');
    return document;
  }

  private async versionsFor(id: string) {
    return (await this.store.list<DocumentVersion>(C.versions))
      .filter((version) => version.documentId === id)
      .sort((a, b) => b.version - a.version);
  }

  private async trimVersions(versions: DocumentVersion[]) {
    const settings = await this.settings();
    const extra = versions.slice(settings.maxRetainedVersions);
    for (const version of extra) {
      await this.objects.delete(version.storageObjectPath);
      await this.store.remove(C.versions, version.id);
    }
  }

  private async usageBytes() {
    const documents = await this.store.list<DocumentRecord>(C.documents);
    const versions = await this.store.list<DocumentVersion>(C.versions);
    return documents.reduce((sum, document) => sum + (document.status === 'ready' ? document.sizeBytes : 0), 0) + versions.reduce((sum, version) => sum + version.sizeBytes, 0);
  }

  private async recalculateProgress(workItemId: string) {
    const item = await this.store.get<WorkItem>(C.workItems, workItemId);
    if (!item) return;
    const tasks = (await this.store.list<Task>(C.tasks)).filter((task) => task.workItemId === workItemId);
    const progress = progressFromTasks(tasks);
    if (progress == null) return;
    await this.store.save(C.workItems, { ...item, progress, updatedAt: this.now() });
  }

  private async assertMembers(ids: string[], leadId: string | null) {
    const members = await this.listMembers();
    const known = new Set(members.map((member) => member.id));
    for (const id of [...ids, ...(leadId ? [leadId] : [])]) {
      if (!known.has(id)) throw new ApiError(400, 'VALIDATION_ERROR', 'Choose teammates from the directory.');
    }
  }
}
