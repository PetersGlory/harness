# Drop Backend Contract

Status: living contract. This document is the source of truth for how the Drop
desktop app and admin console integrate with the `harness` backend.

- Backend: Node.js + Express 5 + MySQL, WebSocket gateway on the same HTTP server.
- Audience: frontend developers for `desktop/` and `admin/`.
- Rule: if this document and the backend disagree, treat it as a backend bug and
  report it. Breaking changes should be recorded in the changelog at the bottom.

Dates and versions below describe the current implementation.

---

## 1. Environments and transport

| Item | Value |
|---|---|
| REST base | `https://<api-host>` (local dev: `http://127.0.0.1:3000`) |
| WebSocket | `wss://<api-host>/desktop?token=<accessToken>` (local: `ws://127.0.0.1:3000/desktop?token=...`) |
| Auth header | `Authorization: Bearer <accessToken>` |
| JSON header | `Content-Type: application/json` |
| Health | `GET /healthz` -> `{ "status": "ok" }` |

`POST /api/chat` is the chat-only fallback and is separate from the gateway:

```json
// request
{ "message": "string", "system": "optional string" }
// 200
{ "response": "string" }
```

It is non-streaming and unauthenticated unless `CHAT_REQUIRE_AUTH=true`.

---

## 2. Authentication and sessions

### 2.1 Token pair

Every successful desktop/admin login or refresh returns:

```json
{
  "accessToken": "jwt",
  "refreshToken": "opaque single-use token",
  "expiresInSec": 900,
  "tenantId": "uuid",
  "userId": "uuid",
  "email": "user@example.com"
}
```

Rules:

- Access tokens are JWTs; refresh tokens are opaque and stored hashed.
- Refresh tokens are single-use and rotated on every `/auth/refresh`
  and `/v1/admin/auth/refresh`.
- Tokens are **kind-bound**: a desktop refresh token cannot refresh an admin
  session and vice versa.
- Access tokens carry `kind: "desktop" | "admin"`, `sub`, `tenantId`, `email`,
  `authTime`, `stepUpAt`.
- Do not decode or trust the JWT for authorization decisions; call the API.

### 2.2 Desktop auth routes

| Method | Path | Body | Success | Notes |
|---|---|---|---|---|
| POST | `/auth/authorize` | `{ email, password, redirectUri, code_challenge?, code_challenge_method? }` | `200 { code }` | Code TTL defaults to 60s, single use |
| POST | `/auth/token` | `{ code, code_verifier? }` | `200` token pair | `code_verifier` required if the code used PKCE |
| POST | `/auth/login` | `{ email, password }` | `200` token pair | Direct desktop login |
| POST | `/auth/refresh` | `{ refreshToken }` | `200` token pair (rotated) | Old refresh token is revoked |
| POST | `/auth/logout` | `{ refreshToken }` | `200 { ok: true }` | Idempotent |
| POST | `/auth/forgot-password` | `{ email }` | `202 { ok: true }` | Always 202, no account enumeration |
| POST | `/auth/reset-password` | `{ token, password }` | `200 { ok: true }` | Password min length 12; revokes all sessions |
| POST | `/v1/support/exchange` | `{ handoffToken }` | `200` token pair | Support impersonation |

Redirect allowlist for `/auth/authorize`:

- `com.companion.desktop://auth/callback`
- `http://localhost:<port>/...` and `http://127.0.0.1:<port>/...`
- `https://localhost:<port>/...` and `https://127.0.0.1:<port>/...`

Loopback redirects are rejected when the backend runs with
`NODE_ENV=production`.

PKCE:

- Optional but strongly recommended. If `code_challenge` is present,
  `code_challenge_method` must be `S256` (or omitted).
- `code_challenge` length: 43-128 characters.
- `/auth/token` requires `code_verifier` for PKCE codes. A wrong verifier
  returns `401 { "error": "Invalid code_verifier" }` **without consuming the
  code**, so the client may retry with the correct verifier.
- Wrong signature: `401 { "error": "Invalid credentials" }`.

Rate limiting (per process, in-memory):

| Variable | Default | Scope |
|---|---|---|
| `AUTH_RATE_LIMIT` | 60 / 60s | per IP per auth path |
| `AUTH_EMAIL_RATE_LIMIT` | 10 / 60s | per email per auth path |

Rate-limited responses: `429` with `Retry-After` and
`{ "error": "Too many requests" }`.

### 2.3 Admin auth routes

| Method | Path | Body | Success |
|---|---|---|---|
| POST | `/v1/admin/auth/login` | `{ email, password }` | token pair (`kind=admin`) |
| POST | `/v1/admin/auth/refresh` | `{ refreshToken }` | token pair |
| POST | `/v1/admin/auth/logout` | `{ refreshToken }` | `{ ok: true }` |
| POST | `/v1/admin/auth/step-up` | `{ password }` (Bearer required) | `{ ok: true, accessToken, expiresInSec }` |

Admin login only succeeds for users with role `admin` or `owner`.
Missing/invalid credentials return `401 { "error": "Invalid credentials" }`.

### 2.4 Step-up (sensitive admin actions)

Sensitive endpoints require a fresh re-verification timestamp
(`stepUpAt`, default window 5 minutes).

Flow:

1. Client calls a sensitive endpoint with its normal Bearer token.
2. Backend returns `403`:

   ```json
   { "error": "step_up_required", "message": "Recent re-verification required" }
   ```

