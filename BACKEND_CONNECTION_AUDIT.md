# Backend API Connection Audit

Date: 2026-12-20

This document records which desktop and admin features are connected to backend
contracts in the frontend code, which features are local-only or hidden, and what
the separate backend project must implement for each gap. No backend source is
present in this workspace, so this is a static frontend audit plus one
unauthenticated live health check.

## 1. Verification status

- Checked `GET https://gzi-ai.gzi-drop.online/healthz`: returned
  `200 {"status":"ok"}`.
- Authenticated REST routes, WebSocket behavior, persistence, and admin
  endpoints were **not** verified live because no credentials or backend source
  are available here.
- "Wired" below means the frontend invokes the contract. It does not prove the
  hosted backend implements it.

Legend:

- **Wired**: active UI calls the API or WebSocket frame.
- **Partial**: some operations are backend-backed and some are local-only.
- **Local-only**: state stays on this device.
- **Hidden**: implementation exists but the UI is disabled.
- **Unused**: preview/example code, not a production feature.
- **Unverified**: frontend wiring exists; live backend support is unknown.

## 2. Result summary

The frontend does not have an active screen that is completely missing an API
client. The remaining connection gaps are:

| Area | Current state | Backend action needed |
|---|---|---|
| Conversation history | **Partial**. `conversation.open` hydrates a selected conversation, but the list and delete actions use `localStorage` only. | Add server-backed list and delete plus persistence. The desktop also needs client wiring after the contract exists. |
| Server document import | **Not connected**. Files are parsed locally and stored with `memory.save`. | Optional `POST /v1/documents/import`; only required for web/future clients or server-side extraction. |
| Whiteboards | **Local-only** per device under `drop.whiteboards.v1.<projectId>`. | Optional sync API/WS contract if boards must follow the user or be shared with project members. |
| Voice input/output | **Hidden** via `SHOW_VOICE_BUTTON = false`; WebSocket transport code is wired. | STT/TTS/audio backend if the feature is enabled. |
| Act desktop actions | **Wired to the bridge**, but real execution depends on the Rust/Tauri `invoke_tool` implementation and external Windows driver. | Gateway task/approval/tool orchestration and the native driver. |
| Hosted backend coverage | Every active admin screen calls `AdminApi`; hosted support is **unverified**. | Implement or confirm every route in section 4.2, including current paths that differ from older notes. |
| Reconnect replay | Client sends `session.resume { lastSeq }`. | Backend must persist a replayable event cursor so `lastSeq` works across sockets. |

Intentional local-only preferences (not backend gaps): UI zoom, selected mode
chips, and the active theme are stored locally. Theme changes are also sent to
settings; zoom and selected mode IDs are explicitly not synced.

## 3. Feature connection matrix

### Desktop

| Feature | Frontend wiring | Status | Gap |
|---|---|---|---|
| Email/password sign-in | `POST /auth/login` | Wired / unverified | Backend must return a desktop-kind token pair. |
| Browser sign-in flow | `POST /auth/authorize` then `POST /auth/token` | Wired / unverified | Redirect allowlist and single-use codes required. |
| Refresh, logout | `POST /auth/refresh`, `/auth/logout` | Wired / unverified | Rotate single-use refresh tokens and enforce token kind. |
| Support handoff exchange | `POST /v1/support/exchange` | Wired / unverified | Validate admin-issued one-time token. |
| Ask chat and streaming | `user.message`, `agent.message.delta/done`, `user.cancel` | Wired / unverified | Persistence, idempotency, cancellation. |
| Act tasks and approvals | `task.request`, `task.cancel`, `approval.decision`, `task.status`, `tool.invoke`, `tool.result` | Wired / unverified | Task state machine, policy/approval gate, tool timeout, native driver. |
| Attachments | `attachment.upload` then message/group message | Wired / unverified | Staging, size/MIME checks, storage, ownership, transcript attachment metadata. |
| Conversation list | `localStorage` (`companion.chats.v1`) | **Local-only** | New `conversation.list` contract and client wiring. |
| Conversation delete | `GatewayStore.deleteChat` removes local state only | **Local-only** | New `conversation.delete` contract and client wiring. |
| Conversation transcript | `conversation.open` -> `conversation.transcript` | Wired / unverified | Durable message history and ownership checks. |
| Conversation reconnect | Opens `activeChatId` after reconnect | Wired / unverified | Server must return full transcript. |
| Settings and onboarding | `settings.update`, `settings.updated`; `instance.state` | Wired / unverified | Versioned per-user document and conflict detection. |
| Personal routines | `routine.list/upsert/delete/run_now`, `routine.state/missed` | Wired / unverified | Persistence, scheduler, missed-run bookkeeping, state broadcast. |
| Projects/groups | `group.sync/open/create/add_member/remove_member/set_admin`, `group.message`, routines, transcripts | Wired / unverified | Membership authorization, transcripts, group routines, broadcasts. |
| Modes | `mode.list` -> `mode.state`; admin CRUD | Wired / unverified | Tenant mode storage and assignment in `user.message.skillIds`. |
| User directory | `users.list` -> `users.state` | Wired / unverified | Active tenant users only. |
| Memory files | `memory.read/save` -> `memory.state` | Wired / unverified | Durable user/tenant files, SHA-256/version, optimistic conflicts. |
| Documents workspace | Local extraction + `memory.save` for text and manifest | Wired / unverified | Memory pipeline must support document files and manifest. |
| Server document import | No desktop call | **Not connected** | Optional `POST /v1/documents/import`. |
| Document Analyser | `POST /v1/analyser/runs`, `analyser.cancel`, WS run events, export endpoint | Wired / unverified | Structured server runs; assistant fallback remains if unavailable. |
| Analytics | `usage.update` | Wired / unverified | Periodic usage updates; desktop has no historical usage API. |
| Policy enforcement | `policy.update` applied by store/UI | Wired / unverified | Push effective policy versions on connect and publish. |
| Voice | `voice.session.start/audio/end`, transcript/TTS events | **Hidden** | Backend STT/TTS pipeline if re-enabled. |
| Whiteboard | `localStorage` only | **Local-only** | Optional sync contract. |
| Chat-only mode | `POST /api/chat` | Wired / unverified | Optional legacy/development path. |

