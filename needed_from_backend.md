# Needed From The Backend

Status: living spec. The desktop app currently runs in **chat-only** mode against
`POST /api/chat`. Everything below is what the backend must add to unlock the rest
of the product.

## 0. Current state (working)

Chat-only mode is complete. The required contract is already implemented:

```
POST /api/chat
body:   { "message": string, "system"?: string }
200:    { "response": string }
4xx/5xx:{ "error": string }
```

- No auth, no history, non-streaming.
- The desktop calls it through the Vite dev proxy (`/api` -> `CHAT_API_TARGET`),
  and `desktop/.env.local` enables chat-only mode with `VITE_CHAT_API=/api/chat`.
- **If you only need chat, nothing else is required.**

Optional chat improvements:
- CORS (needed only when the app is not behind a same-origin proxy).
- Request timeout so a hung Ollama call does not hang the UI.
- Streaming (SSE or chunked) so replies render token-by-token.
- Multi-turn history (`messages[]` or a server-side conversation store).

---

## 1. Two integration modes

The frontend supports two mutually exclusive modes:

| Mode | Transport | Enable | Backend work |
|---|---|---|---|
| Chat-only (current) | `POST /api/chat` | `VITE_CHAT_API` set | Done |
| Gateway | WebSocket + REST | `VITE_CHAT_API` unset | This document |

Switching to the gateway means removing `VITE_CHAT_API` from `desktop/.env.local`
and implementing sections 2–6.

---

## 2. Authentication and sessions

Source contracts: `desktop/src/auth/authApi.ts`,
`desktop/src/auth/session.ts`, `admin/src/DeviceAuthorize.tsx`,
`admin/src/api.ts`.

### 2.1 Token pair shape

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

- Access token authorizes the WebSocket (`?token=`) and REST calls.
- Refresh tokens are **single-use and rotated** on every refresh.
- Admin and desktop tokens must be **kind-bound** (an admin refresh token is
  rejected by desktop routes and vice versa).

### 2.2 Public auth routes

| Method | Path | Body | Success |
|---|---|---|---|
| POST | `/auth/authorize` | `{ email, password, redirectUri }` | `{ code }` (single-use, ~60s TTL) |
| POST | `/auth/token` | `{ code }` | Token pair |
| POST | `/auth/refresh` | `{ refreshToken }` | Token pair (rotated) |
| POST | `/auth/logout` | `{ refreshToken }` | `{ ok: true }` |
| POST | `/auth/forgot-password` | `{ email }` | `202 { ok: true }` (same for unknown emails) |
| POST | `/auth/reset-password` | `{ token, password }` | `{ ok: true }` (min 12 chars) |
| POST | `/v1/support/exchange` | `{ handoffToken }` | Token pair (support impersonation) |

Rules:
- `/auth/authorize` must allow only the app's scheme
  `com.companion.desktop://auth/callback` and `http(s)://localhost|127.0.0.1/...`
  redirects; reject everything else.
- The redirect carries only a single-use `code`, never a token.
- Generic responses for forgot-password (no account enumeration).
- Audit both authorization and support exchanges.

### 2.3 Admin auth routes

| Method | Path | Body |
|---|---|---|
| POST | `/v1/admin/auth/login` | `{ email, password }` -> token pair (kind=admin) |
| POST | `/v1/admin/auth/refresh` | `{ refreshToken }` -> token pair |
| POST | `/v1/admin/auth/logout` | `{ refreshToken }` |
| POST | `/v1/admin/auth/step-up` | `{ password, refreshToken? }` (Bearer required) |

Add a 5-minute `auth_time` window that step-up renews for sensitive admin actions.

### 2.4 WebSocket auth

- Endpoint: `wss://<origin>/desktop?token=<accessToken>`
- Expired/revoked token: close with code **4401**.
- The client then refreshes once and re-dials; repeated failure returns to login.

---

## 3. Gateway protocol (WebSocket)

Source contracts: `desktop/src/gateway/client.ts`,
`desktop/src/gateway/useGateway.ts`, `desktop/src/gateway/store.ts`,
`packages/protocol/src/index.ts`.

### 3.1 Envelope