3. Client prompts for the password and calls
   `POST /v1/admin/auth/step-up` with the current access token.
4. Backend returns a new `accessToken` with `stepUpAt = now`.
5. Client retries the original request with the new token.

Step-up does **not** return a new refresh token, and refresh does **not** renew
`stepUpAt`.

---

## 3. Desktop REST (agent)

All routes require a Bearer access token for an active user.

| Method | Path | Body / query | Success |
|---|---|---|---|
| POST | `/v1/agent/tasks` | `{ text?, tool?, mode?, conversationId? }` | `202` task |
| GET | `/v1/agent/tasks/:taskId` | - | `200` task |
| POST | `/v1/agent/tasks/:taskId/cancel` | - | `200 { ok: true }` |
| GET | `/v1/agent/conversations/:conversationId/messages` | `?limit=` (max 500) | `{ conversationId, messages: [{ id, conversationId, role, text, senderId, ts }] }` |
| POST | `/v1/agent/approvals/:approvalId` | `{ decision }` | `200 { ok: true }` |
| GET | `/v1/agent/usage` | `?period=YYYY-MM-DD` | usage totals |
| GET | `/v1/policies/effective` | `?subject=` | effective policy |

History `messages` are ordered by `created_at` ascending and reuse the stored
`messages.created_at` as `ts` (epoch milliseconds), so replay and live frames
share the same message timestamp. The `limit` query defaults to 500; conversations
owned by another user return an empty list.

`tool` shape:

```json
{ "name": "file.read", "params": { "path": "notes.md" } }
```

Create task rules:

- `text` or `tool.name` is required; otherwise `400`.
- `mode`: `"act"` (default) or `"ask"`.
- If no tool intent is detected, the task is created and completed immediately
  with detail `"No tools were requested."`.
- Tool intent from `text` supports:
  - `payload.tool`
  - `@tool:file.read {"path":"notes.md"}`
  - heuristic `read file notes.md`
- Prefer `payload.tool` in production.

Task object:

```json
{
  "id": "uuid",
  "userId": "uuid",
  "conversationId": "uuid|null",
  "status": "planning|awaiting_approval|running|waiting_for_pc|completed|failed|cancelled",
  "title": "string",
  "detail": "string|null",
  "mode": "ask|act",
  "createdAt": "ISO",
  "updatedAt": "ISO"
}
```

Approval decisions: `"approve_once"`, `"approve_for_task"`, `"deny"`.
Invalid decision -> `400`; stale/consumed approval -> `404`.

Cancel rules:

- Terminal tasks -> `409`.
- Unknown/foreign task -> `404`.
- Cancelling resolves any pending approval/tool/device wait.

Usage totals:

```json
{
  "period": "YYYY-MM-DD or from..to",
  "tokens": { "input": 0, "output": 0 },
  "toolCalls": 0,
  "desktopActions": 0,
  "vmMinutes": 0
}
```

Effective policy:

```json
{
  "tenantId": "uuid",
  "subject": "uuid (defaults to caller)",
  "version": 3,
  "policy": { "tools": { "allow": [], "approval": [], "deny": [] } }
}
```

`policy` is `null` when no published policy exists.

---

## 3A. Document analyser REST

All routes require a Bearer access token for an active user.

### Document persistence (memory-file protocol)

Documents and the manifest persist through the same `memory.*` WebSocket frames
(see section 5.5). Allowed `file` values are `memory.md`, `agent.md`,
`documents/manifest.json`, and `documents/<id>.<ext>` where `<ext>` is one of
`md`, `csv`, `ppt`, `pdf`. Other paths are rejected with `ack rejected
invalid_file`.

- Every file is scoped to the authenticated user **and** tenant.
- Writes carry a monotonic `version` and SHA-256.
- `memory.save` is optimistic: a stale `baseSha256` returns `ack rejected
  conflict` and the server pushes the latest `memory.state`.
- A repeated `requestId` is idempotent (`ack duplicate`).
- `documents/manifest.json` must be valid JSON (`ack rejected manifest_invalid`
  otherwise).
- Quotas return `ack rejected file_too_large` or `quota_exceeded`.

### Structured runs

| Method | Path | Body / headers | Success |
|---|---|---|---|
| POST | `/v1/analyser/runs` | `Idempotency-Key`, `{ title?, documentIds[], columns[] }` | `202 { runId, status }` |
| GET | `/v1/analyser/runs/:runId` | - | run status; `rows` when done |
| POST | `/v1/analyser/runs/:runId/export.xlsx` | - | `.xlsx` workbook |

Column shape: `{ id, label, format }` with `format` in `text|type|score`; at
most 12 columns. `columns` and `documentIds` are required and must be unique.
`Idempotency-Key` is required; replaying it returns the original run.

Run status: `queued|running|done|error|cancelled`. Runs stream progress over the
WebSocket using `analyser.run.update`, `analyser.run.done`, and
`analyser.run.error` (section 5.6), and can be cancelled with `analyser.cancel`.

Rules:

- Results map by `documentId` × `columnId`; model-returned names/order are
  ignored.
- One cell per document × column; unanswered cells are empty strings.
- `score` is normalized to `High|Medium|Low|Unknown`; `type` is a short label;
  `text` is plain/bullet text.
- Runs that exceed `ANALYSER_MAX_INPUT_CHARS` fail with `context_limit` instead
  of truncating.
- A failed or cancelled run persists no partial table.