### Admin

All active admin controls call `AdminApi` in `admin/src/api.ts`. The hosted
backend must implement or confirm the routes in section 4.2. The most important
compatibility risks are the path differences listed in section 5.6.

## 4. Contracts the backend must support

### 4.1 Auth and desktop HTTP

Sources: `desktop/src/auth/authApi.ts`, `desktop/src/auth/supportLink.ts`,
`desktop/src/analyserApi.ts`, `admin/src/DeviceAuthorize.tsx`.

| Method | Path | Request | Success |
|---|---|---|---|
| POST | `/auth/login` | `{ email, password }` | Token pair, desktop kind |
| POST | `/auth/authorize` | `{ email, password, redirectUri }` | `{ code }`, single-use, about 60 seconds |
| POST | `/auth/token` | `{ code }` | Token pair |
| POST | `/auth/refresh` | `{ refreshToken }` | Rotated token pair |
| POST | `/auth/logout` | `{ refreshToken }` | `{ ok: true }` |
| POST | `/auth/forgot-password` | `{ email }` | `{ ok: true }`, same response for unknown emails |
| POST | `/auth/reset-password` | `{ token, password }` | `{ ok: true }` |
| POST | `/v1/support/exchange` | `{ handoffToken }` | Desktop token pair |
| POST | `/api/chat` | `{ message, system? }` | `{ response }`, chat-only mode only |
| POST | `/v1/analyser/runs` | Run request; `Idempotency-Key` header | `{ runId, status }` |
| POST | `/v1/analyser/runs/{runId}/export.xlsx` | Bearer auth | `.xlsx` attachment |
| GET | `/healthz` | None | `{ status: "ok" }` |

Token pair:

```json
{
  "accessToken": "string",
  "refreshToken": "string",
  "expiresInSec": 900,
  "tenantId": "string",
  "userId": "string",
  "email": "user@example.com"
}
```

Rules:

- Desktop and admin tokens must be kind-bound; one kind cannot be used as the
  other.
- Refresh tokens are single-use and rotated. Reuse must revoke the token family.
- `/auth/authorize` only accepts
  `com.companion.desktop://auth/callback` and `http(s)://localhost|127.0.0.1/...`
  redirects. The redirect carries a code, never tokens.
- Error shape is consistent: `{ "error": { "code", "message" } }`. Desktop
  surfaces `error.message`; admin handles either nested errors or string
  values.
- Support handoff tokens are single-use, short-lived (five minutes), scoped to
  one target user and tenant, and audited when issued and exchanged.

### 4.2 Admin REST

All authenticated routes use `Authorization: Bearer <admin access token>`.
Enforce RBAC, tenant scoping, step-up where sensitive, and audit logging.

