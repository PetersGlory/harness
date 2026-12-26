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

It is non-streaming. Missing auth is allowed unless `CHAT_REQUIRE_AUTH=true`,
but a supplied invalid Bearer token always returns `401`. With `DSH_ENABLED=true`
and a valid Bearer identity, the request runs through DSH (no tools, reasoning
off) and records provider-reported token usage for that user; otherwise it uses
direct Ollama. DSH failures return sanitized `500` without falling back to
direct Ollama.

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
| GET | `/v1/attachments/:ref` | - | `200` attachment bytes |

History `messages` are ordered by `created_at` ascending and reuse the stored
`messages.created_at` as `ts` (epoch milliseconds), so replay and live frames
share the same message timestamp. The `limit` query defaults to 500; conversations
owned by another user return an empty list.

`GET /v1/attachments/:ref` requires a desktop Bearer token. The attachment owner
or a member of the group the attachment is linked to may download it; all other
users receive `404`. Responses set `Content-Type`, `X-Content-Type-Options:
nosniff`, `Content-Length`, and a sanitized `Content-Disposition` (ASCII
`filename` fallback plus UTF-8 `filename*`). CORS permits `ALLOWED_ORIGINS` and
the desktop origins `tauri://localhost` and `http://tauri.localhost`.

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
(see section 5.5). Allowed `file` values are exactly `memory.md`, `agent.md`,
`documents/manifest.json`, and `documents/<id>.<ext>` where `<id>` matches
`^[A-Za-z0-9_-]{1,64}$` and `<ext>` is one of `md`, `csv`, `ppt`, `pdf`. Any
other path (traversal, absolute paths, nested folders, other extensions, or
uppercase) is rejected with `ack rejected invalid_path`.

- Every file is scoped to the authenticated user **and** tenant.
- Writes carry a monotonic `version` and SHA-256. A new file may omit
  `baseSha256` or send an empty string; an existing file requires the current
  SHA-256.
- `memory.save` is optimistic: a missing/empty/mismatched `baseSha256` for an
  existing file returns `ack rejected conflict` and the server pushes the latest
  `memory.state` when the file exists.
- Reading any allowed path that does not exist returns `ack rejected not_found`
  (including `memory.md` and `agent.md`).
- A repeated `requestId` is idempotent (`ack duplicate`).
- `documents/manifest.json` must be valid JSON with a numeric `version`, a
  `documents` array of objects containing string `id`, `kind`, `name`, and
  numeric/string `updatedAt`; `kind` is one of `word`, `excel`, `powerpoint`,
  `pdf`. Invalid content returns `ack rejected invalid:manifest` without
  overwriting the stored manifest. Valid JSON is stored verbatim, preserving
  unknown fields and collections.
- Quotas return `ack rejected quota_exceeded`.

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
| GET | `/tenants/:tenantId/integration/dsh` | `{ tenantId, provider: "dsh", enabled, configured, status, node, dsh, model, contextWindow, maxTokens, headroomTokens, spillMaxInlineTokens, processCount, maxProcesses, queued, maxQueue, preflight, lastError }` |

`GET /tenants` returns all tenants for owners, otherwise only the caller's tenant.

`integration/dsh` reports live engine state. Unknown tenants return
`{ tenantId, provider: "dsh", configured: false, status: "tenant_not_found" }`.
Otherwise `status` is `disabled` (`DSH_ENABLED=false`), `invalid_config`,
`node_unsupported` (Node.js must be `24.22.3+` or `26.13.1+`), `error` (a
tenant runtime error or startup preflight failure is in `lastError`), or
`ready`. `configured` remains true when enabled, valid, and the runtime Node
version is supported even if startup preflight failed. `dsh` is the installed
SDK version or `null`; counts are scoped to the tenant. `preflight` is `null`
before it runs, `{ ok: true, at }` after success, or
`{ ok: false, error: { code, message, retryable, at } }`; `lastError` has the
same `{ code, message, retryable, at } | null` shape. `lastError` prefers the
tenant runtime error, then the configuration error, then the preflight error.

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
| GET | `/tenants/:tenantId/modes` | - | array of `{ id, name, description, triggers[], instructions, enabled }` |
| GET | `/tenants/:tenantId/modes/usage` | - | `{ total, modes: [{ ...mode, usage }] }` |
| POST | `/tenants/:tenantId/modes` | `{ name, description?, triggers?, instructions?, enabled? }` **step-up** | `201` mode |
| PATCH | `/tenants/:tenantId/modes/:modeId` | `{ name?, description?, triggers?, instructions?, enabled? }` **step-up** | mode |
| DELETE | `/tenants/:tenantId/modes/:modeId` | - **step-up** | `{ ok: true }` |

- `instructions` is an optional string up to 20,000 characters (default `""`);
  when a selected mode is enabled and has non-empty instructions, the gateway
  appends it to the model system prompt as `## <mode name>\n<instructions>`.
- `enabled` is an optional boolean (default `true`); disabled modes remain
  listed in admin and `mode.list`, but are ignored by message/task requests.
- Mode usage counts message/task requests that resolve to an enabled tenant
  mode via `skillIds` (`usage_events.kind = "mode:<modeId>"`), summed across
  users in the tenant. Unknown, duplicate, and disabled ids do not increment
  usage.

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

Settings locks are part of the same policy document. Any of these forms locks
the named settings fields for `settings.update`:

```json
{
  "settings": { "lockedFields": ["tone", "photo"] },
  "tools": { "allow": ["system.info"] }
}
```

