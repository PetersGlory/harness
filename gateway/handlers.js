const crypto = require("crypto");
const { build } = require("../utils/envelope");
const { uuid } = require("../utils/security");
const chatModel = require("../models/chatModel");
const settingsModel = require("../models/settingsModel");
const memoryModel = require("../models/memoryModel");
const modeModel = require("../models/modeModel");
const routineModel = require("../models/routineModel");
const { broadcastToUser } = require("./broadcast");
const routineRunner = require("../services/routineRunner");
const routineScheduler = require("../services/routineScheduler");
const taskRunner = require("../services/taskRunner");
const analyserRunner = require("../services/analyserRunner");
const { streamChatParts } = require("./ollama");

const EMPTY_SHA256 = crypto.createHash("sha256").update("").digest("hex");
const OLLAMA_THINK = process.env.OLLAMA_THINK === "true";

const MEMORY_PATH_RE = /^[A-Za-z0-9._/-]{1,255}$/;
const DOCUMENT_PATH_RE = /^documents\/([A-Za-z0-9._-]+)\.(md|csv|ppt|pdf)$/;
const MEMORY_MAX_FILE_BYTES = Number(process.env.MEMORY_MAX_FILE_BYTES || 1048576);
const MEMORY_MAX_TOTAL_BYTES = Number(process.env.MEMORY_MAX_TOTAL_BYTES || 10485760);
const MEMORY_MAX_FILE_CHARS = Number(process.env.MEMORY_MAX_FILE_CHARS || 500000);
const MEMORY_MAX_TOTAL_CHARS = Number(process.env.MEMORY_MAX_TOTAL_CHARS || 5000000);
const DOCUMENT_MAX_COUNT = Number(process.env.DOCUMENT_MAX_COUNT || 100);
const MANIFEST_MAX_BYTES = Number(process.env.MANIFEST_MAX_BYTES || 262144);
const SETTINGS_PHOTO_MAX_BYTES = Number(process.env.SETTINGS_PHOTO_MAX_BYTES || 524288);
const SETTINGS_FIELDS = [
  "agentName",
  "tone",
  "avatar",
  "voice",
  "language",
  "theme",
  "username",
  "photo",
];

function isValidMemoryPath(file) {
  if (typeof file !== "string" || !MEMORY_PATH_RE.test(file)) return false;
  if (file.startsWith("/") || file.includes("..")) return false;
  if (file === "memory.md" || file === "agent.md") return true;
  if (file === memoryModel.MANIFEST_FILE) return true;
  const match = DOCUMENT_PATH_RE.exec(file);
  if (!match) return false;
  const id = match[1];
  return id !== "." && id !== "..";
}

async function sendFrame(ctx, type, payload) {
  if (!ctx.ws || ctx.ws.readyState !== 1) return null;
  const envelope = build(type, payload);
  const seq = await chatModel.appendEvent({
    userId: ctx.userId,
    envelopeId: envelope.id,
    type,
    payload: envelope.payload,
    ts: envelope.ts,
  });
  envelope.seq = seq;
  ctx.connSeq = seq;
  ctx.ws.send(JSON.stringify(envelope));
  return envelope;
}

async function ack(ctx, refId, status, detail) {
  const payload = { refId, status };
  if (detail) payload.detail = detail;
  return sendFrame(ctx, "ack", payload);
}

async function sendError(ctx, code, message, retryable = false) {
  return sendFrame(ctx, "error", { code, message, retryable: Boolean(retryable) });
}