| Method | Path |
|---|---|
| POST | `/v1/admin/auth/login` |
| POST | `/v1/admin/auth/refresh` |
| POST | `/v1/admin/auth/logout` |
| POST | `/v1/admin/auth/step-up` |
| GET | `/v1/admin/tenants` |
| GET | `/v1/admin/tenants/{tenantId}/users` |
| POST | `/v1/admin/tenants/{tenantId}/users` |
| POST | `/v1/admin/tenants/{tenantId}/users/import` |
| GET | `/v1/admin/tenants/{tenantId}/users/{userId}` |
| PATCH | `/v1/admin/tenants/{tenantId}/users/{userId}` |
| POST | `/v1/admin/tenants/{tenantId}/users/{userId}/password` |
| POST | `/v1/admin/tenants/{tenantId}/users/{userId}/support-login` |
| GET | `/v1/admin/tenants/{tenantId}/groups` |
| PATCH | `/v1/admin/tenants/{tenantId}/groups/{groupId}` |
| GET | `/v1/admin/tenants/{tenantId}/modes` |
| POST | `/v1/admin/tenants/{tenantId}/modes` |
| PATCH | `/v1/admin/tenants/{tenantId}/modes/{modeId}` |
| DELETE | `/v1/admin/tenants/{tenantId}/modes/{modeId}` |
| GET | `/v1/admin/tenants/{tenantId}/modes/usage` |
| GET | `/v1/admin/tenants/{tenantId}/devices?userId=` |
| POST | `/v1/admin/tenants/{tenantId}/devices/{deviceId}/revoke` |
| GET | `/v1/admin/tenants/{tenantId}/enrollment` |
| POST | `/v1/admin/tenants/{tenantId}/enrollment` |
| POST | `/v1/admin/tenants/{tenantId}/enrollment/{enrollmentId}/revoke` |
| GET | `/v1/admin/tenants/{tenantId}/policies` |
| POST | `/v1/admin/tenants/{tenantId}/policies` |
| POST | `/v1/admin/tenants/{tenantId}/policies/{policyId}/publish` |
| GET | `/v1/admin/tenants/{tenantId}/policies/effective?subject=` |
| GET | `/v1/admin/tenants/{tenantId}/sessions?userId=&limit=` |
| GET | `/v1/admin/tenants/{tenantId}/tasks?userId=&status=&limit=` |
| GET | `/v1/admin/tenants/{tenantId}/audit?after=&limit=` |
| GET | `/v1/admin/tenants/{tenantId}/audit/verify` |
| GET | `/v1/admin/tenants/{tenantId}/usage/series?from=&to=` |
| GET | `/v1/admin/tenants/{tenantId}/{users|usage|audit}/export.csv` |
| GET | `/v1/admin/tenants/{tenantId}/integration/dsh?userId=` |

Response shapes are authoritative in the TypeScript interfaces at the top of
`admin/src/api.ts`. Important details:

- `GET .../audit` returns an array and pagination cursor in `X-Next-Cursor`.
- `POST .../users/{id}/support-login` returns `{ handoffToken, launchUrl }`.
  `launchUrl` must start with `com.companion.desktop:` or `http(s):`; the admin
  UI rejects anything else.
- `POST .../policies` accepts `{ name?, document? }`; publish accepts optional
  `{ approver? }`.
- `GET .../policies/effective?subject=` returns
  `{ subject, policy: object | null }`.
- `POST .../auth/step-up` takes `{ password }`, requires the current bearer
  token, returns a fresh access token plus expiry, and renews a five-minute
  sensitive-action window without rotating the refresh token.
- Passwords are at least 12 characters. User create/import may include
  `groups` and optional passwords.

### 4.3 Desktop WebSocket

Endpoint: `wss://<origin>/desktop?token=<accessToken>`. Envelope version is
`"1"`, channel is `"desktop"`. Envelope ids are UUID strings; `signature` is
currently sent as `""`. Close with code `4401` for rejected or expired tokens.

#### Bootstrap

On every connection the desktop sends, in order:

```text
session.resume { lastSeq }                       # only when lastSeq > 0
routine.list { requestId }
mode.list { requestId }
users.list { requestId }
memory.read { file: "memory.md", requestId }
memory.read { file: "agent.md", requestId }
memory.read { file: "documents/manifest.json", requestId }
device.state { state: "awake" }
group.sync { requestId }
conversation.open { conversationId, requestId }  # if a chat is active
```

#### Client-to-server frames