Aliases accepted at the document root: `settingsLockedFields`,
`lockedSettings`, `lockedFields`, `lockedSettingsFields`, `settingsLocked`;
nested under `settings`: `lockedFields`, `lockedSettings`, `locked`, `locks`;
under `locks`: `settings`. Array entries are field names; object entries with
truthy values are also accepted. An update touching a locked field is rejected
with `policy_locked` even if it also has a stale `baseVersion`.

### 4.9 Settings

Per-user settings are stored lazily with a version. `GET` is not exposed over
REST; the desktop reads and updates them through the WebSocket as
`settings.updated` / `settings.update` (see section 5.5).

Defaults (version 0, inserted on first read/update):

```json
{
  "agentName": "Assistant",
  "tone": "balanced",
  "avatar": "default",
  "voice": "system",
  "language": "en",
  "theme": "system",
  "username": "",
  "photo": null
}
```

| Field | Validation |
|---|---|
| `agentName` | non-empty string, max 255 chars (`invalid:agentName`) |
| `tone` | one of `warm, balanced, neutral, professional, friendly, formal, casual, concise, direct, playful, precise, supportive, inspiring` (case-insensitive, stored trimmed; `invalid:tone`) |
| `avatar` | string, max 4096 chars (`invalid:avatar`) |
| `voice` | string, max 128 chars (`invalid:voice`) |
| `language` | `^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$`, max 32 chars (`invalid:language`) |
| `theme` | one of `system, light, dark, auto` (case-insensitive, stored trimmed; `invalid:theme`) |
| `username` | string, max 255 chars (`invalid:username`) |
| `photo` | `""` clears to `null`; non-empty value must match `^data:image/(jpeg\|png\|webp);base64,[A-Za-z0-9+/]+={0,2}$`, be canonical non-empty base64, fit `SETTINGS_PHOTO_MAX_CHARS` characters (default 2,000,000; overflow -> `photo_too_large`) and `SETTINGS_PHOTO_MAX_BYTES` decoded bytes (default `floor(chars*3/4)`; overflow -> `photo_too_large`). Malformed values and a `null` photo reject `invalid:photo`. |

Field values are validated before the policy-lock and version checks. A
successful update increments `version` and broadcasts the full `settings.updated`
document to every connection of that user. `photo: ""` stores `null` (the
default), so the subsequent document omits/falsies the photo. A stale
`baseVersion` returns `version_conflict` and sends the authoritative
`settings.updated` document to the requesting socket. Any field in the
effective policy's locked list returns `policy_locked` without changing state;
`baseVersion` must be a non-negative integer (`invalid:baseVersion`).

### 4.10 Audit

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

### 4.11 Usage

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

### 4.12 CSV exports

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
- Outgoing frames are persisted to support replay, except transient
  `agent.thinking.delta` frames (never stored in `gateway_events`).
- `signature` is currently always empty and not verified.

### 5.2 Resume

Send:

```json
{ "type": "session.resume", "payload": { "lastSeq": 123 } }
```

The server replays all persisted events with `seq > lastSeq` for that user in
ascending `seq` order, paging through storage 500 events at a time, then returns
an `ack`. `lastSeq` defaults to `0` when missing/invalid.

### 5.3 acks and errors

Every mutating frame should be acked:

```json
{ "type": "ack", "payload": { "refId": "<client envelope id>", "status": "accepted|duplicate|rejected", "detail": "optional" } }
```

Common rejection details include `text_required`, `conversation_required`,
`invalid:<field>`, `invalid_path`, `invalid:manifest`, `invalid:baseVersion`,
`policy_locked`, `version_conflict`, `conflict`, `quota_exceeded`,
`photo_too_large`, `invalid_ref`, `invalid_name`, `data_required`,
`invalid_data`, `invalid_attachment`, `invalid_attachments`,
`attachment_not_found`, `attachment_in_use`, `too_large`, `size_mismatch`,
`unsupported_type`, `duplicate`, `not_implemented`, `group_full`,
`member_changes_host_only`, `host_is_admin`, `host_cannot_be_removed`,
`admins_only`, `not_a_member`, `unchanged`, and `not_found`.