async function runChat(ctx, { conversationId, messageId, text, ts }) {
  const controller = new AbortController();
  ctx.streams.set(messageId, controller);
  const messageTs = Number(ts) || Date.now();
  let full = "";
  let answerStarted = false;

  try {
    for await (const part of streamChatParts({
      message: text,
      signal: controller.signal,
      think: OLLAMA_THINK,
    })) {
      if (part.type === "thinking") {
        if (answerStarted) continue;
        await sendFrame(ctx, "agent.thinking.delta", {
          conversationId,
          messageId,
          text: part.text,
          ts: messageTs,
        });
        continue;
      }

      answerStarted = true;
      full += part.text;
      await sendFrame(ctx, "agent.message.delta", {
        conversationId,
        messageId,
        text: part.text,
        ts: messageTs,
      });
    }

    await chatModel.updateMessageText(messageId, full);
    await sendFrame(ctx, "agent.message.done", {
      conversationId,
      messageId,
      ts: messageTs,
    });
  } catch (err) {
    await chatModel.updateMessageText(messageId, full);
    if (err.name === "AbortError") {
      await sendFrame(ctx, "agent.message.done", {
        conversationId,
        messageId,
        ts: messageTs,
      });
    } else {
      console.error("chat stream failed", err.message);
      await sendError(ctx, "ai_failed", "AI service failed", true);
      await sendFrame(ctx, "agent.message.done", {
        conversationId,
        messageId,
        ts: messageTs,
      });
    }
  } finally {
    ctx.streams.delete(messageId);
  }

  return full;
}

async function handleUserMessage(ctx, envelope) {
  const { clientMsgId, conversationId, text, mode, tool } = envelope.payload || {};
  if (typeof text !== "string" || !text.trim()) {
    await ack(ctx, envelope.id, "rejected", "text_required");
    return;
  }

  let conversation;
  try {
    conversation = await chatModel.ensureConversation(
      ctx.userId,
      conversationId,
      text.slice(0, 80)
    );
  } catch (err) {
    await ack(ctx, envelope.id, "rejected", err.code || "conversation_error");
    return;
  }

  if (clientMsgId) {
    const existing = await chatModel.findMessageByClientId(conversation.id, clientMsgId);
    if (existing) {
      await ack(ctx, envelope.id, "duplicate");
      return;
    }
  }

  try {
    await chatModel.addMessage({
      id: uuid(),
      conversationId: conversation.id,
      role: "user",
      text,
      senderId: ctx.userId,
      clientMsgId,
    });
  } catch (err) {
    if (err.code === "ER_DUP_ENTRY") {
      await ack(ctx, envelope.id, "duplicate");
      return;
    }
    throw err;
  }

  if (mode === "act") {
    const { task, specs } = await taskRunner.startTask({
      userId: ctx.userId,
      tenantId: ctx.tenantId,
      conversationId: conversation.id,
      text,
      mode: "act",
      tool,
    });
    await ack(ctx, envelope.id, "accepted");
    if (specs.length) return;

    const assistantId = uuid();
    const assistant = await chatModel.addMessage({
      id: assistantId,
      conversationId: conversation.id,
      role: "assistant",
      text: "",
      senderId: null,
      clientMsgId: null,
    });
    runChat(ctx, {
      conversationId: conversation.id,
      messageId: assistant.id,
      text,
      ts: assistant.createdAt,
    })
      .then(() => taskRunner.completeSimpleTask(task, "Completed."))
      .catch((err) => console.error("act chat failed", err.message));
    return;
  }

  const assistantId = uuid();
  const assistant = await chatModel.addMessage({
    id: assistantId,
    conversationId: conversation.id,
    role: "assistant",
    text: "",
    senderId: null,
    clientMsgId: null,
  });

  await ack(ctx, envelope.id, "accepted");
  runChat(ctx, {
    conversationId: conversation.id,
    messageId: assistant.id,
    text,
    ts: assistant.createdAt,
  });
}

async function handleResume(ctx, envelope) {
  const lastSeq = Number(envelope.payload?.lastSeq) || 0;
  const rows = await chatModel.eventsAfter(ctx.userId, lastSeq);
  for (const row of rows) {
    if (ctx.ws.readyState !== 1) break;
    let payload = {};
    try {
      payload = JSON.parse(row.payload_json || "{}");
    } catch {
      payload = {};
    }
    ctx.ws.send(
      JSON.stringify({
        v: "1",
        channel: "desktop",
        id: row.envelope_id,
        seq: Number(row.id),
        ts: Number(row.ts),
        type: row.type,
        payload,
        signature: "",
      })
    );
  }
  await ack(ctx, envelope.id, "accepted");
}

async function handleConversationHistory(ctx, envelope) {
  const conversationId = envelope.payload?.conversationId;
  if (typeof conversationId !== "string" || !conversationId) {
    await ack(ctx, envelope.id, "rejected", "conversation_required");
    return;
  }
  const messages = await chatModel.listMessages(conversationId, ctx.userId);
  await ack(ctx, envelope.id, "accepted");
  await sendFrame(ctx, "conversation.history", {
    requestId: envelope.payload?.requestId,
    conversationId,
    messages,
  });
}

