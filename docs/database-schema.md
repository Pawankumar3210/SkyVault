# Firestore data schema

All data lives in the default Firestore database. IDs are also document IDs. ISO date strings are accepted by the service and persisted as Firestore timestamps for known timestamp fields. Byte contents are not embedded in Firestore; byte-inclusive backups keep only a small pointer here and store the archive in Cloud Storage under `backups/{id}/`.

| Collection | Record | Main fields |
|---|---|---|
| `subjects` | Subject | `id`, `name`, `code`, `description`, `color`, archive/delete flags, timestamps |
| `workItems` | Project, assignment, lab | `id`, `type`, `subjectId`, status, priority, due date, progress, team IDs, milestones, soft-delete fields |
| `tasks` | Assigned task | `id`, `workItemId`, `assignedMemberId`, status, priority, due date, completion timestamp |
| `teamMembers` | Teammate | `id`, name, contact fields, academic role, skills, soft-delete fields |
| `documents` | File metadata | `id`, display/original name, `storageObjectPath`, storage mode, category, MIME type, byte size, version, `checksumSha256`, `pendingChecksumSha256`, parent IDs, state, timestamps |
| `documentVersions` | Prior file version | `id`, `documentId`, object path, version, byte size, MIME type, original name, `checksumSha256`, category/subject/work item IDs, `objectVersion`, timestamp |
| `templates` | Reusable template metadata | `id`, subject, category, document ID, source, instructions, checklist items |
| `checklists` | Submission checklist | `id`, `workItemId` or `templateId`, title, item labels, completion flags |
| `activities` | Workspace history | `id`, event type, description, actor label/ID, `identityVerified: boolean`, optional `actorRole`, entity references, timestamp |
| `notifications` | Workspace notice | `id`, title, body, severity, link, deduplication key, read timestamp |
| `settings` | Workspace configuration | `id: "workspace"`, semester, timezone, size/retention limits, status/category lists |
| `securityAuditLog` | Server security audit | `id`, `requestId`, method, route template, status, duration, role, hashed `principalKey`, outcome, timestamp |

`workspaceBackups` stores either a legacy embedded `snapshot` or a byte-inclusive pointer: `id`, `reason`, `createdAt`, `expiresAt`, `includeBytes`, `archivePrefix`, `manifestPath`, `checksumSha256`, `fileCount`, and `byteCount`. The manifest is a GCS object at `backups/{id}/manifest.json`; deduplicated bytes live at `backups/{id}/files/{sha256}.bin`. `securityAuditLog` is written by the API middleware, is never included in workspace snapshots, exports, backups, or clear operations, and is retained by `AUDIT_RETENTION_DAYS`. Raw invite codes are never stored here; only the SHA-256 `principalKey` is recorded.

Example `workItems/{workId}`:

```json
{
  "id": "work_example",
  "title": "Private document vault",
  "type": "project",
  "subjectId": "sub_cct",
  "status": "in_progress",
  "priority": "high",
  "dueDate": "2026-12-12",
  "teamMemberIds": ["mem_example"],
  "progress": 40,
  "isDeleted": false,
  "createdAt": "2026-11-20T10:00:00.000Z",
  "updatedAt": "2026-11-24T10:00:00.000Z"
}
```

Example `documents/{documentId}`:

```json
{
  "id": "doc_example",
  "displayName": "Project report",
  "originalName": "report.pdf",
  "storageObjectPath": "subjects/cct/projects/work_example/reports/doc_example/report.pdf",
  "storageMode": "gcs",
  "category": "report",
  "mimeType": "application/pdf",
  "sizeBytes": 245120,
  "version": 2,
  "checksumSha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "status": "ready",
  "isDeleted": false
}
```

Missing or null checksum fields mean legacy unverified metadata; finalized uploads store a server-computed lowercase SHA-256. `pendingChecksumSha256` is cleared when an upload becomes ready or fails.

Indexes are checked into `firestore.indexes.json`. The current repository service paginates API list results and caps the simple Firestore collection scan at 1,000 documents. Backup pointer docs avoid the 1 MiB limit for metadata snapshots, but manifest creation and restore still scan workspace collections; for larger deployments, replace full scans with query-specific indexed repository methods and cursor pagination before the data approaches that cap.