| Type | Payload | Required reply/effect |
|---|---|---|
| `session.resume` | `{ lastSeq }` | Replay missed events after `lastSeq` with no gaps or duplicates. |
| `user.message` | `{ clientMsgId, conversationId, text, mode: "ask"\|"act", attachments[], skillIds[] }` | Idempotent message persistence; stream delta/done events; ack. |
| `user.cancel` | `{ reason }` | Stop the active Ask turn; emit cancel/terminal state. |
| `task.request` | `{ clientMsgId, conversationId, text, mode: "act", attachments[], skillIds[] }` | Create/continue an Act task and emit `task.status`; same idempotency as messages. |
| `task.cancel` | `{ reason }` | Cancel the active Act task. |
| `attachment.upload` | `{ ref, name, mime, size, data }` | Stage base64 bytes before the referencing message; enforce 50 MiB max. |
| `tool.result` | `{ callId, taskId?, status, result?, error?, durationMs? }` | Complete a `tool.invoke`; ignore late or duplicate results after timeout/cancel. |
| `approval.decision` | `{ requestId, decision: "approve_once"\|"approve_for_task"\|"deny" }` | Advance/reject the approval state machine once. |
| `device.state` | `{ state: "awake"\|"locked"\|"sleeping"\|"offline" }` | Update device presence for waiting-task decisions. |
| `conversation.open` | `{ conversationId, requestId }` | Send `conversation.transcript` with owned messages. |
| `routine.list` | `{ requestId }` | Send `routine.state`. |
| `routine.upsert` | `{ routineId?, name, intervalMs, prompt, paused? }` | Create/update owned routine and broadcast fresh `routine.state`. |
| `routine.delete` | `{ routineId }` | Delete owned routine and broadcast fresh `routine.state`. |
| `routine.run_now` | `{ routineId, missedRunId, groupId? }` | Run a missed routine once; clear or update the missed entry. |
| `memory.read` | `{ file, requestId }` | `memory.state` or `not_found` ack. |
| `memory.save` | `{ file, content, baseSha256, requestId }` | Optimistic save; conflict ack detail `"conflict"` on stale hash. |
| `settings.update` | `{ agentName?, tone?, avatar?, voice?, language?, theme?, username?, photo?, baseVersion }` | Versioned update; reject stale `baseVersion`; send `settings.updated`. |
| `mode.list` | `{ requestId }` | Send `mode.state`. |
| `users.list` | `{ requestId }` | Send `users.state` with active tenant users. |
| `group.sync` | `{ requestId }` | Send `group.list`. |
| `group.open` | `{ groupId, requestId }` | Send `group.transcript`. |
| `group.create` | `{ groupId, name }` | Create group using caller's idempotency id; broadcast `group.list`. |
| `group.add_member` | `{ groupId, email }` | Add active tenant user; ack detail codes in section 5.5. |
| `group.remove_member` | `{ groupId, userId }` | Remove member subject to host rules. |
| `group.set_admin` | `{ groupId, userId, admin }` | Grant/revoke admin; creator stays admin. |
| `group.message` | `{ groupId, clientMsgId, text, mode, attachments[], skillIds[] }` | Persist group turn and stream group reply events. |
| `group.routine.upsert` | `{ groupId, routineId?, name, intervalMs, prompt }` | Persist group routine and broadcast `group.routine.state`. |
| `group.routine.delete` | `{ groupId, routineId }` | Delete group routine and broadcast state. |
| `group.routine.list` | `{ groupId, requestId }` | Send `group.routine.state`. |
| `analyser.cancel` | `{ runId }` | Cancel run; discard partial rows; terminal status required. |
| `voice.session.start` | `{ sessionId, mode, language? }` | Only if voice is enabled; policy-check and start STT. |
| `voice.audio` | `{ seq, durationMs, data }` | Base64 PCM16 mono 16 kHz; emit transcript events. |
| `voice.session.end` | `{ reason }` | Stop STT/TTS and discard buffered audio. |

#### Server-to-desktop events