async function handleCancel(ctx, envelope) {
  for (const controller of ctx.streams.values()) {
    controller.abort();
  }
  ctx.streams.clear();
  await taskRunner.cancelActiveForUser(ctx.userId);
  await ack(ctx, envelope.id, "accepted");
}

async function handleDeviceState(ctx, envelope) {
  const state = envelope.payload?.state || "awake";
  await chatModel.touchDevice(ctx.userId, state, envelope.payload?.name, envelope.payload?.platform);
  await taskRunner.resumeWaiting(ctx.userId);
  await ack(ctx, envelope.id, "accepted");
}

async function handleTaskRequest(ctx, envelope) {
  const { text, mode, tool, conversationId, title } = envelope.payload || {};
  if (typeof text !== "string" || !text.trim()) {
    await ack(ctx, envelope.id, "rejected", "text_required");
    return;
  }
  const { task } = await taskRunner.startTask({
    userId: ctx.userId,
    tenantId: ctx.tenantId,
    conversationId,
    text,
    mode: mode || "act",
    title,
    tool,
  });
  await ack(ctx, envelope.id, "accepted");
  await sendFrame(ctx, "task.accepted", { taskId: task.id, status: task.status });
}

async function handleTaskCancel(ctx, envelope) {
  const taskId = envelope.payload?.taskId;
  if (!taskId) {
    await ack(ctx, envelope.id, "rejected", "task_required");
    return;
  }
  const result = await taskRunner.cancelTask(ctx.userId, taskId);
  await ack(ctx, envelope.id, result.ok ? "accepted" : "rejected", result.reason);
}

async function handleApprovalDecision(ctx, envelope) {
  const approvalId = envelope.payload?.approvalId || envelope.payload?.requestId;
  const decision = envelope.payload?.decision;
  if (!approvalId) {
    await ack(ctx, envelope.id, "rejected", "approval_required");
    return;
  }
  const result = await taskRunner.resolveApproval(ctx.userId, approvalId, decision);
  await ack(ctx, envelope.id, result.ok ? "accepted" : "rejected", result.reason);
}

async function handleToolResult(ctx, envelope) {
  const handled = await taskRunner.handleToolResult(ctx.userId, envelope.payload || {});
  await ack(ctx, envelope.id, handled ? "accepted" : "rejected", handled ? undefined : "unknown_call");
}

async function sendRoutineState(ctx, requestId) {
  const routines = await routineModel.listByUser(ctx.userId);
  const missed = await routineModel.missedForUser(ctx.userId);
  const payload = {
    routines: routines.map((r) => ({
      id: r.id,
      name: r.name,
      intervalMs: Number(r.interval_ms),
      nextRunAt: Number(r.next_run_at),
      paused: Boolean(r.paused),
    })),
    missed: missed.map((m) => ({
      routineId: m.routineId,
      runId: m.runId,
      name: m.name,
      scheduledFor: Number(m.scheduledFor),
    })),
  };
  if (requestId) payload.requestId = requestId;
  return sendFrame(ctx, "routine.state", payload);
}

async function handleRoutineList(ctx, envelope) {
  await ack(ctx, envelope.id, "accepted");
  await sendRoutineState(ctx, envelope.payload?.requestId);
}

async function handleRoutineRunNow(ctx, envelope) {
  const { routineId, missedRunId, groupId } = envelope.payload || {};
  if (groupId) {
    await ack(ctx, envelope.id, "rejected", "group_not_supported");
    return;
  }
  if (!routineId) {
    await ack(ctx, envelope.id, "rejected", "routine_required");
    return;
  }

  const routine = await routineModel.getOwned(ctx.userId, routineId);
  if (!routine) {
    await ack(ctx, envelope.id, "rejected", "not_found");
    return;
  }

  let runId = missedRunId;
  if (runId) {
    const run = await routineModel.getRun(runId);
    if (!run || run.routine_id !== routineId) {
      await ack(ctx, envelope.id, "rejected", "run_not_found");
      return;
    }
    if (run.status === "running" || run.status === "done") {
      await ack(ctx, envelope.id, "duplicate");
      return;
    }
  } else {
    runId = uuid();
    const created = await routineModel.createRun({
      id: runId,
      routineId,
      scheduledFor: Date.now(),
      status: "pending",
    });
    if (!created) {
      await ack(ctx, envelope.id, "duplicate");
      return;
    }
  }

  await ack(ctx, envelope.id, "accepted");
  routineRunner
    .runRoutine(routine, runId)
    .then(() => routineScheduler.broadcastRoutineState(ctx.userId))
    .catch((err) => console.error("run_now failed", err.message));
}