Export requirements:

- `Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`
  and `Content-Disposition: attachment; filename="<title>.xlsx"`.
- One worksheet: `Document` header plus one column per requested column, one row
  per document in request order, blanks preserved.
- Cells beginning with `=`, `+`, `-`, `@`, tab, or carriage return are prefixed
  with `'` (formula-injection protection).
- Incomplete run -> `409 { "error": "run_incomplete" }`; missing/foreign run ->
  `404`.

---

## 4. Admin REST

All routes are under `/v1/admin`. Every route requires an admin Bearer token.
Non-owners are restricted to their own `tenantId`; owners may access any tenant.

Sensitive routes are marked **step-up** and may return `403 step_up_required`.

### 4.1 Tenants and integration

| Method | Path | Response |
|---|---|---|
| GET | `/tenants` | array of `{ id, name, status, createdAt }` |
| GET | `/tenants/:tenantId/integration/dsh` | `{ tenantId, provider: "dsh", configured: false, status }` |

`GET /tenants` returns all tenants for owners, otherwise only the caller's tenant.

### 4.2 Users

| Method | Path | Query / body | Response |
|---|---|---|---|
| GET | `/tenants/:tenantId/users` | `limit` (max 500, default 100), `offset`, `search` | array of users |
| GET | `/tenants/:tenantId/users/:userId` | - | `{ user, sessions, devices, tasks }` |
| GET | `/tenants/:tenantId/users/export.csv` | - | CSV (up to 500 users) |
| POST | `/tenants/:tenantId/users` | `{ email, password?, displayName?, role?, groups? }` **step-up** | `201` user (`409` duplicate email) |
| POST | `/tenants/:tenantId/users/import` | `{ users: [{ email, password?, displayName?, role?, groups? }] }` (1-500) **step-up** | `201 { created: [{ id, email }], errors: [{ email, error }] }` |
| POST | `/tenants/:tenantId/users/:userId/password` | `{ password }` **step-up** | `{ ok: true }` |
| POST | `/tenants/:tenantId/users/:userId/support-login` | `{ gateway? }` **step-up** | `{ handoffToken, launchUrl, expiresAt }` |
| PATCH | `/tenants/:tenantId/users/:userId` | `{ displayName?, status?, role? }` **step-up** | user |

User shape:

```json
{
  "id": "uuid",
  "tenantId": "uuid",
  "email": "user@example.com",
  "displayName": "string|null",
  "status": "active|suspended",
  "role": "owner|admin|member",
  "createdAt": "ISO"
}
```

- `status` must be `active` or `suspended`; `role` must be `owner`, `admin`,
  or `member`; otherwise `400`.
- Setting status to anything other than `active` revokes all sessions and
  refresh tokens for that user.
- Passwords must be at least 12 characters. When `password` is omitted on
  create/import, an unguessable random password is stored (user can be issued a
  support login or have the password set later).
- `groups` is an optional array of group ids in the tenant; the new user is
  added as a `member` (`400` if any group is unknown; user creation is rolled
  back).
- `POST .../password` revokes all sessions and refresh tokens for that user.
- `support-login` returns a one-time `handoffToken` valid for 5 minutes and a
  `launchUrl` (`com.companion.desktop://support?handoffToken=...&gateway=...`).
  The desktop exchanges it via `POST /v1/support/exchange` for a normal token
  pair for the target user.

### 4.3 Sessions, tasks, activity

| Method | Path | Query | Response |
|---|---|---|---|
| GET | `/tenants/:tenantId/sessions` | `limit` (max 500), `userId?` | array of sessions |
| GET | `/tenants/:tenantId/tasks` | `limit` (max 500), `userId?`, `status?` | array of tasks |

Session shape:

```json
{
  "id": "uuid",
  "userId": "uuid",
  "kind": "desktop|admin",
  "deviceId": "uuid|null",
  "ip": "string|null",
  "userAgent": "string|null",
  "createdAt": "ISO",
  "lastSeen": "ISO|null",
  "revokedAt": "ISO|null"
}
```

Admin task shape matches the desktop task shape in section 3.

### 4.4 Groups

| Method | Path | Body | Response |
|---|---|---|---|
| GET | `/tenants/:tenantId/groups` | - | array of groups |
| POST | `/tenants/:tenantId/groups` | `{ name, hostUserId?, memberPolicy? }` **step-up** | `201` group |
| PATCH | `/tenants/:tenantId/groups/:groupId` | `{ name?, agentMuted?, memberPolicy? }` **step-up** | group |

Group shape:

```json
{
  "id": "uuid",
  "tenantId": "uuid",
  "name": "string",
  "hostUserId": "uuid|null",
  "agentMuted": false,
  "memberPolicy": "invite",
  "memberCount": 1,
  "createdAt": "ISO"
}
```

`hostUserId`, when provided, must belong to the same tenant (`400` otherwise).

### 4.5 Modes

| Method | Path | Body | Response |
|---|---|---|---|
| GET | `/tenants/:tenantId/modes` | - | array of `{ id, name, description, triggers[] }` |
| GET | `/tenants/:tenantId/modes/usage` | - | `{ total, modes: [{ ...mode, usage }] }` |
| POST | `/tenants/:tenantId/modes` | `{ name, description?, triggers? }` **step-up** | `201` mode |
| PATCH | `/tenants/:tenantId/modes/:modeId` | `{ name?, description?, triggers? }` **step-up** | mode |
| DELETE | `/tenants/:tenantId/modes/:modeId` | - **step-up** | `{ ok: true }` |