| Type | Payload |
|---|---|
| `ack` | `{ refId, status: "accepted"\|"duplicate"\|"rejected", detail? }` |
| `error` | `{ code, message, retryable? }` |
| `instance.state` | `{ state: "starting"\|"ready"\|"grace"\|"suspended" }` |
| `task.status` | `{ taskId, status, title, detail? }` |
| `task.waiting_for_pc` | `{ taskId, reason, blockedTool }` |
| `tool.call` | `{ callId, taskId?, tool, phase, durationMs?, argsSummary?, result? }` |
| `tool.invoke` | `{ callId, taskId?, tool, args }` or accepted aliases `requestId/id`, `name`, `input/params/arguments` |
| `approval.request` | `{ requestId, taskId, tool, summary, params, risk, expiresAt, requiresLocalConfirm }` |
| `companion.cancel`, `companion.revoke` | `{ requestId }` |
| `agent.message.delta` | `{ conversationId, messageId, text }` |
| `agent.message.done` | `{ conversationId, messageId, attachments? }` |
| `agent.thinking.delta` | `{ text }` |
| `agent.plan.update` | `{ steps: [{ index, text, status }] }` |
| `subagent` | `{ phase: "spawned"\|"finished", label }` |
| `artifact.created` | `{ taskId?, artifact: { name, mime, size } }` |
| `usage.update` | `{ period, tokens: { input, output }, toolCalls, desktopActions, vmMinutes }` |
| `routine.state` | `{ routines: [{ id, name, intervalMs, prompt, nextRunAt, paused }], missed[] }` |
| `routine.missed` | `{ routineId, runId, name, scheduledFor }` |
| `memory.state` | `{ file, content, sha256, version }` |
| `mode.state` | `{ modes: [{ id, name, description, triggers[] }] }` |
| `users.state` | `{ requestId?, users: [{ userId, displayName, email }] }` |
| `settings.updated` | Settings document including `version` and profile fields |
| `conversation.transcript` | `{ conversationId, title?, messages: [{ id, role, text, clientMsgId?, attachments?, ts? }] }` |
| `analyser.run.update` | `{ runId, status, completedDocuments?, totalDocuments? }` |
| `analyser.run.done` | `{ runId, rows: [{ documentId, cells }], warnings[] }` |
| `analyser.run.error` | `{ runId, code, message, retryable }` |
| `group.list` | `{ groups: [{ groupId, name, hostUserId, createdAt, members[], admins[] }] }` |
| `group.transcript` | `{ groupId, messages: [{ id, role, text, senderId?, senderName?, ts, attachments[] }] }` |
| `group.turn` | `{ groupId, message }` |
| `group.message.delta/done` | `{ groupId, messageId, text? }` |
| `group.routine.state` | `{ groupId, routines[], missed[] }` |
| `policy.update` | `{ version, policy, signature? }` |
| `voice.transcript.partial/final` | `{ text, sessionId }`; final may include `autoSend` |
| `voice.tts.chunk` | `{ sessionId, seq, mime, data, last }` |

Ack semantics:

- Ack mutating frames with `status: "duplicate"` when the same `requestId` or
  `clientMsgId` is replayed.
- `settings.update` and `group.*` membership failures must include the detail
  codes the desktop already translates: `admins_only`, `host_is_admin`,
  `unchanged`, `already_member`, `duplicate`, `unknown_user`,
  `member_changes_host_only`, `group_full`, `host_cannot_be_removed`,
  `not_a_member`.
- The client tracks the highest validated server `seq` across socket reconnects.
  The server must expose a durable, monotonic event cursor per user stream (or
  equivalent replay mapping) so `session.resume { lastSeq }` can replay without
  gaps or duplicates. A per-connection counter that resets on reconnect is not
  sufficient.

## 5. Required backend work for disconnected areas

### 5.1 Server-backed conversation list and delete

Current frontend behavior:

- `desktop/src/gateway/store.ts` persists the conversation list and messages in
  `companion.chats.v1`.
- `selectChat` sends `conversation.open`; `deleteChat` only removes local state.
- A fresh install cannot discover the account's conversations, and deleting on
  one device leaves server history intact. The confirmation dialog currently
  says the conversation is removed "from this device".

Required backend additions:

1. Persist conversations and messages when `user.message` or `task.request`
   arrives. The client supplies the conversation UUID; upsert it for the
   authenticated user. Two different users must never share or overwrite a
   conversation id.
2. Update conversation `updatedAt` for every persisted turn. Use a stable title:
   the server may keep the title from `conversation.transcript`; otherwise
   derive it from the first user message (single line, at most 60 characters,
   fallback `"New chat"`). Never let a model output rename an existing chat.
3. Add protocol types and handlers:

```text
Client -> server
conversation.list   { requestId }
conversation.delete { conversationId, requestId }

Server -> desktop
conversation.state {
  requestId,
  conversations: [
    {
      conversationId,
      title,
      createdAt,
      updatedAt,
      messageCount?,
      lastMessagePreview?
    }
  ]
}

conversation.deleted { conversationId }   // optional fan-out to user's other sessions
```

The request name and response name are deliberately different, matching
`users.list` -> `users.state` and `mode.list` -> `mode.state`. If the backend
team prefers REST instead, the desktop can use
`GET /v1/conversations?limit=&before=` and
`DELETE /v1/conversations/{conversationId}`, but the response fields and
semantics below still apply.

Behavior:

- `conversation.list` returns only conversations owned by the authenticated
  user in the active tenant, newest `updatedAt` first, capped by a server limit
  (suggest 100). Support cursor pagination if the product needs older chats.