async function handleModeList(ctx, envelope) {
  const modes = await modeModel.listByTenant(ctx.tenantId);
  await ack(ctx, envelope.id, "accepted");
  await sendFrame(ctx, "mode.state", { modes });
}

async function handleUsersList(ctx, envelope) {
  await ack(ctx, envelope.id, "accepted");
  await sendFrame(ctx, "users.state", {
    requestId: envelope.payload?.requestId,
    users: [
      {
        userId: ctx.userId,
        displayName: ctx.email,
        email: ctx.email,
      },
    ],
  });
}

async function handleMemoryRead(ctx, envelope) {
  const file = envelope.payload?.file;
  if (!isValidMemoryPath(file)) {
    await ack(ctx, envelope.id, "rejected", "invalid_file");
    return;
  }

  const row = await memoryModel.get(ctx.userId, ctx.tenantId, file);
  await ack(ctx, envelope.id, "accepted");
  await sendFrame(
    ctx,
    "memory.state",
    row
      ? {
          file: row.file,
          content: row.content,
          sha256: row.sha256,
          version: row.version,
        }
      : { file, content: "", sha256: EMPTY_SHA256, version: 0 }
  );
}

async function handleMemorySave(ctx, envelope) {
  const { file, content, baseSha256, requestId } = envelope.payload || {};
  if (!isValidMemoryPath(file)) {
    await ack(ctx, envelope.id, "rejected", "invalid_file");
    return;
  }
  if (typeof content !== "string") {
    await ack(ctx, envelope.id, "rejected", "content_required");
    return;
  }
  if (typeof baseSha256 !== "string") {
    await ack(ctx, envelope.id, "rejected", "base_sha_required");
    return;
  }
  if (requestId !== undefined && requestId !== null) {
    if (typeof requestId !== "string" || requestId.length === 0 || requestId.length > 128) {
      await ack(ctx, envelope.id, "rejected", "invalid_request_id");
      return;
    }
  }
  if (file === memoryModel.MANIFEST_FILE) {
    try {
      const parsed = JSON.parse(content);
      if (!parsed || typeof parsed !== "object") throw new Error("manifest");
    } catch {
      await ack(ctx, envelope.id, "rejected", "manifest_invalid");
      return;
    }
  }
  if (Buffer.byteLength(content, "utf8") > MEMORY_MAX_FILE_BYTES) {
    await ack(ctx, envelope.id, "rejected", "file_too_large");
    return;
  }

  const sha256 = crypto.createHash("sha256").update(content).digest("hex");
  const result = await memoryModel.saveIfSha({
    userId: ctx.userId,
    tenantId: ctx.tenantId,
    file,
    content,
    baseSha256,
    sha256,
    requestId: requestId || null,
    maxFileBytes: MEMORY_MAX_FILE_BYTES,
    maxTotalBytes: MEMORY_MAX_TOTAL_BYTES,
    maxFileChars: MEMORY_MAX_FILE_CHARS,
    maxTotalChars: MEMORY_MAX_TOTAL_CHARS,
    maxDocumentCount: DOCUMENT_MAX_COUNT,
    manifestMaxBytes: MANIFEST_MAX_BYTES,
  });

  if (result.conflict) {
    await ack(ctx, envelope.id, "rejected", "conflict");
    const current = await memoryModel.get(ctx.userId, ctx.tenantId, file);
    if (current) {
      await sendFrame(ctx, "memory.state", current);
    }
    return;
  }
  if (result.error) {
    await ack(ctx, envelope.id, "rejected", result.error);
    return;
  }
  if (result.duplicate) {
    await ack(ctx, envelope.id, "duplicate");
    const current = await memoryModel.get(ctx.userId, ctx.tenantId, result.file || file);
    if (current) {
      await broadcastToUser(ctx.userId, "memory.state", current);
    }
    return;
  }

  await ack(ctx, envelope.id, "accepted");
  await broadcastToUser(ctx.userId, "memory.state", {
    file,
    content,
    sha256,
    version: result.version,
  });
}