```json
{
  "v": "1",
  "channel": "desktop",
  "id": "uuid",
  "seq": 123,
  "ts": 1730000000000,
  "type": "agent.message.delta",
  "payload": {},
  "signature": ""
}
```

- `seq` is monotonic per connection; the client tracks it and sends
  `session.resume { lastSeq }` after reconnect to replay missed events.
- `ack` and `error` are protocol-level replies:

```json
{ "type": "ack",   "payload": { "refId": "<envelope id>", "status": "accepted|duplicate|rejected", "detail": "optional" } }
{ "type": "error", "payload": { "code": "string", "message": "string", "retryable": true } }
```

- Decide whether `signature` is enforced. The desktop currently sends `""`.

### 3.2 On connect the client sends

```
routine.list
mode.list
users.list
memory.read   { file: "memory.md" }
memory.read   { file: "agent.md" }
memory.read   { file: "documents/manifest.json" }
device.state  { state: "awake" }
```

### 3.3 Client -> server frames

| Type | Payload |
|---|---|
| `session.resume` | `{ lastSeq }` |
| `user.message` | `{ clientMsgId, conversationId, text, mode: "ask"\|"act", attachments[], skillIds[] }` |
| `user.cancel` | `{ reason: "user"\|"timeout"\|"lock" }` |
| `attachment.upload` | `{ ref, name, mime, size, data }` (base64, staged before the message) |
| `device.state` | `{ state: "awake"\|"locked"\|"sleeping"\|"offline" }` |
| `routine.list` | `{ requestId }` |
| `routine.run_now` | `{ routineId, missedRunId, groupId? }` |
| `memory.read` | `{ file, requestId }` |
| `memory.save` | `{ file, content, baseSha256, requestId }` |
| `settings.update` | `{ agentName?, tone?, avatar?, voice?, language?, theme?, username?, photo?, baseVersion }` |
| `mode.list` | `{ requestId }` |
| `users.list` | `{ requestId }` |
| `approval.decision` | `{ requestId, decision: "approve_once"\|"approve_for_task"\|"deny" }` |
| `group.create` | `{ groupId, name }` |
| `group.add_member` | `{ groupId, email }` |
| `group.remove_member` | `{ groupId, userId }` |
| `group.set_admin` | `{ groupId, userId, admin }` |
| `group.sync` | `{ requestId }` |
| `group.open` | `{ groupId, requestId }` |
| `group.message` | `{ groupId, clientMsgId, text, mode, attachments[], skillIds[] }` |
| `group.routine.upsert` | `{ groupId, routineId?, name, intervalMs, prompt }` |
| `group.routine.delete` | `{ groupId, routineId }` |
| `group.routine.list` | `{ groupId, requestId }` |
| `voice.session.start` | `{ sessionId, mode: "push_to_talk"\|"tap"\|"hands_free", language? }` |
| `voice.audio` | `{ seq, durationMs, data }` (base64 PCM16 mono @16kHz) |
| `voice.session.end` | `{ reason: "user"\|"lock"\|"disconnect"\|"error"\|"auto_stop" }` |

### 3.4 Server -> desktop frames

