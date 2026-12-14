# Document Analyser Backend Contract

Status: proposed backend work for the Document Analyser. This file is separate
from `needed_from_backend.md` on purpose: the existing backend checklist is left
unchanged.

## Current desktop behaviour

- The analyser builds a matrix of documents (rows) × user-entered questions
  (columns). Column formats are `text`, `type`, and `score`.
- Documents are stored as plain text through the memory-file pipeline:
  `documents/<id>.<ext>` plus `documents/manifest.json`.
- Document text formats:
  - `word`: markdown
  - `excel`: CSV
  - `powerpoint`: slides separated by `---`
  - `pdf`: pages separated by `\f`
- The desktop now imports DOCX/XLSX/PPTX/PDF/CSV/MD/TXT/RTF files locally,
  writes the extracted text to the document files, and updates the manifest.
- The assistant path sends all document text and questions in a
  `buildReviewRequest` prompt and expects one completed `glass-grid` fence
  containing RFC 4180 CSV: a `Document` header plus one column per question.
- Desktop export now downloads a real `.xlsx` workbook. The internal saved
  document still stores CSV text under an `excel` document entry.

## Required backend: document persistence

The existing memory-file protocol must persist arbitrary document files and the
manifest:

```text
memory.read  { file, requestId }
memory.save  { file, content, baseSha256, requestId }
memory.state { file, content, sha256, version }
```

Requirements:

- Allow `memory.md`, `agent.md`, `documents/manifest.json`, and
  `documents/<id>.<ext>` where `<ext>` is one of `md`, `csv`, `ppt`, `pdf`.
- Scope every file to the authenticated user and tenant.
- Reject path traversal, unexpected paths, and oversized keys.
- Maintain a monotonic `version` and SHA-256 for each file.
- `memory.save` is optimistic: reject a stale `baseSha256` with
  `detail: "conflict"` and let the desktop refetch.
- Enforce the existing 500k-character gateway cap. The desktop stops imports at
  480,000 characters to leave headroom.
- Treat document content as opaque text. The manifest is JSON owned by the
  desktop, but the backend should validate that it is valid JSON before saving.
- Make repeated `requestId` values idempotent.
- Keep `documents/manifest.json` and its document writes durable. If the backend
  performs imports itself, update both atomically.
- Add configurable quotas (document count, total stored characters, manifest
  size) and return a stable error code when a quota is exceeded.

The analyser currently cannot work end to end until `memory.read`/`memory.save`
are implemented.

## Required backend: optional server-side import

The desktop extracts files locally, but a server import path is needed for
web/future clients and for "both" extraction support.

```http
POST /v1/documents/import
Content-Type: multipart/form-data
Authorization: Bearer <access token>
Idempotency-Key: <uuid>
```

Fields:

- `file`: DOCX, XLSX, PPTX, PDF, CSV, MD, TXT, or RTF
- optional `collection`

Success:

```json
{
  "manifest": {
    "version": 1,
    "documents": [],
    "collections": []
  },
  "created": [
    {
      "id": "d1",
      "kind": "word",
      "name": "Contract",
      "updatedAt": 1730000000000
    }
  ],
  "warnings": []
}
```

Rules:

- Extract text into the formats listed above.
- A multi-sheet XLSX may create one document per worksheet, as the desktop does.
- Reject legacy `.doc`, `.xls`, and `.ppt` with a clear re-save message.
- Enforce 25 MB per uploaded file, 64 MB maximum inflate size, and 480,000
  extracted characters per document.
- Reject empty, encrypted, malformed, or unsupported files with actionable
  error messages.
- Protect against zip bombs and formula injection.
- Store the extracted text and manifest entry atomically and return the new
  manifest so the client can refresh immediately.
- Do not make upload idempotency depend on the filename.

The desktop may continue using local extraction and the memory-file API when the
server import endpoint is unavailable.

## Recommended backend: structured analyser runs

The assistant/`glass-grid` path remains a compatibility fallback. For reliable
mapping, validation, progress, cancellation, and export, add a dedicated job
API.

```http
POST /v1/analyser/runs
Authorization: Bearer <access token>
Idempotency-Key: <uuid>
```