async function handleSettingsUpdate(ctx, envelope) {
  const payload = envelope.payload || {};
  const baseVersion = Number(payload.baseVersion);
  if (payload.baseVersion === undefined || payload.baseVersion === null || Number.isNaN(baseVersion)) {
    await ack(ctx, envelope.id, "rejected", "base_version_required");
    return;
  }

  const patch = {};
  for (const field of SETTINGS_FIELDS) {
    if (!(field in payload)) continue;
    const value = payload[field];
    if (value === null) {
      patch[field] = null;
      continue;
    }
    if (typeof value !== "string") {
      await ack(ctx, envelope.id, "rejected", `invalid_${field}`);
      return;
    }
    if (field === "photo" && Buffer.byteLength(value, "utf8") > SETTINGS_PHOTO_MAX_BYTES) {
      await ack(ctx, envelope.id, "rejected", "photo_too_large");
      return;
    }
    if (value.length > 4096) {
      await ack(ctx, envelope.id, "rejected", `invalid_${field}`);
      return;
    }
    patch[field] = value;
  }

  const result = await settingsModel.updateIfVersion(ctx.userId, baseVersion, patch);
  if (result.conflict) {
    await ack(ctx, envelope.id, "rejected", "conflict");
    await sendFrame(ctx, "settings.updated", {
      ...result.doc,
      version: result.version,
    });
    return;
  }

  await ack(ctx, envelope.id, "accepted");
  await broadcastToUser(ctx.userId, "settings.updated", {
    ...result.doc,
    version: result.version,
  });
}

async function handleAnalyserCancel(ctx, envelope) {
  const runId = envelope.payload?.runId;
  if (typeof runId !== "string" || !runId) {
    await ack(ctx, envelope.id, "rejected", "run_required");
    return;
  }
  const result = await analyserRunner.cancel(ctx.userId, runId);
  await ack(ctx, envelope.id, result.ok ? "accepted" : "rejected", result.reason);
}

async function handleMessage(ctx, raw) {
  let envelope;
  try {
    envelope = JSON.parse(raw.toString());
  } catch {
    await sendError(ctx, "invalid_json", "Frame is not valid JSON");
    return;
  }

  if (!envelope || typeof envelope.type !== "string") {
    await sendError(ctx, "invalid_frame", "Frame is missing type");
    return;
  }

  switch (envelope.type) {
    case "session.resume":
      return handleResume(ctx, envelope);
    case "user.message":
      return handleUserMessage(ctx, envelope);
    case "conversation.history":
      return handleConversationHistory(ctx, envelope);
    case "user.cancel":
      return handleCancel(ctx, envelope);
    case "device.state":
      return handleDeviceState(ctx, envelope);
    case "task.request":
      return handleTaskRequest(ctx, envelope);
    case "task.cancel":
      return handleTaskCancel(ctx, envelope);
    case "approval.decision":
      return handleApprovalDecision(ctx, envelope);
    case "tool.result":
      return handleToolResult(ctx, envelope);
    case "routine.list":
      return handleRoutineList(ctx, envelope);
    case "routine.run_now":
      return handleRoutineRunNow(ctx, envelope);
    case "mode.list":
      return handleModeList(ctx, envelope);
    case "users.list":
      return handleUsersList(ctx, envelope);
    case "memory.read":
      return handleMemoryRead(ctx, envelope);
    case "memory.save":
      return handleMemorySave(ctx, envelope);
    case "settings.update":
      return handleSettingsUpdate(ctx, envelope);
    case "analyser.cancel":
      return handleAnalyserCancel(ctx, envelope);
    default:
      await ack(ctx, envelope.id, "rejected", "unsupported_type");
      await sendError(
        ctx,
        "unsupported_type",
        `Unsupported frame type: ${envelope.type}`
      );
  }
}

module.exports = { handleMessage, sendFrame, sendError };