- `conversation.delete` is authorized by ownership. Cascading delete removes
  messages and attachment links for that conversation. If a turn is streaming
  or an Act task is active, cancel it first or reject with detail `"busy"`; the
  chosen behavior must be deterministic.
- Deletion is idempotent by `requestId` and by id: deleting an already deleted
  owned conversation returns `ack accepted` or `duplicate`, not an error.
- Unknown or other-user conversation ids return a non-enumerating not-found
  error.
- Respond with `ack` (`accepted`, `duplicate`, or `rejected`). Do not return
  success before the durable delete commits.
- Fan out `conversation.deleted` to other live sessions for the same user so
  their lists update. If a different session has that conversation open, it
  should clear or switch to a new chat.
- Retain existing `conversation.open` / `conversation.transcript` behavior;
  transcript messages should include `id`, `role`, `text`, timestamps, and
  attachment metadata, and must include user and assistant turns persisted by
  `user.message` and `task.request`.

Required desktop follow-up after backend delivery:

- Add the new frame types to `packages/protocol/src/index.ts`.
- Add `GatewayClient.listConversations` / `deleteConversation`.
- Handle `conversation.state` in `GatewayStore`, merge with any unsynced local
  drafts, and reconcile local-only conversations.
- Request the list on connect and after auth/support exchange.
- Change the delete confirmation wording once deletion is server-wide and
  update `useGateway.deleteChat` to wait for/acknowledge deletion or optimistically
  remove with rollback on rejection.
- Keep local history as a cache/offline fallback, not the source of truth.

### 5.2 Document Analyser endpoints

These endpoints are already called by the desktop, so the backend must provide
them for reliable structured analysis. The full contract is in
`new_update_analyzer.md`; the frontend uses:

- `POST /v1/analyser/runs` with `Idempotency-Key`, bearer auth, body
  `{ title, documentIds[], columns[{ id, label, format }] }`, and response
  `{ runId, status }`.
- `analyser.cancel { runId }` and server events `analyser.run.update`,
  `analyser.run.done`, `analyser.run.error`.
- `POST /v1/analyser/runs/{runId}/export.xlsx` for completed runs.

Required behavior:

- Authorize run creation and export by tenant/user and verify document
  ownership.
- Match results strictly by `documentId` and column `id`; do not trust model
  ordering or names.
- Enforce at most 12 columns, `score` values `High|Medium|Low|Unknown`, and a
  configurable document/context cap. Reject context overflow instead of
  silently truncating.
- Report progress and allow cancellation; after cancel do not emit `done`.
- Persist completed runs long enough for export. Reject export when the run is
  missing, not owned, or incomplete.
- Set `.xlsx` MIME type and `Content-Disposition`; protect against formula
  injection.
- `404`, `405`, `501`, `not_implemented`, and `unsupported` from the create
  endpoint trigger the existing assistant fallback. Auth, validation, quota,
  and context errors must be real errors and must not trigger fallback.
- Export failure falls back to local CSV only when the matrix has content;
  otherwise the export error is shown.

### 5.3 Memory/document persistence

The Documents workspace is wired through the memory-file WebSocket contract and
fails end to end until the backend implements it:

```text
memory.read  { file, requestId }
memory.save  { file, content, baseSha256, requestId }
memory.state { file, content, sha256, version }
```

Requirements:

- Store files per tenant and user. Allowed names include `memory.md`,
  `agent.md`, `documents/manifest.json`, and `documents/<id>.<ext>`. Reject
  traversal, unexpected paths, oversized names, and cross-user access.
- Maintain monotonic file versions and SHA-256 hashes.
- `memory.save` is optimistic: stale `baseSha256` is rejected with ack detail
  `"conflict"`; the desktop refetches the authoritative file.
- Document text is opaque, except the manifest must be validated as JSON.
- Enforce the 500,000-character gateway cap and configurable quotas (document
  count, total characters, manifest size) with stable error codes.
- Repeated `requestId` values must be idempotent.
- Reading a missing allowed file returns `not_found`; the Documents tab ignores
  the first-run missing manifest.

### 5.4 Server-side document import (optional, not connected)

Status: the desktop extracts DOCX, XLSX, PPTX, PDF, CSV, MD, TXT, and RTF
locally, writes extracted text through `memory.save`, and updates the manifest.
No frontend call to `/v1/documents/import` exists. The backend only needs this
if web/future clients or server-side extraction are required.

Proposed contract from `new_update_analyzer.md`:

```http
POST /v1/documents/import
Authorization: Bearer <access token>
Idempotency-Key: <uuid>
Content-Type: multipart/form-data

file: <upload>
collection?: <string>
```

Success response:

```json
{
  "manifest": { "version": 1, "documents": [], "collections": [] },
  "created": [
    { "id": "d1", "kind": "word", "name": "Contract", "updatedAt": 1730000000000 }
  ],
  "warnings": []
}
```

Behavior:

- Extract text into the same document formats used by the desktop: Word as
  markdown, Excel as CSV (one document per worksheet allowed), PowerPoint slides
  separated by `---`, PDF pages separated by form feed (`\f`).
- Reject legacy `.doc`, `.xls`, `.ppt` with a re-save message.
- Enforce 25 MiB upload, 64 MiB maximum inflate size, and 480,000 extracted
  characters per document.
- Reject empty, encrypted, malformed, or unsupported files with actionable
  errors. Protect against zip bombs and formula injection.
- Update manifest and extracted document atomically. Idempotency must not depend
  on filename; repeated idempotency key returns the prior result.
- If this endpoint is implemented, the desktop should gain a client call and
  use it when available, keeping local extraction as fallback.

### 5.5 Whiteboard sync (optional, not connected)

Current behavior: boards are saved locally under
`drop.whiteboards.v1.<projectId>` (`desktop/src/whiteboard.ts`). There is no
backend call and no cross-device or project-member sync. If local-only
whiteboards are acceptable, no backend work is required.

If sync/shared whiteboards are required, a REST contract is suggested:

```text
GET /v1/projects/{groupId}/whiteboards
  -> { version, boards: WhiteboardBoard[], activeId? , updatedAt }

PUT /v1/projects/{groupId}/whiteboards
  Authorization: Bearer <access token>
  { baseVersion, boards: WhiteboardBoard[], activeId? }
  -> { version, boards, activeId?, updatedAt }
  or 409 conflict when baseVersion is stale
```

Behavior:

- Authorize `groupId` membership and limit access to active project members.
- Validate board schema and size limits; cap board count and element count.
- Optimistic concurrency via `baseVersion`; on conflict return the current
  document so the client can merge or let the user choose.
- Optionally fan out `whiteboard.updated { groupId, version }` over WebSocket
  for live collaboration. True multi-user simultaneous editing needs conflict
  resolution finer than whole-document versions; document that separately.
- Only after this contract exists should the desktop replace localStorage with
  server state.

### 5.6 Admin route drift and required alignment

The admin frontend is fully wired, but some paths and fields differ from
`needed_from_backend.md`. The backend must confirm one canonical contract and
the frontend should be adjusted only if the backend team chooses the older
names.

| Area | Current admin frontend expects | Older note says | Action |
|---|---|---|---|
| Enrollment | `GET/POST /enrollment`, `POST /enrollment/{id}/revoke` | `POST .../enrollment-tokens` | Backend should implement `/enrollment` paths to match active code. |
| Policies | `GET/POST /policies`, `POST /policies/{id}/publish`, `GET /policies/effective` | `/policy/drafts`, `/policy/:id/publish`, `/policy/effective` | Backend should support `/policies` paths. |
| User status | `PATCH /users/{userId}` with `{ status }` | `PATCH .../users/:userId/status` | Current UI sends PATCH to the user resource. |
| Audit | Array plus `X-Next-Cursor` from `GET /audit` | notes omit cursor | Return cursor header and honor `after`/`limit`. |
| Audit integrity | `GET /audit/verify` | `GET .../integrity` | Current UI expects `/audit/verify`. |
| User detail | `GET /users/{userId}` returns `{ user, sessions, devices, tasks }` | listed without shape | Return the full `UserDetail`. |
| Policy list | `PolicyRow` may include `id`, `name`, `document`, `status`, `version`, timestamps | drafts-centric | Return current shape so the list/draft UI works. |

Support login flow requirements:

1. Admin calls
   `POST /v1/admin/tenants/{tenantId}/users/{userId}/support-login` with the
   admin bearer token and step-up as required.
2. Backend verifies admin RBAC and target user belongs to the tenant; records
   audit actor/target and expiry.
3. Backend creates a single-use, short-lived handoff token bound to the target
   user, tenant, and intended desktop gateway.
4. Backend returns:

```json
{
  "handoffToken": "single-use-token",
  "launchUrl": "com.companion.desktop://support?handoffToken=<token>&gateway=wss%3A%2F%2Fgateway.example.com%2Fdesktop"
}
```

5. Admin opens `launchUrl`. The desktop parses `handoffToken` (or `handoff`, or
   `token` on the support scheme; `support=<token>` is also accepted on browser
   links) and optional `gateway`, then calls
   `POST /v1/support/exchange { handoffToken }`.