Mode usage counts message/task requests that include the mode id in
`skillIds` (`usage_events.kind = "mode:<modeId>"`), summed across users in the
tenant.

### 4.6 Devices

| Method | Path | Body | Response |
|---|---|---|---|
| GET | `/tenants/:tenantId/devices` | `limit` (max 500) | array of devices |
| POST | `/tenants/:tenantId/devices/:deviceId/revoke` | - **step-up** | `{ ok: true }` |

Device shape:

```json
{
  "id": "uuid",
  "userId": "uuid",
  "name": "string|null",
  "platform": "string|null",
  "deviceKey": "string|null",
  "state": "awake|locked|sleeping|offline",
  "email": "string",
  "displayName": "string|null",
  "lastSeen": "ISO|null",
  "revokedAt": "ISO|null",
  "createdAt": "ISO"
}
```

### 4.7 Enrollment tokens

| Method | Path | Body | Response |
|---|---|---|---|
| GET | `/tenants/:tenantId/enrollment` | - | array of enrollment metadata |
| POST | `/tenants/:tenantId/enrollment` | `{ expiresInDays? }` **step-up** | `201 { id, token, expiresAt }` |
| POST | `/tenants/:tenantId/enrollment/:enrollmentId/revoke` | - **step-up** | `{ ok: true }` |

- The raw `token` is returned **once** from POST and never listed again.
- Enrollment metadata shape: `{ id, createdBy, expiresAt, usedAt, createdAt }`.
- `usedAt` is set when the token is revoked or consumed.
- There is currently **no public consume endpoint**; desktop device enrollment
  is not implemented yet.

### 4.8 Policies

| Method | Path | Body | Response |
|---|---|---|---|
| GET | `/tenants/:tenantId/policies` | - | array of policy versions |
| GET | `/tenants/:tenantId/policies/:policyId` | - | policy |
| POST | `/tenants/:tenantId/policies` | `{ document? }` **step-up** | `201` draft policy |
| POST | `/tenants/:tenantId/policies/:policyId/publish` | - **step-up** | published policy |
| GET | `/tenants/:tenantId/policies/effective` | `?subject=` | `{ subject, policy }` |
| GET | `/tenants/:tenantId/policy/effective` | `?subject=` | `{ subject, policy }` (legacy alias) |

Policy shape:

```json
{
  "id": "uuid",
  "tenantId": "uuid",
  "version": 1,
  "document": { "tools": { "allow": [], "approval": [], "deny": [] } },
  "status": "draft|published",
  "publishedAt": "ISO|null",
  "createdAt": "ISO"
}
```

Publishing an already-published policy returns `409`.

Effective policy layering: when `subject` (a user id) is supplied, the
published document's optional `subjects[subject]` object is deep-merged over
the tenant-level document (nested `subjects` chains are applied up to 8
levels). Objects merge recursively; arrays and scalars from the subject layer
replace the tenant value. The resolved document has `subjects` stripped and
the response envelope includes `subject`.

Policy document forms accepted by the gateway:

```json
{ "tools": { "allow": ["system.info"], "approval": ["file.read"], "deny": [] } }
```

Legacy array form is accepted but treats non-low-risk tools as requiring
approval:

```json
{ "tools": ["system.info", "file.read"] }
```

### 4.9 Audit

| Method | Path | Query | Response |
|---|---|---|---|
| GET | `/tenants/:tenantId/audit` | `limit` (max 500, default 100), `after`, `action` | array of audit entries |
| GET | `/tenants/:tenantId/audit/verify` | - | integrity result |
| GET | `/tenants/:tenantId/audit/export.csv` | `limit` (max 10000), `action` | CSV |

Audit entry:

```json
{
  "id": 123,
  "tenantId": "uuid|null",
  "actorId": "uuid|null",
  "action": "admin.login",
  "target": "user@example.com",
  "at": "ISO",
  "meta": { "key": "value" }
}
```

Pagination is keyset-based: when a page is full, the response includes header
`X-Next-Cursor: <last id>`; pass it back as `after`.

Integrity result:

```json
{ "ok": true, "checked": 42, "skipped": 0, "head": "sha256" }
```

On failure:

```json
{ "ok": false, "checked": 10, "skipped": 0, "brokenAt": 123, "reason": "prev_mismatch|hash_mismatch" }
```

Legacy rows with a null hash are skipped.

### 4.10 Usage

| Method | Path | Query | Response |
|---|---|---|---|
| GET | `/tenants/:tenantId/usage` | `from`, `to`, `userId?` | usage totals |
| GET | `/tenants/:tenantId/usage/series` | `from`, `to`, `userId?` | `{ from, to, points[] }` |
| GET | `/tenants/:tenantId/usage/export.csv` | `from`, `to` | CSV |

Dates use `YYYY-MM-DD`; default `from`/`to` is today (UTC).

Series point shape:

```json
{ "period": "YYYY-MM-DD", "kind": "tokens.input", "amount": 123 }
```

`bucketSec` is not implemented.

### 4.11 CSV exports

Responses set:

```text
Content-Type: text/csv; charset=utf-8
Content-Disposition: attachment; filename="<name>.csv"
```

Rows are CRLF, quoted when needed. There is no streaming; exports are capped.

---

## 5. WebSocket gateway

Endpoint: `<ws-base>/desktop?token=<accessToken>`