Malformed frames and unexpected handler failures are also acked: invalid
envelopes use an `error` frame, while a valid frame whose handler throws
returns `ack rejected internal_error` (never a silent failure). Transport
payload limits are configured so large attachment/photo updates fit; see
section 10.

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
| `session.resume` | `{ lastSeq }` | Replays persisted events with `seq > lastSeq` in ascending order (paginated) |
| `conversation.open` | `{ conversationId, requestId? }` | Replies `conversation.transcript` with `title` and stored messages. Unknown conversations are accepted with `title: "New chat"` and `messages: []` |
| `conversation.history` | `{ conversationId, requestId? }` | Legacy alias; same behavior as `conversation.open`, replying `conversation.history` |
| `conversation.list` | `{ requestId? }` | Replies `conversation.state` (newest first, up to 100) |
| `conversation.delete` | `{ conversationId }` | Deletes conversation + messages/attachments; broadcasts `conversation.deleted`. Rejected `"busy"` if an active task uses it |
| `user.message` | `{ clientMsgId?, conversationId?, text, mode?: "ask"\|"act", tool?, attachments?, skillIds? }` | `clientMsgId` idempotent (`duplicate`); `attachments` link staged refs and contribute extracted text/notices; `skillIds` resolve enabled tenant modes for system instructions and usage |
| `user.cancel` | `{ reason? }` | Aborts streams and cancels active tasks |
| `device.state` | `{ state, name?, platform? }` | Also resumes `waiting_for_pc` tasks |
| `routine.list` | `{ requestId? }` | Replies `routine.state` |
| `routine.upsert` | `{ routineId?, name, intervalMs, prompt, paused? }` | Creates/updates personal routine, broadcasts `routine.state` |
| `routine.delete` | `{ routineId }` | Deletes personal routine, broadcasts `routine.state` |
| `routine.run_now` | `{ routineId, missedRunId?, groupId? }` | Group routines are not executed by the scheduler yet |
| `mode.list` | `{ requestId? }` | Replies `mode.state` (all tenant modes, including disabled) |
| `users.list` | `{ requestId? }` | Replies current user only |
| `attachment.upload` | `{ ref, name, mime?, size?, data }` | `data` is base64 for one attachment. Validation/accepted codes: `invalid_ref`, `invalid_name` (sanitized name blank/`.`/`..` or >255), `data_required`, `duplicate`, `invalid_data`, `too_large` (> `MAX_ATTACHMENT_BYTES`), `size_mismatch`, `unsupported_type`, `storage_error`; accepted stages the file for the authenticated user/tenant with stored SHA-256. Names have control chars removed and `/`/`\\` replaced with `_`. Allowed MIME/extension pairs: DOCX/XLSX/PPTX, PDF, `text/plain` (`txt\|text\|log`), `text/markdown` (`md\|markdown`; alias `text/x-markdown`), `text/csv` (`csv`), `application/json` (`json`), `image/png`, `image/jpeg` (`jpg\|jpeg`), `audio/webm` (`webm`), `audio/ogg` (`ogg`), `audio/mp4` (`m4a\|mp4`; alias `audio/m4a`). Staged attachments are deleted after `ATTACHMENT_STAGE_TTL_MS` (default 1h) by the cleanup job (interval `ATTACHMENT_CLEANUP_INTERVAL_MS`, default 5m); linked attachments are never cleaned |
| `group.sync` | `{ requestId? }` | Replies `group.list` for current user's groups |
| `group.open` | `{ groupId, requestId? }` | Replies `group.transcript` (members only) |
| `group.create` | `{ groupId?, name }` | Caller becomes host; broadcasts `group.list` |
| `group.add_member` | `{ groupId, email }` | Host/admin only; broadcasts `group.list`. Errors: `already_member`, `unknown_user`, `group_full` (default capacity `GROUP_MAX_MEMBERS=100`) |
| `group.remove_member` | `{ groupId, userId }` | Host/admin only; `host_cannot_be_removed`, `not_a_member`; broadcasts `group.list` |
| `group.set_admin` | `{ groupId, userId, admin }` | Host/admin only; `host_is_admin`, `unchanged`, `not_a_member`, `member_changes_host_only` (non-host callers cannot modify admins or promote anyone); broadcasts `group.list` |
| `group.message` | `{ groupId, clientMsgId?, text, skillIds?, attachments? }` | Members only (others `not_a_member`). Attachment list validates `invalid_attachment`/`invalid_attachments`; same-sender staged refs must exist (`attachment_not_found`) and be unused (`attachment_in_use`), then message + links persist atomically. `clientMsgId` is idempotent per group (`duplicate`). Persisted `group.turn`, `group.transcript`, and prompt extraction use attachment shape `{ ref, kind, name, url }` in request order (`kind` from `attachmentText.classify`; URL `${PUBLIC_BASE_URL}/v1/attachments/<encoded ref>`, relative when unset). Broadcasts `group.turn`, then streams `group.message.delta`/`group.message.done` |
| `group.routine.list` | `{ groupId, requestId? }` | Group routines are not implemented: replies only `ack rejected "not_implemented"` |
| `group.routine.upsert` | `{ groupId, routineId?, name, intervalMs, prompt }` | Replies only `ack rejected "not_implemented"` |
| `group.routine.delete` | `{ groupId, routineId }` | Replies only `ack rejected "not_implemented"` |
| `memory.read` | `{ file, requestId? }` | Invalid paths -> rejected `invalid_path`; replies `memory.state` when present; any missing allowed file -> rejected `not_found` |
| `memory.save` | `{ file, content, baseSha256?, requestId? }` | Validation -> `invalid_path`, `invalid:manifest`, `content_required`, `invalid_base_sha`, `invalid_request_id`; conflict -> rejected `conflict` plus authoritative `memory.state`; quota -> rejected `quota_exceeded`; repeated `requestId` -> `duplicate`; success broadcasts `memory.state` to all user connections |
| `settings.update` | `{ baseVersion, ...fields }` | Fields: `agentName,tone,avatar,voice,language,theme,username,photo`. Validation -> `invalid:<field>` / `invalid:baseVersion` / `photo_too_large`; `photo: ""` clears to `null`; locked field -> `policy_locked`; stale version -> `version_conflict` plus authoritative `settings.updated`; accepted updates broadcast `settings.updated` to all user connections |
| `analyser.cancel` | `{ runId }` | Aborts a queued/running analyser run |
| `task.request` | `{ clientMsgId?, text, mode?, title?, conversationId?, tool?, attachments?, skillIds? }` | Ensures conversation, persists user turn, links attachments, resolves selected modes, creates a task, replies `task.accepted` |
| `task.cancel` | `{ taskId }` | Cancels an active task |
| `approval.decision` | `{ approvalId?, requestId?, decision }` | `decision`: `approve_once`, `approve_for_task`, `deny` |
| `tool.result` | `{ callId, taskId?, status: "ok"\|"error", result?, error? }` | Reply to `tool.invoke` |