6. Backend atomically marks the token used, optionally also marks it used when
   the launch URL is opened if your threat model requires it, and returns a
   normal desktop token pair for the target user plus `email`. Replays and
   expired tokens return generic auth errors.
7. The desktop strips token parameters from the address bar after exchange.

### 5.7 Act tool bridge and native driver

The gateway owns the task/approval state machine. For tools that must execute
on the user's PC, the sequence is:

1. Desktop sends `task.request` for Act mode.
2. Gateway applies policy and sends `approval.request` when needed; desktop
   replies `approval.decision`.
3. After approval, gateway sends `tool.invoke
   { callId, taskId?, tool, args }`.
4. Desktop executes through Tauri command `invoke_tool` and returns
   `tool.result { callId, taskId?, status, result?/error?, durationMs? }`.
5. Gateway updates `task.status`, logs `tool.call` start/finish, and must time
   out unanswered `tool.invoke` calls. Late or duplicate `tool.result` frames
   are ignored.
6. `task.cancel` cancels work; the desktop cannot guarantee a side effect is
   undone once the native call already ran.

`executeTool.ts` wires the bridge, but real execution depends on the Rust
`invoke_tool` command and an allowlisted Windows driver. Without those, the
desktop returns `denied/unsupported` or `error/tool_failed`. The backend cannot
replace the native driver, but it must implement the orchestration above and
the `tool.invoke`/`tool.result` contract.

### 5.8 Voice backend (only if the feature is re-enabled)

The record button is hidden (`SHOW_VOICE_BUTTON = false`), but the client
already defines `voice.session.start`, `voice.audio`, `voice.session.end` and
handles `voice.transcript.partial/final`, `voice.tts.chunk`. To enable it:

- Accept PCM16 mono 16 kHz base64 audio frames in order; reject out-of-order or
  oversized frames.
- Policy-check voice permission and device state before starting a session.
- Emit partial and final transcripts with the originating `sessionId`; set
  `autoSend` only when server policy allows it.
- Support cancel/end reasons without sending stale transcripts from an ended
  session.
- TTS chunks must carry `sessionId`, `seq`, `mime`, base64 `data`, and `last`.
- Do not persist raw audio by default. Audit session start/end and provider
  failures without logging audio bytes.

## 6. Cross-cutting backend requirements

- TLS/WSS everywhere in production; authenticate every REST route and WebSocket
  dial. Enforce tenant isolation and user ownership on every query.
- Validate all payloads, UUIDs, sizes, MIME types, enum values, and timestamps.
  Reject unknown fields where they could change authorization or state.
- Make message sends, routine mutations, policy publishing, imports, analyser
  runs, and support handoffs idempotent. Replays must not duplicate side
  effects.
- Rate-limit auth, support exchange, uploads, chat, and analyser creation.
  Apply per-tenant quotas.
- Audit auth success/failure, support issue/exchange, admin mutations, device
  revoke, policy publish, approvals, tool invocation, and data deletion.
- Keep error codes and `detail` strings stable; the desktop translates specific
  group, memory, and settings details into user-facing messages.
- Persist event cursors/replay data so reconnect works and do not drop events
  while no socket is connected.
- Define retention and deletion rules for conversations, attachments, memory
  documents, analyser runs, audit logs, and support handoff tokens.

## 7. Live verification checklist

Once test credentials are available, verify with a non-destructive tenant:

1. `GET /healthz` and `/v1/admin/auth/login` (admin kind), refresh and logout.
2. Desktop `POST /auth/login`, refresh, logout; verify token-kind isolation.
3. Browser authorize -> callback code -> `/auth/token`; verify redirect
   rejection for disallowed schemes/hosts.
4. WebSocket connect with token; confirm `instance.state`, `settings.updated`,
   routine/mode/users/memory/group snapshots, and replay after forced reconnect.
5. Send Ask and Act turns; verify idempotent `clientMsgId`, cancel, approvals,
   `tool.invoke` -> `tool.result`, and persisted transcripts.
6. Create/edit/delete a personal routine; verify scheduler and `routine.state`.
7. Save a memory file and manifest; force a stale-hash conflict and confirm
   `ack detail: "conflict"` plus refetch.
8. Start/cancel/export a structured analyser run; verify WS progress and export
   ownership.
9. Exercise every admin screen route in section 4.2, especially user
   create/import/password/support-login, modes CRUD, enrollment, policies
   create/publish/effective, audit cursor/verify, exports, and DSH status.
10. Confirm support deep link opens the desktop, exchanges once, rejects replay,
    and audits both issue and exchange.

After adding `conversation.list`/`conversation.delete`, repeat steps 4, 5, and
6 with two devices to verify cross-device history, deletion fan-out, and replay.