| Type | Payload |
|---|---|
| `instance.state` | `{ state: "starting"\|"ready"\|"grace"\|"suspended" }` |
| `agent.message.delta` | `{ conversationId, messageId, text }` |
| `agent.message.done` | `{ conversationId, messageId, attachments?[] }` |
| `agent.thinking.delta` | `{ text }` |
| `agent.plan.update` | `{ steps: [{ index, text, status: "pending"\|"active"\|"done"\|"failed"\|"skipped" }] }` |
| `task.status` | `{ taskId, status, title, detail? }` |
| `task.waiting_for_pc` | `{ taskId, reason, blockedTool }` |
| `tool.call` | `{ callId, taskId?, tool, phase: "started"\|"finished", durationMs?, argsSummary?, result?: { status } }` |
| `approval.request` | `{ requestId, taskId, tool, summary, params:[{key,value}], risk, expiresAt, requiresLocalConfirm }` |
| `companion.cancel` / `companion.revoke` | `{ requestId }` |
| `subagent` | `{ phase: "spawned"\|"finished", label }` |
| `artifact.created` | `{ taskId?, artifact: { name, mime, size } }` |
| `usage.update` | `{ period, tokens:{input,output}, toolCalls, desktopActions, vmMinutes }` |
| `routine.state` | `{ routines:[{ id, name, intervalMs, nextRunAt, paused }], missed:[{ routineId, runId, name, scheduledFor }] }` |
| `routine.missed` | `{ routineId, runId, name, scheduledFor }` |
| `memory.state` | `{ file, content, sha256, version }` |
| `mode.state` | `{ modes:[{ id, name, description, triggers[] }] }` |
| `users.state` | `{ requestId?, users:[{ userId, displayName, email }] }` |
| `settings.updated` | `{ agentName, tone, avatar, language, theme, username?, photo?, version }` |
| `group.list` | `{ groups:[{ groupId, name, hostUserId, createdAt, members[], admins[] }] }` |
| `group.transcript` | `{ groupId, messages:[{ id, role, text, senderId?, senderName?, ts, attachments[] }] }` |
| `group.turn` | `{ groupId, message:{ id, role, text, senderId?, senderName?, ts, attachments[] } }` |
| `group.message.delta` | `{ groupId, messageId, text }` |
| `group.message.done` | `{ groupId, messageId }` |
| `group.routine.state` | `{ groupId, routines:[...], missed:[...] }` |
| `voice.transcript.partial` | `{ text, sessionId }` |
| `voice.transcript.final` | `{ text, sessionId, autoSend }` |
| `voice.tts.chunk` | `{ sessionId, seq, mime, data, last }` |
| `policy.update` | `{ version, policy, signature }` |

Notes:
- `ack` every mutating frame; use `status: "duplicate"` idempotently by
  `clientMsgId`/`requestId` where provided.
- `memory.save` conflict: reject with `detail: "conflict"`; client refetches.
- `settings.update` conflict: reject when `baseVersion` is stale.
- Route `user.message` to the existing `/api/chat` LLM path while you grow the
  rest; emit deltas then done so the transcript works.

---

## 4. Feature requirements beyond endpoints

| Feature | Needs |
|---|---|
| Chat | Conversation + message persistence; idempotency; cancel; attachments |
| Settings | Versioned settings doc per user; conflict detection; profile photo size limit |
| Memory/Documents | sha256 + version per file; `documents/manifest.json`; quotas |
| Tasks/Approvals | Tool-execution orchestration; approval state machine; timeouts; audit |
| Routines | Scheduler/worker; fire + missed-run bookkeeping; per-user and per-group |
| Modes | CRUD + assignment of skill modes per tenant/user |
| Users | Tenant directory + RBAC |
| Projects/Groups | Membership rules, host/admins, transcripts, group schedules |
| Voice | STT pipeline (PCM16 -> transcript) and TTS pipeline (text/audio chunks) |
| Device lifecycle | Track awake/locked/sleeping/offline; "waiting for PC" decisions |
| Policy | Drafts -> publish -> effective evaluation; push versions to desktops |

---

## 5. Admin console REST

Source: `admin/src/api.ts`. All authenticated routes are under `/v1/admin/...`
with a Bearer access token; enforce RBAC, tenant scoping, and step-up where
applicable.

- Auth: `POST /v1/admin/auth/{login,refresh,logout,step-up}`
- Tenants: `GET /v1/admin/tenants`
- Users: `GET/POST /v1/admin/tenants/:tenantId/users`,
  `PATCH .../users/:userId/status`, `POST .../users/:userId/...`,
  `POST .../users/import`, `POST .../users/:userId/support-login`,
  `GET .../users/:userId`
- Sessions: `GET .../sessions`
- Tasks: `GET .../tasks`
- Groups: `GET .../groups`, `PATCH .../groups/:groupId`
- Modes: `GET/POST .../modes`, `PATCH/DELETE .../modes/:modeId`,
  `GET .../modes/usage`
- Devices: `GET .../devices`, `POST .../devices/:deviceId/revoke`
- Enrollment: `POST .../enrollment-tokens`
- Policy: `POST .../policy/drafts`, `POST .../policy/:id/publish`,
  `GET .../policy/effective?subject=`