```json
{
  "title": "Draft",
  "documentIds": ["d1", "d2"],
  "columns": [
    { "id": "c1", "label": "Identify unusual pricing", "format": "text" },
    { "id": "c2", "label": "Document type", "format": "type" },
    { "id": "c3", "label": "Quality of info", "format": "score" }
  ]
}
```

Response:

```json
{ "runId": "r1", "status": "queued" }
```

Progress and completion over the existing desktop WebSocket:

```json
{
  "type": "analyser.run.update",
  "payload": {
    "runId": "r1",
    "status": "running",
    "completedDocuments": 1,
    "totalDocuments": 2
  }
}
```

```json
{
  "type": "analyser.run.done",
  "payload": {
    "runId": "r1",
    "rows": [
      {
        "documentId": "d1",
        "cells": {
          "c1": "- $10 per seat",
          "c2": "Contract",
          "c3": "High"
        }
      }
    ],
    "warnings": []
  }
}
```

```json
{
  "type": "analyser.run.error",
  "payload": {
    "runId": "r1",
    "code": "context_limit",
    "message": "The selected documents do not fit in the model context.",
    "retryable": false
  }
}
```

Cancellation:

```json
{ "type": "analyser.cancel", "payload": { "runId": "r1" } }
```

Rules:

- Match results by `documentId` and `columnId`; never trust model-returned
  document names or column ordering.
- Return at most one cell per document × column.
- Use an empty string when the document does not answer the question.
- Validate `score` as `High`, `Medium`, `Low`, or `Unknown`.
- Keep `type` answers short; keep `text` answers as plain text or bullet text.
- Enforce the desktop limits: at most 12 columns per run and a configurable
  document cap.
- Reject a run that exceeds the model context budget instead of silently
  truncating documents.
- Batch internally if necessary while preserving the document/column IDs.
- Retry transient model failures without duplicating completed documents.
- Support cancellation and report partial progress.
- Persist the completed run if the export endpoint must be callable later.

### Compatibility fallback

Keep the existing `user.message` path working:

- `buildReviewRequest` embeds the document text in `glass-doc` fences.
- The completed assistant message must contain exactly one `glass-grid` fence
  with a `Document` header and one column per question, in the requested order.
- The fence must be closed before `agent.message.done`; the desktop only reads
  completed assistant messages.
- CSV must follow RFC 4180: quote cells containing commas, quotes, or newlines.

## Backend Excel export

The desktop already generates `.xlsx` locally from its matrix. Add a server
export for runs executed by the structured analyser endpoint.

```http
POST /v1/analyser/runs/:runId/export.xlsx
Authorization: Bearer <access token>
```

Success:

- `Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`
- `Content-Disposition: attachment; filename="<title>.xlsx"`
- One worksheet with a header row and one row per requested document.
- Preserve blank cells and document order.
- Apply formula-injection protection to any cell beginning with `=`, `+`, `-`,
  `@`, tab, or carriage return.

Return an error when the run is incomplete, missing, or not owned by the caller.

## Proposed WebSocket additions

Add these server-to-desktop event names to the protocol when the structured run
API is wired into the client:

- `analyser.run.update`
- `analyser.run.done`
- `analyser.run.error`

Add this desktop-to-server frame:

- `analyser.cancel`

REST remains the right transport for multipart uploads and binary `.xlsx`
downloads.

## Acceptance criteria

1. A user imports a DOCX/XLSX/PPTX/PDF, and the document plus manifest persist
   and reload on another device.
2. A stale manifest save is rejected as a conflict and the latest version is
   returned.
3. Uploading the same request twice does not create duplicate documents.
4. The analyser can run with a document set and up to 12 user-defined columns.
5. Results map back to the correct document and column IDs, with missing answers
   represented as empty cells.
6. A failed or cancelled run does not leave a partially applied table.
7. The user can download the matrix as a valid `.xlsx` workbook.
8. Oversized files, over-limit text, legacy Office files, malformed archives,
   and context-limit runs fail with clear, stable errors.

## Open decisions

- Whether uploaded originals are retained after text extraction or discarded.
- Maximum documents per analyser run and per-user document quota.
- Whether the structured run API replaces the assistant path or permanently
  coexists with it.
- Whether completed analyser runs are stored server-side for later export.