Unsupported optional frames return only `ack rejected "not_implemented"` (no
separate `error` frame):

- `voice.session.start`, `voice.audio`, `voice.session.end`, and any unknown
  `voice.*`
- `group.routine.list`, `group.routine.upsert`, `group.routine.delete` (group
  routines are not implemented)
- Unknown `analyser.*` frames (known analyser frames keep their handlers)

Other unknown frame types return `ack rejected "unsupported_type"` plus an
`error` frame with code `unsupported_type`.

### 5.6 Server -> client frames (implemented)

| Type | Payload |
|---|---|
| `ack` | `{ refId, status, detail? }` |
| `error` | `{ code, message, retryable }` |
| `settings.updated` | `{ ...settings, version }` |
| `routine.state` | `{ routines: [{ id, name, intervalMs, nextRunAt, paused }], missed: [{ routineId, runId, name, scheduledFor }] }` |
| `mode.state` | `{ modes: [{ id, name, description, triggers[], instructions, enabled }] }` |
| `users.state` | `{ requestId?, users: [{ userId, displayName, email }] }` |
| `memory.state` | `{ file, content, sha256, version }` |
| `conversation.state` | `{ requestId?, conversations: [{ conversationId, title, createdAt, updatedAt, messageCount, lastMessagePreview }] }` |
| `conversation.transcript` | `{ requestId?, conversationId, title, messages: [{ id, conversationId, role, text, senderId, ts, clientMsgId?, attachments? }] }` |
| `conversation.history` | Legacy alias of `conversation.transcript`: `{ requestId?, conversationId, title, messages: [...] }` |
| `conversation.deleted` | `{ conversationId }` (broadcast to user's connections) |
| `group.list` | `{ requestId?, groups: [{ groupId, name, hostUserId, createdAt, members[], admins[] }] }` |
| `group.transcript` | `{ groupId, requestId?, messages: [{ id, role, text, senderId, senderName, ts, clientMsgId?, attachments: [{ ref, kind, name, url }] }] }` |
| `group.turn` | `{ groupId, message: { id, role, text, senderId, senderName, ts, clientMsgId?, attachments: [{ ref, kind, name, url }] } }` |
| `group.message.delta` | `{ groupId, messageId, text }` |
| `group.message.done` | `{ groupId, messageId, text }` |
| `agent.message.delta` | `{ conversationId, messageId, text, ts }` (answer text and persisted notices) |
| `agent.message.done` | `{ conversationId, messageId, ts }` |
| `agent.thinking.delta` | `{ conversationId, messageId, text, ts }` (Ollama when `OLLAMA_THINK=true`, or DSH when effective policy `document.thinking === true`; transient, never persisted/replayed or written to message text) |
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
Group routine frames (`group.routine.list`, `group.routine.upsert`,
`group.routine.delete`) are not implemented and only ack rejected
`not_implemented`; no `group.routine.state` frame is emitted.

Reasoning: `agent.message.delta` only ever contains user-visible answer text and
persisted notices. When `OLLAMA_THINK=true`, direct Ollama `message.thinking` is
routed to `agent.thinking.delta` and stops as soon as the first answer `delta`
arrives. Reasoning blocks (`...`) are parsed from content streams even across
chunk boundaries and never leak into visible deltas. Direct Ollama assistant
message text is persisted at completion (the full visible answer plus any
attachment notice prefix); reasoning is never persisted as message text and
`agent.thinking.delta` is never stored in `gateway_events`. Tag-based reasoning
is only emitted as thinking when `OLLAMA_THINK=true`; otherwise tags are
stripped from visible content.

When `DSH_ENABLED=true`, DeepSeek Harness uses the effective policy for the
tenant/user instead of `OLLAMA_THINK`. `document.thinking === true` selects DSH
reasoning effort `medium`; false, missing policy, or policy lookup failure
selects `off` (fail closed). DSH streams live `text-delta` and (when enabled)
`reasoning-delta` events as transient `agent.thinking.delta` /
`agent.message.delta` frames. Thinking stops as soon as the first answer
content arrives; reasoning is never written to the persisted message or placed
in `gateway_events`. After a stream sequence gap or queue overflow, live content
is suppressed and the final committed output is used to emit only the missing
suffix once. Group chat discards DSH reasoning and emits no thinking frame;
routines emit transient thinking, group messages do not.

### 5.7 Ask flow

1. Client sends `user.message` with `mode: "ask"` (the default when `mode` is
   omitted).
2. When `DSH_ENABLED=true`, one-to-one Ask streams live chunks from the
   DeepSeek Harness engine; otherwise it streams from direct Ollama. DSH loads
   up to 500 prior user/assistant messages from the conversation, excluding the
   current user message and assistant placeholder, and enforces its context
   budget before running. Direct Ollama is unchanged.
3. Any linked attachments are read and converted into prompt context. Image
   and audio files, unreadable files, empties, and truncations produce notices.
   Notices are sent first as `agent.message.delta` and persisted as a prefix of
   the assistant message; extracted text is added to the model prompt and is
   not persisted in the visible user message. DSH also emits its own
   history/attachment truncation notices through this same transient notice
   part and visible-message prefix.
4. Server acks `accepted` and streams `agent.message.delta` frames (each with the
   message `ts`); reasoning, if enabled, precedes answer content as transient
   `agent.thinking.delta`. DSH streams `text-delta` events and reconciles missed
   chunks from the committed final answer once.
5. Server sends `agent.message.done` with the same `ts`, and stores the visible
   assistant text (including notice prefixes, excluding reasoning). Provider
   usage parts update `tokens.input`/`tokens.output` and broadcast
   `usage.update`.
6. Cancelling: client sends `user.cancel`; server aborts the stream and closes
   the DSH runtime on timeout/abort. DSH failures emit a sanitized `error` frame
   and `agent.message.done`, never a silent fallback to direct Ollama.
7. `group.message` uses the same DSH selection and history/attachment/thinking
   rules, streaming through `group.message.delta`/`group.message.done` and
   broadcasting sanitized `error` payloads on failure. Group chat discards DSH
   reasoning and emitted `agent.thinking.delta` frames.

### 5.8 Act flow, approvals, tools

When `DSH_ENABLED=true`, natural-language Act requests (`user.message` with
`mode: "act"`, `task.request`, and `startFromRest`) run through DSH Act with
tools enabled unless disabled; explicit tool requests (`@tool:...`, the `tool`
field, or explicit tool syntax) and mode `ask` stay on the deterministic legacy
flow. DSH Act uses the same policy/approval/device/timeout/cancellation rules
and the shared `tool.call`/`usage.update` persistence. Structured DSH tool
errors (`policy_denied`, `approval_denied`, `approval_timeout`,
`approval_cancelled`, `cancelled`, `tool_timeout`, `tool_failed`, `unknown_tool`)
are returned to the runtime so the turn can continue. The final DSH answer is
persisted as the assistant message and used as the completed task detail
(`"Task completed."` fallback). DSH failures are sanitized, mark the task
failed, and never fall back to direct Ollama.

1. Client sends `user.message` with `mode: "act"` (or `task.request`).
2. Server creates a task and emits `task.status` (`planning`).
3. The server resolves enabled modes from `skillIds`, increments mode usage,
   computes attachment prompt context, and sends the model the available tool
   definitions. Explicit tool syntax (`@tool:name {...}`, "read file X", or
   the `tool` field) still works and skips suggestion.
4. On the legacy path, if natural-language selection calls a tool, the server
   runs it under policy. If no tool is selected, the task completes with the
   model's short explanation (or a fixed "no match" explanation) as
   `task.status.detail`, and that text is stored as the assistant message; the
   server never fabricates a "0 tool calls" completion. `ACT_TOOL_CALLING=false`
   disables suggestion. On DSH Act, tool calls arrive over the authenticated
   loopback bridge and follow the same policy/approval/device rules; the final
   answer completes the task as `task.status.detail` even if no tool ran.
5. If a tool is requested:
   - The server evaluates the effective policy.
   - Denied tool -> `task.status` `failed`, detail `policy_denied:<reason>`.
   - Approval required -> `task.status` `awaiting_approval` and
     `approval.request`.
6. Client sends `approval.decision` (or `POST /v1/agent/approvals/:id`).
   - `deny` -> `task.status` `failed`, detail `approval_deny`.
   - Timeout (default 60s) -> `failed`, detail `approval_timeout`.
   - `approve_once` / `approve_for_task` -> execution proceeds.
7. Desktop tools:
   - Server emits `tool.invoke`.
   - Desktop executes and sends `tool.result` with the same `callId`.
   - If no desktop is online/awake, server emits `task.waiting_for_pc` and sets
     status `waiting_for_pc`. It resumes when `device.state` reports `awake`
     or the desktop reconnects.
   - Tool timeout (default 120s) -> `task.status` `failed`, detail
     `tool_timeout`.
8. Server emits `tool.call` `started` and `finished`, then `usage.update`,
   then `task.status` `completed` or `failed`, persisting assistant text when
   the task completes.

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
DSH Act failures use sanitized `dsh_*` status/detail errors instead of the
legacy tool-detail strings. DSH-structured tool errors returned to the model
use `policy_denied`, `approval_denied`, `approval_timeout`,
`approval_cancelled`, `cancelled`, `tool_timeout`, `tool_failed`, and
`unknown_tool`.

No-tool tasks complete with the short explanation returned by the model (or a
fixed explanation when the model returns none). `task.request` no longer
completes with `Completed 0 tool call(s).`; `user.message` with `mode: "act"`
uses the same automatic tool suggestion and explanation fallback.

### 5.9 DeepSeek Harness Stage 2 (`DSH_ENABLED`)

When `DSH_ENABLED=true`, one-to-one Ask, group chat, natural-language Act/task
flows, routine runs, the document analyser, and authenticated `/api/chat` use
the DeepSeek Harness SDK and its Ollama OpenAI-compatible provider. The
integration uses the `sdk-minimal` profile and supplies a generated Cordis
patch in each isolated runtime home, disables DeepSeek cloud/auth/telemetry and
dangerous optional tools, and runs a one-token startup preflight. Explicit
tool requests and mode `ask` tasks remain legacy. With `DSH_ENABLED=false`,
direct behavior is unchanged. DSH failures are sanitized and never fall back to
Ollama direct or a DeepSeek cloud provider; routines/analyser/`/api/chat` do
not stream to clients.

- Node.js `24.22.3+` or `26.13.1+` is required. Unsupported Node reports
  `node_unsupported` in admin status and DSH turns fail with
  `dsh_node_unsupported`.
- Server startup runs one DSH preflight when enabled: a dedicated temporary
  home/workspace, the same generated patch and guarded child environment, and
  an SDK session capped to `maxTokens: 1` running `Reply with OK.`. The harness
  and temp tree are always closed/removed. Failures are classified as
  `dsh_provider_unreachable`, `dsh_model_not_found`,
  `dsh_model_switch_compaction_failed`, `dsh_context_overflow`, or fallback
  `dsh_start_failed`/`dsh_timeout` and surfaced in `integration/dsh` status
  without stopping HTTP startup.
- Each runtime key is
  `tenantId:userId:think|plain:<capability>:tools|notools`; reasoning effort,
  capability, and tool enablement are fixed per runtime. Runtime homes and
  workspaces are isolated under `DSH_HOME_ROOT`. Each runtime writes a
  per-home `assistant.patch.yml` passed through SDK `options.patches`; it
  inserts/updates the local `ollama` provider (`OLLAMA_API_KEY`, configured
  endpoint/model/context/output limits, zero provider retries),
  `agent-default-model`, enabled compaction with configured
  `headroomTokens`, a `read-only` sandbox policy for the runtime workspace,
  local spill storage/policy (`maxInlineTokens` derived below the window),
  and optional bridge row. It disables DeepSeek auth/LLM/cloud-account and
  telemetry/title/web/shell/subagent/agent-team/workflow rows defensively;
  generated patch files contain no secrets.
- The child receives an allowlisted environment plus
  `OLLAMA_API_KEY=ollama-local`, an unreachable loopback
  `DSH_TELEMETRY_OTLP_URL=http://127.0.0.1:1/v1/logs`,
  `DSH_PERMISSION_MODE=read-only`, `DSH_SYSTEM_PROMPT`, and per-runtime
  loopback bridge `DSH_BRIDGE_URL`/`DSH_BRIDGE_TOKEN`/plugin/tools flags when
  the bridge is mounted; it never inherits other server secrets, parent
  `OLLAMA_API_KEY`, legacy model/context variables, or `NODE_OPTIONS`.
- Act tools use an isolated Cordis bridge plugin plus a loopback
  `127.0.0.1:0` bridge authenticated with a per-runtime constant-time Bearer
  token. The plugin registers `system_info`, `file_read`, `file_write`, and
  `system_notify` only when tools are enabled and posts bounded event/tool
  frames; the backend maps them to `system.info`, `file.read`, `file.write`,
  and `system.notify` and returns structured errors/results. Bridge tokens,
  message content, and tool internals are never logged.
- At most `DSH_MAX_PROCESSES` runtimes may exist per tenant. Additional requests
  queue tenant-wide (up to `DSH_MAX_QUEUE`); overflow fails fast with
  `dsh_busy`. Queued requests abort cleanly. Idle runtimes close after
  `DSH_IDLE_MS`. Turns time out after `DSH_TURN_TIMEOUT_MS` or on client abort.
  Timeout, abort, startup failure, or lost runtimes are discarded; a lost
  runtime is eagerly replaced without replaying the failed turn.
- Conversation/group history is loaded oldest-first and limited to recent
  messages (up to 500). The current user row and assistant placeholder are
  excluded. `buildPrompt` enforces the context budget
  `(ASSISTANT_DSH_CONTEXT_WINDOW - ASSISTANT_DSH_HEADROOM_TOKENS -
  ASSISTANT_DSH_MAX_TOKENS - 256) * 3` characters (minimum 1024; legacy
  `OLLAMA_NUM_CTX`/`DSH_MAX_TOKENS` fall back when the new names are unset),
  keeps the newest history, and shares remaining space between history and
  attachment text. Truncated/omitted system, message, history, or attachment
  content produces persisted notices.
- Effective policy controls reasoning (`document.thinking === true` selects
  `medium`; otherwise `off`; missing/failed lookup fails closed). Ask/group and
  routines stream live `text-delta`/`reasoning-delta` frames with per-attempt
  revision checks, sequence-gap suppression, and final committed-answer suffix
  reconciliation so each visible piece is emitted once. Reasoning is transient,
  never persisted, and group chat discards it. Act keeps task/plan frames and
  completes with the final DSH answer.
- DSH usage parts are deduplicated per attempt; billed input is
  `inputTokens + cacheReadTokens + cacheWriteTokens`. If no live usage was
  counted, committed `assistant/message` usage is used as fallback without
  double counting. Usage updates `tokens.input`/`tokens.output` and broadcasts
  `usage.update`. Direct Ollama provider usage (`prompt_eval_count`/`eval_count`
  or OpenAI-style usage) is also recorded when present.
- Routines run DSH with no tools/history, policy-controlled reasoning, and
  stream assistant text/thinking to the owner; provider usage is recorded.
  The analyser runs DSH with reasoning off, no tools, and bounded transient
  retries for unreadable output; failed/cancelled runs persist no partial
  table. `/api/chat` uses DSH only for valid Bearer identity, records usage,
  and returns the same `{ response }` shape. Authenticated direct Ollama
  `/api/chat` responses also record provider usage when reported.
- Visible notices and final answer text are persisted with the assistant
  message; reasoning and DSH runtime internals are not. Group routine
  execution remains a preexisting unimplemented limitation.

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

DeepSeek Harness `error` codes (when `DSH_ENABLED=true`; group failures are
broadcast as `error` before `group.message.done`):

| Code | Retryable | Meaning |
|---|---|---|
| `dsh_invalid_config` | no | Invalid DSH/Ollama configuration or engine called while disabled |
| `dsh_node_unsupported` | no | Node.js is not `24.22.3+` or `26.13.1+` |
| `dsh_start_failed` | yes | DSH runtime failed to initialize or startup preflight failed without a more specific classification |
| `dsh_provider_unreachable` | yes | Startup preflight could not reach the local Ollama/OpenAI endpoint |
| `dsh_model_not_found` | no | Startup preflight reported that the configured local model is missing/unknown |
| `dsh_model_switch_compaction_failed` | no | Startup preflight hit `MODEL_SWITCH_COMPACTION_FAILED` (compaction headroom too large) |
| `dsh_context_overflow` | no | Startup preflight hit a context-window overflow |
| `dsh_timeout` | yes | DSH turn or startup preflight timed out |
| `dsh_busy` | yes | Tenant runtime and queue are full (`DSH_MAX_PROCESSES`/`DSH_MAX_QUEUE`) |
| `dsh_runtime_failed` | varies | DSH runtime/request failed; retryable reflects transport vs terminal failure |

Structured DSH Act bridge tool callbacks return `{ ok: false, error: { code, message } }`
with `policy_denied` (`denied_by_policy`, `unknown_tool`), `approval_denied`,
`approval_timeout`, `approval_cancelled`, `cancelled`, `tool_timeout`,
`tool_failed`, or `unknown_tool`; these are consumed by the runtime rather than
sent as top-level gateway `error` frames.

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
- Token accounting depends on provider-reported usage; providers that omit usage
  leave token totals unchanged.
- Per-tenant quotas and distributed rate limiting.
- WebSocket connect verifies the JWT only; it does not re-check user status or
  session revocation after the token was issued.
- Attachment blob cleanup/retention after conversation deletion (metadata is
  removed; staged blobs for unlinked uploads are kept).
- DeepSeek Harness live validation against a real Ollama/DSH runtime (including
  startup preflight and provider/model error classification) requires Node.js
  `24.22.3+` or `26.13.1+` and a reachable local Ollama model; CI/unit coverage
  uses the fake harness and validates generated patch configs against the
  installed plugin schemas.
- Structured logging/request IDs (HTTP server shutdown and DSH runtime
  shutdown on server close/`SIGINT`/`SIGTERM` are implemented).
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
| `ALLOWED_ORIGINS` | unset | Comma-separated extra CORS origins (always allows `tauri://localhost` and `http://tauri.localhost`) |
| `CHAT_REQUIRE_AUTH` | `false` | Require Bearer on `/api/chat` |
| `OLLAMA_API_URL` | `http://localhost:11434/api/chat` | LLM endpoint |
| `OLLAMA_MODEL` | `qwen3:8b` | LLM model |
| `OLLAMA_NUM_CTX` | `4096` (direct Ollama); legacy DSH context fallback when `ASSISTANT_DSH_CONTEXT_WINDOW` is unset | Context size hint (direct Ollama and attachment prompt budget when DSH is disabled); DSH requires an integer `>=8192` |
| `OLLAMA_THINK` | `false` | Request/stream direct Ollama reasoning via transient `agent.thinking.delta` (DSH uses effective policy instead) |
| `DSH_ENABLED` | `false` | Route Ask/group chat, natural-language Act/tasks, routines, analyser, and authenticated `/api/chat` through DeepSeek Harness |
| `OLLAMA_OPENAI_URL` | `http://127.0.0.1:11434/v1` | Ollama OpenAI-compatible base URL for DSH (http/https, no credentials) |
| `ASSISTANT_DSH_MODEL` | legacy `DSH_MODEL`, then `OLLAMA_MODEL`, else `qwen3:4b` | DSH model name; written into the generated provider patch |
| `ASSISTANT_DSH_CONTEXT_WINDOW` | `8192` (legacy fallback `OLLAMA_NUM_CTX`) | DSH model context window and prompt budget; integer `>=8192` |
| `ASSISTANT_DSH_MAX_TOKENS` | `min(512, max(128, floor(contextWindow/8)))` (legacy fallback `DSH_MAX_TOKENS`) | DSH model/request max output tokens; positive integer below the context window |
| `ASSISTANT_DSH_HEADROOM_TOKENS` | `min(4096, max(256, floor(contextWindow/8)))` (`1024` at the default `8192` window) | Compaction pressure headroom for `compaction-basic`; non-negative integer |
| `DSH_IDLE_MS` | `600000` | Idle runtime close delay |
| `DSH_MAX_PROCESSES` | `2` | Max DSH runtimes per tenant |
| `DSH_TURN_TIMEOUT_MS` | `240000` | Max DSH turn duration before timeout/discard |
| `DSH_MAX_QUEUE` | `8` | Max queued DSH turns per tenant |
| `DSH_INITIALIZE_TIMEOUT_MS` | `60000` | DSH runtime initialize timeout |
| `DSH_HOME_ROOT` | `~/.harness/dsh` | Parent directory for isolated DSH runtime homes/workspaces |
| `DSH_SYSTEM_PROMPT` | built-in helpful-assistant prompt | DSH system prompt override |
| `MAX_ATTACHMENT_BYTES` | `52428800` | Max decoded attachment upload size (`ATTACHMENT_MAX_BYTES` accepted as legacy alias) |
| `WS_MAX_PAYLOAD` | `max(80 MiB, ceil(MAX_ATTACHMENT_BYTES*4/3) + 2 MiB)` | WebSocket frame size limit |
| `EXPRESS_JSON_LIMIT` | `max(80mb, ceil((MAX_ATTACHMENT_BYTES*4/3 + 2 MiB)/1 MiB)mb)` | Express JSON body limit for base64 payloads |
| `PUBLIC_BASE_URL` | unset | Origin prefix for attachment URLs in `group.turn`/`group.transcript`; relative URL when unset |
| `GROUP_MAX_MEMBERS` | `100` | Maximum members (including host) per group |
| `ATTACHMENT_STAGE_TTL_MS` | `3600000` | Unattached staged attachment retention before cleanup |
| `ATTACHMENT_CLEANUP_INTERVAL_MS` | `300000` | Background staged-attachment cleanup interval |
| `ATTACHMENT_PROMPT_MAX_CHARS` | derived from `ASSISTANT_DSH_CONTEXT_WINDOW` when DSH is enabled, otherwise `OLLAMA_NUM_CTX` (`max(2000, numCtx*2)`) | Max extracted attachment characters in one prompt |
| `ACT_TOOL_CALLING` | `true` (enabled unless `"false"`) | Natural-language Act tool selection |
| `MEMORY_MAX_FILE_BYTES` | `5242880` | Memory file quota |
| `MEMORY_MAX_TOTAL_BYTES` | `52428800` | Memory total quota |
| `MEMORY_MAX_FILE_CHARS` | `5000000` | Per-file character cap (documents) |
| `MEMORY_MAX_TOTAL_CHARS` | `50000000` | Per-user stored character quota |
| `DOCUMENT_MAX_COUNT` | `100` | Max stored `documents/<id>.<ext>` files |
| `MANIFEST_MAX_BYTES` | `262144` | `documents/manifest.json` size cap |
| `ANALYSER_MAX_INPUT_CHARS` | `120000` | Structured run context budget |
| `ANALYSER_MAX_DOCUMENTS` | `40` | Max documents per structured run |
| `ANALYSER_BATCH_DOCS` | `4` | Documents per model call |
| `ANALYSER_MAX_ATTEMPTS` | `3` | Transient model retry attempts |
| `SETTINGS_PHOTO_MAX_CHARS` | `2000000` | Profile photo data URI character cap |
| `SETTINGS_PHOTO_MAX_BYTES` | `floor(SETTINGS_PHOTO_MAX_CHARS*3/4)` (`1500000`) | Profile photo decoded byte cap |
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
| 2026-12-26 | DeepSeek Harness deployment hardening: canonical `ASSISTANT_DSH_MODEL`/`ASSISTANT_DSH_CONTEXT_WINDOW`/`ASSISTANT_DSH_MAX_TOKENS`/`ASSISTANT_DSH_HEADROOM_TOKENS` with legacy fallbacks; per-runtime generated `assistant.patch.yml` under isolated `DSH_HOME` (local Ollama provider/default model, enabled compaction with headroom, read-only sandbox, spill storage/policy, defensive disables for DeepSeek cloud/telemetry/dangerous tools); guarded child env (`OLLAMA_API_KEY`, unreachable OTLP URL, read-only permission); startup one-token preflight with classified `dsh_provider_unreachable`/`dsh_model_not_found`/`dsh_model_switch_compaction_failed`/`dsh_context_overflow` errors, `preflight` status fields, and prompt/attachment budgets using the configured window |
| 2026-12-10 | Initial contract: auth, admin read/write, agent tasks, WS tasks/approvals/tools, usage, audit |
| 2026-12-13 | Document analyser: tenant-scoped memory documents with quotas/idempotency, structured runs (`/v1/analyser/runs`), `analyser.cancel` + `analyser.run.*` frames, `.xlsx` export |
| 2026-12-24 | Settings defaults/validation/policy locks (`invalid:<field>`, `policy_locked`, `version_conflict` + state push); mode `instructions`/`enabled` with system prompt injection; attachment extraction/notices/truncation and upload validation order; natural-language Act tool suggestion with explanation fallback; missing memory docs `not_found`; unknown conversations accepted empty as `"New chat"`; paginated `session.resume`; transient non-persisted thinking and reasoning-tag parsing; unsupported `voice.*`/unknown `analyser.*` -> `not_implemented` without `error` frame |
| 2026-12-25 | DeepSeek Harness Stage 2 (`DSH_ENABLED`, default false): live streamed Ask/group/routine output with final-answer reconciliation; natural-language Act/task tool execution and approvals through the loopback bridge plugin; policy-gated routine thinking; analyser no-tools routed retries; authenticated `/api/chat` DSH routing; provider-reported token usage accounting and `usage.update` for DSH/direct Ollama; capability/tool-aware runtime keys; sanitized failures without Ollama fallback |
| 2026-12-25 | DeepSeek Harness Stage 1 (`DSH_ENABLED`, default false): one-to-one Ask and group chat routing through `@deepseek-ai/dsh-sdk-client`/Ollama OpenAI endpoint with recent history, prompt budgeting and notices, policy-gated reasoning, per-tenant runtime pool/queue/idle/timeout crash replacement, sanitized `dsh_*` errors without fallback, live admin `integration/dsh` status, and HTTP/`SIGINT`/`SIGTERM` runtime shutdown |
| 2026-12-24 | Persistence fixes: tenant-scoped memory/settings/group/attachment persistence and idempotency (migration 012 adds attachment link ordering); strict memory paths (`invalid_path`), manifest validation (`invalid:manifest`) with verbatim preservation, missing reads all `not_found`, quota errors `quota_exceeded`; attachment MIME/extension validation and sanitized names, `too_large`/`size_mismatch`/`attachment_in_use`/`attachment_not_found`, atomic group message linking with `{ ref, kind, name, url }` in `group.turn`/`group.transcript` (including `clientMsgId`), `GROUP_MAX_MEMBERS` with `group_full`, host/admin rules (`member_changes_host_only`), group routine frames reject `not_implemented` only, authenticated `GET /v1/attachments/:ref` download with Tauri CORS, staged cleanup TTL, dynamic WS/Express payload limits, settings photo save/clear/oversize/conflict broadcast semantics, and ack `internal_error` on handler exceptions |