- Audit: `GET .../audit`
- Exports: `GET .../{users|audit|...}/export.csv`
- Integrity: `GET .../integrity`
- Usage: `GET .../usage`, `GET .../usage/series?from&to&bucketSec&userId`
- Health: `GET /healthz`
- DSH integration: `GET .../integration/dsh`

---

## 6. Data model (minimum)

- `tenants(id, name, status, created_at)`
- `users(id, tenant_id, email, password_hash, display_name, status, role)`
- `refresh_tokens(id, user_id, kind, token_hash, expires_at, rotated_from, revoked_at)`
- `devices(id, user_id, name, platform, last_seen, revoked_at)`
- `conversations(id, user_id, title, updated_at)`
- `messages(id, conversation_id, role, text, sender_id, created_at)`
- `attachments(id, message_id, name, mime, size, storage_key)`
- `memory_files(user_id, file, content, sha256, version, updated_at)`
- `settings(user_id, doc_json, version, updated_at)`
- `tasks(id, user_id, status, title, detail, updated_at)`
- `approvals(id, task_id, tool, summary, risk, expires_at, decision)`
- `routines(id, user_id, group_id, name, interval_ms, prompt, paused, next_run_at)`
- `routine_runs(id, routine_id, scheduled_for, status)`
- `modes(id, tenant_id, name, description, triggers_json)`
- `groups(id, tenant_id, name, host_user_id, created_at)`
- `group_members(group_id, user_id, role)`
- `group_messages(id, group_id, sender_id, text, created_at)`
- `usage_events(id, user_id, kind, amount, period)`
- `audit_log(id, tenant_id, actor_id, action, target, at, meta_json)`
- `policies(id, tenant_id, version, document_json, status, published_at)`

---

## 7. Cross-cutting requirements

- TLS everywhere; WebSocket over `wss://` in production.
- Authentication + authorization on every route; tenant isolation.
- RBAC for admin routes; step-up for sensitive actions.
- Audit log for auth, support, policy, device revoke, approvals.
- Rate limiting on auth and chat; per-tenant quotas.
- Idempotency for message send and mutations.
- CORS only if the app is served cross-origin (dev uses a proxy).
- Secrets management for `OLLAMA_API_URL`, model config, signing keys.
- Migrations, backups, health checks, structured logging.

---

## 8. Phased delivery + acceptance criteria

### Phase 1 - Auth + persistent/streaming chat
- Implement section 2 auth routes and the section 3 envelope basics
  (`session.resume`, `ack`/`error`, `4401`, `user.message`,
  `agent.message.delta`/`done`, `user.cancel`).
- Persist conversations/messages.
- Done when: login -> desktop opens, sends a message over WS, receives a
  streamed reply, survives reconnect via `lastSeq`, logout revokes sessions.

### Phase 2 - Settings, memory, modes, routines
- Add `settings.*`, `memory.*`, `mode.*`, `routine.*` frames + versioning.
- Done when: edits sync across two devices, memory conflicts are detected,
  routines fire and missed runs appear.

### Phase 3 - Tasks, approvals, tools, usage
- Add `task.*`, `tool.call`, `approval.*`, `agent.plan/thinking`, `usage.*`.
- Done when: an Act-mode request asks for approval, the decision is enforced,
  activity and usage render.

### Phase 4 - Projects/groups + voice
- Add `group.*` and `voice.*` frames.
- Done when: two users share a project transcript, group routines fire, and a
  voice turn yields a transcript + spoken reply.

### Phase 5 - Admin console + policy
- Implement section 5 and policy drafts/publish/effective + `policy.update`.
- Done when: `/v1/admin/*` powers every console screen and policy changes
  reach desktops.

---

## 9. Open decisions

1. Is a full gateway required, or does chat-only remain the target?
2. Should `/api/chat` grow history/streaming, or is the WS gateway the only
   future chat path?
3. Is envelope `signature` enforced, or left as an empty field?
4. Where do binaries/attachments live (object storage vs filesystem)?
5. Which STT/TTS providers for voice?
6. Single-tenant or multi-tenant from day one?