- Missing/expired/invalid token: connection closes with code **4401**.
- The client should refresh the access token silently once, then reconnect.
- Repeated failure should return the user to login.

### 5.1 Envelope

Client and server use the same envelope:

```json
{
  "v": "1",
  "channel": "desktop",
  "id": "uuid",
  "seq": 0,
  "ts": 1730000000000,
  "type": "user.message",
  "payload": {},
  "signature": ""
}
```

- Clients set `id` to a fresh UUID and may send `seq: 0`.
- The server sets `seq` on outgoing frames.
- `seq` is monotonic per **user event stream**, not per connection.
- Outgoing frames are persisted to support replay.
- `signature` is currently always empty and not verified.

### 5.2 Resume

Send:

```json
{ "type": "session.resume", "payload": { "lastSeq": 123 } }
```

The server replays persisted events with `seq > lastSeq` for that user, then
returns an `ack`.

### 5.3 acks and errors

Every mutating frame should be acked:

```json
{ "type": "ack", "payload": { "refId": "<client envelope id>", "status": "accepted|duplicate|rejected", "detail": "optional" } }
```

Protocol/server errors:

```json
{ "type": "error", "payload": { "code": "string", "message": "string", "retryable": true } }
```

### 5.4 On connect

The server immediately pushes:

- `settings.updated` with the current settings document.

The desktop app sends (same as section 3.2 of `needed_from_backend.md`):

```text
routine.list
mode.list
users.list
memory.read { file: "memory.md" }
memory.read { file: "agent.md" }
memory.read { file: "documents/manifest.json" }
device.state { state: "awake" }
```

### 5.5 Client -> server frames (implemented)

| Type | Payload | Notes |
|---|---|---|
| `session.resume` | `{ lastSeq }` | Replays missed events |
| `conversation.open` | `{ conversationId, requestId? }` | Replies `conversation.transcript` with `title` and stored messages |
| `conversation.history` | `{ conversationId, requestId? }` | Legacy alias; replies `conversation.history` with `title` and stored messages |
| `conversation.list` | `{ requestId? }` | Replies `conversation.state` (newest first, up to 100) |
| `conversation.delete` | `{ conversationId }` | Deletes conversation + messages/attachments; broadcasts `conversation.deleted`. Rejected `"busy"` if an active task uses it |
| `user.message` | `{ clientMsgId?, conversationId?, text, mode?: "ask"\|"act", tool?, attachments?, skillIds? }` | `clientMsgId` idempotent (`duplicate`); `attachments` link staged refs; `skillIds` increment mode usage |
| `user.cancel` | `{ reason? }` | Aborts streams and cancels active tasks |
| `device.state` | `{ state, name?, platform? }` | Also resumes `waiting_for_pc` tasks |
| `routine.list` | `{ requestId? }` | Replies `routine.state` |
| `routine.upsert` | `{ routineId?, name, intervalMs, prompt, paused? }` | Creates/updates personal routine, broadcasts `routine.state` |
| `routine.delete` | `{ routineId }` | Deletes personal routine, broadcasts `routine.state` |
| `routine.run_now` | `{ routineId, missedRunId?, groupId? }` | Group routines are not executed by the scheduler yet |
| `mode.list` | `{ requestId? }` | Replies `mode.state` |
| `users.list` | `{ requestId? }` | Replies current user only |
| `attachment.upload` | `{ ref, name, mime?, size?, data }` | `data` is base64; stages file, links via message `attachments: [{ ref }]`. Duplicate `ref` -> `duplicate`; > limit -> `file_too_large`; size mismatch -> `size_mismatch` |
| `group.sync` | `{ requestId? }` | Replies `group.list` for current user's groups |
| `group.open` | `{ groupId, requestId? }` | Replies `group.transcript` (members only) |
| `group.create` | `{ groupId?, name }` | Caller becomes host; broadcasts `group.list` |
| `group.add_member` | `{ groupId, email }` | Host/admin only; broadcasts `group.list`. Errors: `already_member`, `unknown_user` |
| `group.remove_member` | `{ groupId, userId }` | Host/admin only; `host_cannot_be_removed`, `not_a_member`; broadcasts `group.list` |
| `group.set_admin` | `{ groupId, userId, admin }` | Host/admin only; `host_is_admin`, `unchanged`, `not_a_member`; broadcasts `group.list` |
| `group.message` | `{ groupId, clientMsgId?, text, skillIds?, attachments? }` | Members only; `clientMsgId` idempotent; broadcasts `group.turn`, then streams `group.message.delta`/`group.message.done` |
| `group.routine.list` | `{ groupId, requestId? }` | Members only; replies `group.routine.state` |
| `group.routine.upsert` | `{ groupId, routineId?, name, intervalMs, prompt }` | Host/admin only; broadcasts `group.routine.state` |
| `group.routine.delete` | `{ groupId, routineId }` | Host/admin only; broadcasts `group.routine.state` |
| `memory.read` | `{ file, requestId? }` | Replies `memory.state` |
| `memory.save` | `{ file, content, baseSha256, requestId? }` | Conflict -> `rejected` `"conflict"`; repeated `requestId` -> `duplicate` |
| `settings.update` | `{ baseVersion, ...fields }` | Fields: `agentName,tone,avatar,voice,language,theme,username,photo` |
| `analyser.cancel` | `{ runId }` | Aborts a queued/running analyser run |
| `task.request` | `{ clientMsgId?, text, mode?, title?, conversationId?, tool?, attachments?, skillIds? }` | Ensures conversation, persists user turn, creates a task, replies `task.accepted` |
| `task.cancel` | `{ taskId }` | Cancels an active task |
| `approval.decision` | `{ approvalId?, requestId?, decision }` | `decision`: `approve_once`, `approve_for_task`, `deny` |
| `tool.result` | `{ callId, taskId?, status: "ok"\|"error", result?, error? }` | Reply to `tool.invoke` |

Not implemented yet (server returns `ack rejected "unsupported_type"` and an
`error` frame):

- `voice.session.start`, `voice.audio`, `voice.session.end`

### 5.6 Server -> client frames (implemented)

| Type | Payload |
|---|---|
| `ack` | `{ refId, status, detail? }` |
| `error` | `{ code, message, retryable }` |
| `settings.updated` | `{ ...settings, version }` |
| `routine.state` | `{ routines: [{ id, name, intervalMs, nextRunAt, paused }], missed: [{ routineId, runId, name, scheduledFor }] }` |
| `mode.state` | `{ modes: [{ id, name, description, triggers[] }] }` |
| `users.state` | `{ requestId?, users: [{ userId, displayName, email }] }` |
| `memory.state` | `{ file, content, sha256, version }` |
| `conversation.state` | `{ requestId?, conversations: [{ conversationId, title, createdAt, updatedAt, messageCount, lastMessagePreview }] }` |
| `conversation.transcript` | `{ requestId?, conversationId, title, messages: [{ id, conversationId, role, text, senderId, ts, clientMsgId?, attachments? }] }` |
| `conversation.history` | Legacy alias of `conversation.transcript`: `{ requestId?, conversationId, title, messages: [...] }` |
| `conversation.deleted` | `{ conversationId }` (broadcast to user's connections) |
| `group.list` | `{ requestId?, groups: [{ groupId, name, hostUserId, createdAt, members[], admins[] }] }` |
| `group.transcript` | `{ groupId, requestId?, messages: [{ id, role, text, senderId, senderName, ts, attachments[] }] }` |
| `group.turn` | `{ groupId, message: { id, role, text, senderId, senderName, ts, attachments[] } }` |
| `group.message.delta` | `{ groupId, messageId, text }` |
| `group.message.done` | `{ groupId, messageId, text }` |
| `group.routine.state` | `{ groupId, routines: [{ id, name, intervalMs, prompt, nextRunAt, paused }], missed: [], requestId? }` |
| `agent.message.delta` | `{ conversationId, messageId, text, ts }` |
| `agent.message.done` | `{ conversationId, messageId, ts }` |
| `agent.thinking.delta` | `{ conversationId, messageId, text, ts }` (only while `OLLAMA_THINK=true`) |
| `task.accepted` | `{ taskId, status }` |
| `task.status` | `{ taskId, status, title, detail? }` |
| `agent.plan.update` | `{ taskId, conversationId, steps: [{ index, text, status: "pending"\|"active"\|"done"\|"failed"\|"skipped" }] }` |
| `approval.request` | `{ requestId, taskId, tool, summary, params: [{ key, value }], risk, expiresAt, requiresLocalConfirm }` |
| `task.waiting_for_pc` | `{ taskId, reason, blockedTool }` |
| `tool.call` | `{ callId, taskId, tool, phase: "started"\|"finished", durationMs?, argsSummary?, result?: { status } }` |
| `tool.invoke` | `{ callId, taskId, tool, params }` |
| `usage.update` | `{ period, tokens: { input, output }, toolCalls, desktopActions, vmMinutes }` |
| `analyser.run.update` | `{ runId, status, completedDocuments, totalDocuments }` |
| `analyser.run.done` | `{ runId, rows: [{ documentId, cells }], warnings: [] }` |
| `analyser.run.error` | `{ runId, code, message, retryable }` |

Not emitted yet: `subagent`, `artifact.created`,
`companion.cancel`, `companion.revoke`, `policy.update`, `voice.*`,
`instance.state`.

Timestamps: `agent.message.delta`/`agent.message.done`/`agent.thinking.delta`
carry `ts` (epoch milliseconds) taken from the assistant message's persisted
`messages.created_at`. The same `ts` is reused for every delta, the `done`, and
history replay. `group.transcript` messages and `group.turn` carry `ts`; group
message deltas do not.

Routine payloads are broadcast to all of the user's connections on upsert/delete.
Group routine upserts/deletes are admin/host-only and broadcast to all group
members. Group routines are stored but not yet executed by the scheduler.

Reasoning: `agent.message.delta` only ever contains user-visible answer text.
When `OLLAMA_THINK=true`, Ollama `message.thinking` is routed to
`agent.thinking.delta` and stops as soon as the first answer `delta` arrives.
Reasoning is never persisted as message text.

### 5.7 Ask flow

1. Client sends `user.message` with `mode: "ask"`.
2. Server acks `accepted` and streams `agent.message.delta` frames (each with the
   message `ts`); reasoning, if enabled, precedes them as `agent.thinking.delta`.
3. Server sends `agent.message.done` with the same `ts`.
4. Cancelling: client sends `user.cancel`; server aborts the stream.

### 5.8 Act flow, approvals, tools

1. Client sends `user.message` with `mode: "act"` (or `task.request`).
2. Server creates a task and emits `task.status` (`planning`).
3. If the message has no tool intent, the server streams a normal chat reply,
   then marks the task `completed`.
4. If a tool is requested:
   - The server evaluates the effective policy.
   - Denied tool -> `task.status` `failed`, detail `policy_denied:<reason>`.
   - Approval required -> `task.status` `awaiting_approval` and
     `approval.request`.
5. Client sends `approval.decision` (or `POST /v1/agent/approvals/:id`).
   - `deny` -> `task.status` `failed`, detail `approval_deny`.
   - Timeout (default 60s) -> `failed`, detail `approval_timeout`.
   - `approve_once` / `approve_for_task` -> execution proceeds.
6. Desktop tools:
   - Server emits `tool.invoke`.
   - Desktop executes and sends `tool.result` with the same `callId`.
   - If no desktop is online/awake, server emits `task.waiting_for_pc` and sets
     status `waiting_for_pc`. It resumes when `device.state` reports `awake`
     or the desktop reconnects.
   - Tool timeout (default 120s) -> `task.status` `failed`, detail
     `tool_timeout`.
7. Server emits `tool.call` `started` and `finished`, then `usage.update`,
   then `task.status` `completed` or `failed`.

Tool registry (current):

| Tool | Risk | Executed by | Approval |
|---|---|---|---|
| `system.info` | low | backend | no |
| `file.read` | medium | desktop | yes |
| `file.write` | high | desktop | yes |
| `system.notify` | low | desktop | no |

Task statuses:

```text
planning -> awaiting_approval -> running -> completed
          \-> waiting_for_pc ------------/
          \-> failed
          \-> cancelled
```

Task detail strings the frontend may see:

```text
approval_requested
approval_deny
approval_timeout
policy_denied:unknown_tool
policy_denied:denied_by_policy
tool_timeout
tool_failed
cancelled
Completed N tool call(s).
No tools were requested.
```

`task.request` with no detectable tool completes with
`Completed 0 tool call(s).`; `user.message` with `mode: "act"` and no tool
intent falls back to the streaming chat path.

---

## 6. enums and error dictionary

Task status: `planning`, `awaiting_approval`, `running`, `waiting_for_pc`,
`completed`, `failed`, `cancelled`.

Approval decision: `approve_once`, `approve_for_task`, `deny`.

Session kind: `desktop`, `admin`.

Common REST errors:

| Status | Body | Meaning |
|---|---|---|
| 400 | `{ "error": "..." }` | Validation failed |
| 401 | `{ "error": "..." }` | Missing/invalid token or credentials |
| 403 | `{ "error": "..." }` | Wrong role/kind/tenant |
| 403 | `{ "error": "step_up_required", "message": "..." }` | Re-verify and retry |
| 404 | `{ "error": "..." }` | Resource not found or not owned |
| 409 | `{ "error": "..." }` | Already published / already finished |
| 429 | `{ "error": "Too many requests" }` | Rate limited; check `Retry-After` |
| 500 | `{ "error": "Internal error" }` | Server error |

WebSocket close code: `4401` (unauthorized; refresh and reconnect).

---

## 7. Admin path compatibility matrix

`Drop Backend Requirements.md` describes several target paths. Current backend
paths are below. Frontend should use the current paths until aliases are added.

| Target (Drop spec) | Current backend | Status |
|---|---|---|
| `POST .../policy/drafts` | `POST .../policies` | Path differs |
| `POST .../policy/:id/publish` | `POST .../policies/:policyId/publish` | Path differs |
| `POST .../enrollment-tokens` | `POST .../enrollment` | Path differs |
| `PATCH .../users/:id/status` | `PATCH .../users/:userId` | Body-based |
| `POST .../users` | same | Implemented |
| `POST .../users/import` | same | Implemented |
| `POST .../users/:id/support-login` | same | Implemented |
| `GET/POST/PATCH/DELETE .../modes*` | same | Implemented (usage tracked via `skillIds`) |
| `GET .../integrity` | `GET .../audit/verify` | Different scope/name |
| `GET .../usage/series?bucketSec=` | `GET .../usage/series` | `bucketSec` ignored |
| `GET .../policy/effective?subject=` | same (plus `/policies/effective`) | Implemented (subject layered) |

---

## 8. Known gaps / roadmap

Not implemented yet:

- Voice (`voice.*`, STT/TTS).
- Execution of group routines by the scheduler (they are stored and listed).
- Enrollment token consumption / device registration.
- Policy signatures and `policy.update` push to desktops.
- Document import REST endpoint and whiteboard sync.
- Token accounting for LLM usage (`tokens.input`/`tokens.output` remain 0
  unless written by another path).
- Per-tenant quotas and distributed rate limiting.
- WebSocket connect verifies the JWT only; it does not re-check user status or
  session revocation after the token was issued.
- Attachment blob cleanup/retention after conversation deletion (metadata is
  removed; staged blobs for unlinked uploads are kept).
- Structured logging/request IDs and graceful shutdown.
- Chat `/api/chat` timeout and streaming.
- Email delivery; in development the reset token is logged to the server
  console.

---

## 9. Frontend integration checklist

Auth

- [ ] Store the token pair in the platform credential store.
- [ ] Refresh before/after expiry; handle refresh rotation.
- [ ] Handle `4401` by refreshing once and reconnecting.
- [ ] Send PKCE `S256` challenge/verifier if using the browser auth flow.

WebSocket

- [ ] Send the on-connect frames from section 5.4.
- [ ] Handle `ack` and `error` frames.
- [ ] Track last `seq` and send `session.resume` after reconnect.
- [ ] Implement ask streaming (`agent.message.delta`/`done`); use payload `ts`
      as the message timestamp and clear reasoning on the first delta.
- [ ] Render `agent.thinking.delta` and `agent.plan.update` (scoped by
      `conversationId`).
- [ ] Fetch `conversation.history` (or `GET .../messages`) for persisted history.
- [ ] Implement Act approvals and `tool.invoke` -> `tool.result`.
- [ ] Render `task.status`, `task.waiting_for_pc`, `tool.call`, `usage.update`.

Admin

- [ ] Treat list endpoints as JSON arrays (not `{ items }`).
- [ ] Read `X-Next-Cursor` for audit pagination.
- [ ] Handle `403 step_up_required` by prompting and retrying.
- [ ] Use camelCase fields as documented.
- [ ] Fetch CSV exports as blobs and respect `Content-Disposition`.

Smoke sequence

1. `POST /auth/login` -> token pair.
2. Open `/desktop?token=...`.
3. Send `device.state { state: "awake" }`.
4. Send `user.message` ask -> deltas -> done.
5. Send `user.message` act with a tool -> approval -> decision -> tool result
   -> completed.
6. `GET /v1/agent/usage` -> non-zero tool calls.
7. Admin login -> `GET /v1/admin/tenants` -> `GET .../users` ->
   `GET .../audit/verify`.

---

## 10. Backend configuration reference

Only variable names and defaults are listed here; never commit real secrets.

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | HTTP/WS port |
| `NODE_ENV` | `development` | Enables dev-only behavior |
| `DB_HOST` / `DB_PORT` | `127.0.0.1` / `3306` | MySQL |
| `DB_USER` / `DB_PASSWORD` | `root` / empty | MySQL auth |
| `DB_NAME` | `harness` | Database |
| `DB_POOL_SIZE` | `10` | Pool size |
| `ACCESS_TOKEN_SECRET` | dev fallback | JWT signing |
| `ACCESS_TTL_SEC` | `900` | Access token TTL |
| `REFRESH_TOKEN_PEPPER` | dev fallback | Refresh token hashing |
| `REFRESH_TTL_DAYS` | `30` | Refresh token TTL |
| `AUTH_CODE_TTL_SEC` | `60` | Auth code TTL |
| `PASSWORD_RESET_TTL_MIN` | `30` | Reset token TTL |
| `BCRYPT_ROUNDS` | `10` | Password hashing cost |
| `AUTH_RATE_LIMIT` | `60` | Per-IP auth rate limit / 60s |
| `AUTH_EMAIL_RATE_LIMIT` | `10` | Per-email auth rate limit / 60s |
| `ALLOWED_ORIGINS` | unset | Comma-separated CORS origins |
| `CHAT_REQUIRE_AUTH` | `false` | Require Bearer on `/api/chat` |
| `OLLAMA_API_URL` | `http://localhost:11434/api/chat` | LLM endpoint |
| `OLLAMA_MODEL` | `qwen3:8b` | LLM model |
| `OLLAMA_THINK` | `false` | Stream Ollama reasoning via `agent.thinking.delta` |
| `MEMORY_MAX_FILE_BYTES` | `1048576` | Memory file quota |
| `MEMORY_MAX_TOTAL_BYTES` | `10485760` | Memory total quota |
| `MEMORY_MAX_FILE_CHARS` | `500000` | Per-file character cap (documents) |
| `MEMORY_MAX_TOTAL_CHARS` | `5000000` | Per-user stored character quota |
| `DOCUMENT_MAX_COUNT` | `100` | Max stored `documents/<id>.<ext>` files |
| `MANIFEST_MAX_BYTES` | `262144` | `documents/manifest.json` size cap |
| `ANALYSER_MAX_INPUT_CHARS` | `120000` | Structured run context budget |
| `ANALYSER_MAX_DOCUMENTS` | `40` | Max documents per structured run |
| `ANALYSER_BATCH_DOCS` | `4` | Documents per model call |
| `ANALYSER_MAX_ATTEMPTS` | `3` | Transient model retry attempts |
| `SETTINGS_PHOTO_MAX_BYTES` | `524288` | Profile photo quota |
| `APPROVAL_TTL_MS` | `60000` | Approval timeout |
| `TOOL_TTL_MS` | `120000` | Desktop tool timeout |
| `ROUTINE_POLL_MS` | scheduler default | Routine poll interval |

Operational commands:

```text
npm run migrate   # apply SQL migrations
npm run seed      # seed tenant/admin/default modes/policy draft
npm test          # run all acceptance tests
npm start         # start HTTP + WebSocket server
```

---

## 11. Change policy

- Additive fields and new optional frames are non-breaking.
- Renaming/removing fields or changing status values is breaking: bump the
  contract version below and note it for both frontends.
- Backend integration tests under `test/*.acceptance.js` are the executable
  source of truth when this document is ambiguous.

Changelog:

| Date | Change |
|---|---|
| 2026-12-10 | Initial contract: auth, admin read/write, agent tasks, WS tasks/approvals/tools, usage, audit |
| 2026-12-13 | Document analyser: tenant-scoped memory documents with quotas/idempotency, structured runs (`/v1/analyser/runs`), `analyser.cancel` + `analyser.run.*` frames, `.xlsx` export |
