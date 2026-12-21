const crypto = require("crypto");
const { build } = require("../utils/envelope");
const { uuid } = require("../utils/security");
const chatModel = require("../models/chatModel");
const settingsModel = require("../models/settingsModel");
const memoryModel = require("../models/memoryModel");
const modeModel = require("../models/modeModel");
const routineModel = require("../models/routineModel");
const groupModel = require("../models/groupModel");
const userModel = require("../models/userModel");
const usageModel = require("../models/usageModel");
const attachmentModel = require("../models/attachmentModel");
const { audit } = require("../utils/audit");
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
const ATTACHMENT_MAX_BYTES = Number(process.env.ATTACHMENT_MAX_BYTES || 52428800);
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
  const { clientMsgId, conversationId, text, mode, tool, attachments, skillIds } =
    envelope.payload || {};
  if (typeof text !== "string" || !text.trim()) {
    await ack(ctx, envelope.id, "rejected", "text_required");
    return;
  }

  let conversation;
  try {
    conversation = await chatModel.ensureConversation(ctx.userId, conversationId, text);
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

  const userMessageId = uuid();
  try {
    await chatModel.addMessage({
      id: userMessageId,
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
  await attachmentModel.linkMany(ctx.userId, attachments, userMessageId);
  await incrementModeUsage(ctx.userId, skillIds);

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

async function handleConversationOpen(ctx, envelope) {
  const conversationId = envelope.payload?.conversationId;
  if (typeof conversationId !== "string" || !conversationId) {
    await ack(ctx, envelope.id, "rejected", "conversation_required");
    return;
  }
  const conversation = await chatModel.getConversation(ctx.userId, conversationId);
  if (!conversation) {
    await ack(ctx, envelope.id, "rejected", "not_found");
    return;
  }
  const messages = await chatModel.listMessages(conversationId, ctx.userId);
  await ack(ctx, envelope.id, "accepted");
  await sendFrame(ctx, "conversation.transcript", {
    requestId: envelope.payload?.requestId,
    conversationId,
    title: conversation.title,
    messages,
  });
}

async function handleConversationHistory(ctx, envelope) {
  const conversationId = envelope.payload?.conversationId;
  if (typeof conversationId !== "string" || !conversationId) {
    await ack(ctx, envelope.id, "rejected", "conversation_required");
    return;
  }
  const conversation = await chatModel.getConversation(ctx.userId, conversationId);
  if (!conversation) {
    await ack(ctx, envelope.id, "rejected", "not_found");
    return;
  }
  const messages = await chatModel.listMessages(conversationId, ctx.userId);
  await ack(ctx, envelope.id, "accepted");
  await sendFrame(ctx, "conversation.history", {
    requestId: envelope.payload?.requestId,
    conversationId,
    title: conversation.title,
    messages,
  });
}

async function handleConversationList(ctx, envelope) {
  const conversations = await chatModel.listConversations(ctx.userId);
  await ack(ctx, envelope.id, "accepted");
  await sendFrame(ctx, "conversation.state", {
    requestId: envelope.payload?.requestId,
    conversations,
  });
}

async function handleConversationDelete(ctx, envelope) {
  const conversationId = envelope.payload?.conversationId;
  if (typeof conversationId !== "string" || !conversationId) {
    await ack(ctx, envelope.id, "rejected", "conversation_required");
    return;
  }
  const conversation = await chatModel.getConversation(ctx.userId, conversationId);
  if (!conversation) {
    await ack(ctx, envelope.id, "rejected", "not_found");
    return;
  }
  if (await taskRunner.hasActiveConversation(ctx.userId, conversationId)) {
    await ack(ctx, envelope.id, "rejected", "busy");
    return;
  }
  const deleted = await chatModel.deleteConversation(ctx.userId, conversationId);
  if (!deleted) {
    await ack(ctx, envelope.id, "rejected", "not_found");
    return;
  }
  await ack(ctx, envelope.id, "accepted");
  await broadcastToUser(ctx.userId, "conversation.deleted", { conversationId });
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
  const { clientMsgId, text, mode, tool, conversationId, title, attachments, skillIds } =
    envelope.payload || {};
  if (typeof text !== "string" || !text.trim()) {
    await ack(ctx, envelope.id, "rejected", "text_required");
    return;
  }

  let conversation;
  try {
    conversation = await chatModel.ensureConversation(ctx.userId, conversationId, text);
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

  const userMessageId = uuid();
  try {
    await chatModel.addMessage({
      id: userMessageId,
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
  await attachmentModel.linkMany(ctx.userId, attachments, userMessageId);
  await incrementModeUsage(ctx.userId, skillIds);

  const { task } = await taskRunner.startTask({
    userId: ctx.userId,
    tenantId: ctx.tenantId,
    conversationId: conversation.id,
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

async function handleRoutineUpsert(ctx, envelope) {
  const { routineId, name, intervalMs, prompt, paused } = envelope.payload || {};
  if (typeof name !== "string" || !name.trim() || name.length > 255) {
    await ack(ctx, envelope.id, "rejected", "invalid_name");
    return;
  }
  const interval = Number(intervalMs);
  if (!Number.isFinite(interval) || interval < 1000) {
    await ack(ctx, envelope.id, "rejected", "invalid_interval");
    return;
  }
  if (typeof prompt !== "string" || !prompt.trim()) {
    await ack(ctx, envelope.id, "rejected", "prompt_required");
    return;
  }
  if (paused !== undefined && typeof paused !== "boolean") {
    await ack(ctx, envelope.id, "rejected", "invalid_paused");
    return;
  }
  if (routineId !== undefined && routineId !== null && typeof routineId !== "string") {
    await ack(ctx, envelope.id, "rejected", "invalid_routine_id");
    return;
  }

  if (routineId) {
    const updated = await routineModel.updateRoutine(ctx.userId, routineId, {
      name: name.trim(),
      intervalMs: Math.floor(interval),
      prompt,
      paused,
    });
    if (!updated) {
      await ack(ctx, envelope.id, "rejected", "not_found");
      return;
    }
    await ack(ctx, envelope.id, "accepted");
  } else {
    await routineModel.createRoutine({
      id: uuid(),
      userId: ctx.userId,
      name: name.trim(),
      intervalMs: Math.floor(interval),
      prompt,
      paused: Boolean(paused),
      nextRunAt: Date.now() + Math.floor(interval),
    });
    await ack(ctx, envelope.id, "accepted");
  }
  await routineScheduler.broadcastRoutineState(ctx.userId);
}

async function handleRoutineDelete(ctx, envelope) {
  const routineId = envelope.payload?.routineId;
  if (typeof routineId !== "string" || !routineId) {
    await ack(ctx, envelope.id, "rejected", "routine_required");
    return;
  }
  const deleted = await routineModel.deleteRoutine(ctx.userId, routineId);
  if (!deleted) {
    await ack(ctx, envelope.id, "rejected", "not_found");
    return;
  }
  await ack(ctx, envelope.id, "accepted");
  await routineScheduler.broadcastRoutineState(ctx.userId);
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

function toEpochMs(value) {
  if (!value) return Date.now();
  if (value instanceof Date) return value.getTime();
  const numeric = Number(value);
  if (Number.isFinite(numeric)) return numeric;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Date.now();
}

async function shapeGroup(group) {
  const members = await groupModel.listMembers(group.id);
  return {
    groupId: group.id,
    name: group.name,
    hostUserId: group.host_user_id || null,
    createdAt: toEpochMs(group.created_at),
    members: members.map((m) => m.user_id),
    admins: members
      .filter((m) => m.role === "admin" || m.role === "host")
      .map((m) => m.user_id),
  };
}

async function broadcastGroupList(tenantId, groupId, extraUserIds = []) {
  const members = await groupModel.listMembers(groupId);
  const ids = new Set(members.map((m) => m.user_id));
  for (const id of extraUserIds) ids.add(id);
  for (const memberId of ids) {
    const groups = await groupModel.listForUser(tenantId, memberId);
    const shaped = await Promise.all(groups.map(shapeGroup));
    await broadcastToUser(memberId, "group.list", { groups: shaped });
  }
}

async function broadcastGroupEvent(group, type, payload) {
  const members = await groupModel.listMembers(group.id);
  for (const member of members) {
    await broadcastToUser(member.user_id, type, payload);
  }
}

async function handleGroupSync(ctx, envelope) {
  const groups = await groupModel.listForUser(ctx.tenantId, ctx.userId);
  const shaped = await Promise.all(groups.map(shapeGroup));
  await ack(ctx, envelope.id, "accepted");
  await sendFrame(ctx, "group.list", {
    requestId: envelope.payload?.requestId,
    groups: shaped,
  });
}

async function handleGroupOpen(ctx, envelope) {
  const { groupId, requestId } = envelope.payload || {};
  if (typeof groupId !== "string" || !groupId) {
    await ack(ctx, envelope.id, "rejected", "group_required");
    return;
  }
  const group = await groupModel.get(ctx.tenantId, groupId);
  if (!group) {
    await ack(ctx, envelope.id, "rejected", "not_found");
    return;
  }
  const member = await groupModel.getMember(groupId, ctx.userId);
  if (!member) {
    await ack(ctx, envelope.id, "rejected", "not_a_member");
    return;
  }
  const rows = await groupModel.listMessages(groupId);
  const attachments = await groupModel.listAttachmentsForGroup(groupId);
  const byMessage = new Map();
  for (const file of attachments) {
    if (!byMessage.has(file.message_id)) byMessage.set(file.message_id, []);
    byMessage.get(file.message_id).push({
      id: file.id,
      name: file.name,
      mime: file.mime || null,
      size: Number(file.size || 0),
    });
  }
  const messages = rows.map((row) => ({
    id: row.id,
    role: row.role,
    text: row.text,
    senderId: row.sender_id || null,
    senderName: row.sender_name || null,
    ts: toEpochMs(row.created_at),
    attachments: byMessage.get(row.id) || [],
  }));
  await ack(ctx, envelope.id, "accepted");
  await sendFrame(ctx, "group.transcript", { groupId, requestId, messages });
}

async function handleGroupCreate(ctx, envelope) {
  const payload = envelope.payload || {};
  const name = typeof payload.name === "string" ? payload.name.trim() : "";
  if (!name || name.length > 255) {
    await ack(ctx, envelope.id, "rejected", "invalid_name");
    return;
  }
  let groupId = payload.groupId;
  if (groupId !== undefined) {
    if (typeof groupId !== "string" || !groupId || groupId.length > 36) {
      await ack(ctx, envelope.id, "rejected", "invalid_group_id");
      return;
    }
  } else {
    groupId = uuid();
  }
  const existing = await groupModel.get(ctx.tenantId, groupId);
  if (existing) {
    await ack(ctx, envelope.id, "duplicate");
    return;
  }
  await groupModel.create({
    id: groupId,
    tenantId: ctx.tenantId,
    name,
    hostUserId: ctx.userId,
    memberPolicy: "invite",
  });
  await audit({
    tenantId: ctx.tenantId,
    actorId: ctx.userId,
    action: "group.create",
    target: groupId,
    meta: { name },
  });
  await ack(ctx, envelope.id, "accepted");
  await broadcastGroupList(ctx.tenantId, groupId, [ctx.userId]);
}

async function handleGroupAddMember(ctx, envelope) {
  const { groupId, email } = envelope.payload || {};
  if (typeof groupId !== "string" || !groupId) {
    await ack(ctx, envelope.id, "rejected", "group_required");
    return;
  }
  const group = await groupModel.get(ctx.tenantId, groupId);
  if (!group) {
    await ack(ctx, envelope.id, "rejected", "not_found");
    return;
  }
  const caller = await groupModel.getMember(groupId, ctx.userId);
  if (!caller || (caller.role !== "host" && caller.role !== "admin")) {
    await ack(ctx, envelope.id, "rejected", "admins_only");
    return;
  }
  if (typeof email !== "string" || !email.trim()) {
    await ack(ctx, envelope.id, "rejected", "invalid_email");
    return;
  }
  const target = await userModel.findByEmail(ctx.tenantId, email.trim().toLowerCase());
  if (!target || target.status !== "active") {
    await ack(ctx, envelope.id, "rejected", "unknown_user");
    return;
  }
  const existing = await groupModel.getMember(groupId, target.id);
  if (existing) {
    await ack(ctx, envelope.id, "rejected", "already_member");
    return;
  }
  await groupModel.addMember(groupId, target.id, "member");
  await audit({
    tenantId: ctx.tenantId,
    actorId: ctx.userId,
    action: "group.add_member",
    target: groupId,
    meta: { userId: target.id },
  });
  await ack(ctx, envelope.id, "accepted");
  await broadcastGroupList(ctx.tenantId, groupId, [target.id]);
}

async function handleGroupRemoveMember(ctx, envelope) {
  const { groupId, userId } = envelope.payload || {};
  if (typeof groupId !== "string" || !groupId) {
    await ack(ctx, envelope.id, "rejected", "group_required");
    return;
  }
  if (typeof userId !== "string" || !userId) {
    await ack(ctx, envelope.id, "rejected", "user_required");
    return;
  }
  const group = await groupModel.get(ctx.tenantId, groupId);
  if (!group) {
    await ack(ctx, envelope.id, "rejected", "not_found");
    return;
  }
  const caller = await groupModel.getMember(groupId, ctx.userId);
  if (!caller || (caller.role !== "host" && caller.role !== "admin")) {
    await ack(ctx, envelope.id, "rejected", "admins_only");
    return;
  }
  const target = await groupModel.getMember(groupId, userId);
  if (!target) {
    await ack(ctx, envelope.id, "rejected", "not_a_member");
    return;
  }
  if (userId === group.host_user_id) {
    await ack(ctx, envelope.id, "rejected", "host_cannot_be_removed");
    return;
  }
  if (caller.role === "admin" && target.role === "admin") {
    await ack(ctx, envelope.id, "rejected", "admins_only");
    return;
  }
  await groupModel.removeMember(groupId, userId);
  await audit({
    tenantId: ctx.tenantId,
    actorId: ctx.userId,
    action: "group.remove_member",
    target: groupId,
    meta: { userId },
  });
  await ack(ctx, envelope.id, "accepted");
  await broadcastGroupList(ctx.tenantId, groupId, [userId]);
}

async function handleGroupSetAdmin(ctx, envelope) {
  const { groupId, userId, admin } = envelope.payload || {};
  if (typeof groupId !== "string" || !groupId) {
    await ack(ctx, envelope.id, "rejected", "group_required");
    return;
  }
  if (typeof userId !== "string" || !userId) {
    await ack(ctx, envelope.id, "rejected", "user_required");
    return;
  }
  if (typeof admin !== "boolean") {
    await ack(ctx, envelope.id, "rejected", "invalid_admin");
    return;
  }
  const group = await groupModel.get(ctx.tenantId, groupId);
  if (!group) {
    await ack(ctx, envelope.id, "rejected", "not_found");
    return;
  }
  const caller = await groupModel.getMember(groupId, ctx.userId);
  if (!caller || (caller.role !== "host" && caller.role !== "admin")) {
    await ack(ctx, envelope.id, "rejected", "admins_only");
    return;
  }
  if (userId === group.host_user_id) {
    await ack(ctx, envelope.id, "rejected", "host_is_admin");
    return;
  }
  const target = await groupModel.getMember(groupId, userId);
  if (!target) {
    await ack(ctx, envelope.id, "rejected", "not_a_member");
    return;
  }
  const desired = admin ? "admin" : "member";
  if (target.role === desired) {
    await ack(ctx, envelope.id, "rejected", "unchanged");
    return;
  }
  await groupModel.setRole(groupId, userId, desired);
  await audit({
    tenantId: ctx.tenantId,
    actorId: ctx.userId,
    action: "group.set_admin",
    target: groupId,
    meta: { userId, admin },
  });
  await ack(ctx, envelope.id, "accepted");
  await broadcastGroupList(ctx.tenantId, groupId);
}

async function runGroupChat(ctx, group, messageId, text) {
  const controller = new AbortController();
  ctx.streams.set(messageId, controller);
  let full = "";
  try {
    for await (const part of streamChatParts({
      message: text,
      signal: controller.signal,
      think: OLLAMA_THINK,
    })) {
      if (part.type === "thinking") continue;
      full += part.text;
      await broadcastGroupEvent(group, "group.message.delta", {
        groupId: group.id,
        messageId,
        text: part.text,
      });
    }
    await groupModel.updateMessageText(messageId, full);
    await broadcastGroupEvent(group, "group.message.done", {
      groupId: group.id,
      messageId,
      text: full,
    });
  } catch (err) {
    await groupModel.updateMessageText(messageId, full);
    if (err.name === "AbortError") {
      await broadcastGroupEvent(group, "group.message.done", {
        groupId: group.id,
        messageId,
        text: full,
      });
    } else {
      console.error("group chat stream failed", err.message);
      await broadcastGroupEvent(group, "error", {
        code: "ai_failed",
        message: "AI service failed",
        retryable: true,
      });
      await broadcastGroupEvent(group, "group.message.done", {
        groupId: group.id,
        messageId,
        text: full,
      });
    }
  } finally {
    ctx.streams.delete(messageId);
  }
}

async function incrementModeUsage(userId, skillIds) {
  if (!Array.isArray(skillIds)) return;
  for (const skillId of skillIds.slice(0, 12)) {
    if (typeof skillId !== "string" || !skillId || skillId.length > 64) continue;
    await usageModel.increment(userId, `mode:${skillId}`, 1);
  }
}

async function handleGroupMessage(ctx, envelope) {
  const { groupId, clientMsgId, text, skillIds, attachments } = envelope.payload || {};
  if (typeof groupId !== "string" || !groupId) {
    await ack(ctx, envelope.id, "rejected", "group_required");
    return;
  }
  if (typeof text !== "string" || !text.trim()) {
    await ack(ctx, envelope.id, "rejected", "text_required");
    return;
  }
  const group = await groupModel.get(ctx.tenantId, groupId);
  if (!group) {
    await ack(ctx, envelope.id, "rejected", "not_found");
    return;
  }
  const member = await groupModel.getMember(groupId, ctx.userId);
  if (!member) {
    await ack(ctx, envelope.id, "rejected", "not_a_member");
    return;
  }
  if (clientMsgId) {
    const existing = await groupModel.findMessageByClientId(groupId, clientMsgId);
    if (existing) {
      await ack(ctx, envelope.id, "duplicate");
      return;
    }
  }

  const msgId = uuid();
  try {
    await groupModel.appendMessage({
      id: msgId,
      groupId,
      senderId: ctx.userId,
      role: "user",
      text,
      clientMsgId,
    });
  } catch (err) {
    if (err.code === "ER_DUP_ENTRY") {
      await ack(ctx, envelope.id, "duplicate");
      return;
    }
    throw err;
  }
  await attachmentModel.linkMany(ctx.userId, attachments, msgId);
  await incrementModeUsage(ctx.userId, skillIds);
  await ack(ctx, envelope.id, "accepted");

  const ts = Date.now();
  await broadcastGroupEvent(group, "group.turn", {
    groupId,
    message: {
      id: msgId,
      role: "user",
      text,
      senderId: ctx.userId,
      senderName: ctx.email || null,
      ts,
      attachments: Array.isArray(attachments) ? attachments : [],
    },
  });

  const assistantId = uuid();
  await groupModel.appendMessage({
    id: assistantId,
    groupId,
    senderId: null,
    role: "assistant",
    text: "",
  });
  runGroupChat(ctx, group, assistantId, text).catch((err) =>
    console.error("group chat failed", err.message)
  );
}

async function groupRoutinePayload(groupId) {
  const routines = await routineModel.listGroupRoutines(groupId);
  return {
    groupId,
    routines: routines.map((r) => ({
      id: r.id,
      name: r.name,
      intervalMs: Number(r.interval_ms),
      prompt: r.prompt,
      nextRunAt: Number(r.next_run_at),
      paused: Boolean(r.paused),
    })),
    missed: [],
  };
}

async function broadcastGroupRoutineState(group) {
  const payload = await groupRoutinePayload(group.id);
  const members = await groupModel.listMembers(group.id);
  for (const member of members) {
    await broadcastToUser(member.user_id, "group.routine.state", payload);
  }
}

async function requireGroupAdmin(ctx, envelope) {
  const groupId = envelope.payload?.groupId;
  if (typeof groupId !== "string" || !groupId) {
    await ack(ctx, envelope.id, "rejected", "group_required");
    return null;
  }
  const group = await groupModel.get(ctx.tenantId, groupId);
  if (!group) {
    await ack(ctx, envelope.id, "rejected", "not_found");
    return null;
  }
  const member = await groupModel.getMember(groupId, ctx.userId);
  if (!member) {
    await ack(ctx, envelope.id, "rejected", "not_a_member");
    return null;
  }
  if (member.role !== "host" && member.role !== "admin") {
    await ack(ctx, envelope.id, "rejected", "admins_only");
    return null;
  }
  return group;
}

async function handleGroupRoutineList(ctx, envelope) {
  const groupId = envelope.payload?.groupId;
  if (typeof groupId !== "string" || !groupId) {
    await ack(ctx, envelope.id, "rejected", "group_required");
    return;
  }
  const group = await groupModel.get(ctx.tenantId, groupId);
  if (!group) {
    await ack(ctx, envelope.id, "rejected", "not_found");
    return;
  }
  const member = await groupModel.getMember(groupId, ctx.userId);
  if (!member) {
    await ack(ctx, envelope.id, "rejected", "not_a_member");
    return;
  }
  const payload = await groupRoutinePayload(groupId);
  await ack(ctx, envelope.id, "accepted");
  await sendFrame(ctx, "group.routine.state", {
    ...payload,
    requestId: envelope.payload?.requestId,
  });
}

async function handleGroupRoutineUpsert(ctx, envelope) {
  const group = await requireGroupAdmin(ctx, envelope);
  if (!group) return;
  const { routineId, name, intervalMs, prompt } = envelope.payload || {};
  if (typeof name !== "string" || !name.trim() || name.length > 255) {
    await ack(ctx, envelope.id, "rejected", "invalid_name");
    return;
  }
  const interval = Number(intervalMs);
  if (!Number.isFinite(interval) || interval < 1000) {
    await ack(ctx, envelope.id, "rejected", "invalid_interval");
    return;
  }
  if (typeof prompt !== "string" || !prompt.trim()) {
    await ack(ctx, envelope.id, "rejected", "prompt_required");
    return;
  }
  if (routineId) {
    const updated = await routineModel.updateGroupRoutine(group.id, routineId, {
      name: name.trim(),
      intervalMs: Math.floor(interval),
      prompt,
    });
    if (!updated) {
      await ack(ctx, envelope.id, "rejected", "not_found");
      return;
    }
  } else {
    await routineModel.createGroupRoutine({
      id: uuid(),
      groupId: group.id,
      userId: ctx.userId,
      name: name.trim(),
      intervalMs: Math.floor(interval),
      prompt,
    });
  }
  await ack(ctx, envelope.id, "accepted");
  await broadcastGroupRoutineState(group);
}

async function handleGroupRoutineDelete(ctx, envelope) {
  const group = await requireGroupAdmin(ctx, envelope);
  if (!group) return;
  const routineId = envelope.payload?.routineId;
  if (typeof routineId !== "string" || !routineId) {
    await ack(ctx, envelope.id, "rejected", "routine_required");
    return;
  }
  const deleted = await routineModel.deleteGroupRoutine(group.id, routineId);
  if (!deleted) {
    await ack(ctx, envelope.id, "rejected", "not_found");
    return;
  }
  await ack(ctx, envelope.id, "accepted");
  await broadcastGroupRoutineState(group);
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

async function handleAttachmentUpload(ctx, envelope) {
  const { ref, name, mime, size, data } = envelope.payload || {};
  if (typeof ref !== "string" || !ref || ref.length > 128) {
    await ack(ctx, envelope.id, "rejected", "invalid_ref");
    return;
  }
  if (typeof name !== "string" || !name.trim() || name.length > 255) {
    await ack(ctx, envelope.id, "rejected", "invalid_name");
    return;
  }
  if (typeof data !== "string" || !data) {
    await ack(ctx, envelope.id, "rejected", "data_required");
    return;
  }
  const existing = await attachmentModel.findByRef(ctx.userId, ref);
  if (existing) {
    await ack(ctx, envelope.id, "duplicate");
    return;
  }
  const bytes = Buffer.from(data, "base64");
  if (!bytes.length) {
    await ack(ctx, envelope.id, "rejected", "invalid_data");
    return;
  }
  if (bytes.length > ATTACHMENT_MAX_BYTES) {
    await ack(ctx, envelope.id, "rejected", "file_too_large");
    return;
  }
  if (size !== undefined && size !== null && Number(size) !== bytes.length) {
    await ack(ctx, envelope.id, "rejected", "size_mismatch");
    return;
  }
  const mimeValue =
    typeof mime === "string" && mime.trim() && mime.length <= 128
      ? mime.trim()
      : "application/octet-stream";
  try {
    await attachmentModel.stage({
      id: uuid(),
      userId: ctx.userId,
      ref,
      name: name.trim(),
      mime: mimeValue,
      size: bytes.length,
      data: bytes,
    });
  } catch (err) {
    if (err.code === "ER_DUP_ENTRY") {
      await ack(ctx, envelope.id, "duplicate");
      return;
    }
    throw err;
  }
  await ack(ctx, envelope.id, "accepted");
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
    case "conversation.open":
      return handleConversationOpen(ctx, envelope);
    case "conversation.list":
      return handleConversationList(ctx, envelope);
    case "conversation.delete":
      return handleConversationDelete(ctx, envelope);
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
    case "group.sync":
      return handleGroupSync(ctx, envelope);
    case "group.open":
      return handleGroupOpen(ctx, envelope);
    case "group.create":
      return handleGroupCreate(ctx, envelope);
    case "group.add_member":
      return handleGroupAddMember(ctx, envelope);
    case "group.remove_member":
      return handleGroupRemoveMember(ctx, envelope);
    case "group.set_admin":
      return handleGroupSetAdmin(ctx, envelope);
    case "group.message":
      return handleGroupMessage(ctx, envelope);
    case "group.routine.list":
      return handleGroupRoutineList(ctx, envelope);
    case "group.routine.upsert":
      return handleGroupRoutineUpsert(ctx, envelope);
    case "group.routine.delete":
      return handleGroupRoutineDelete(ctx, envelope);
    case "routine.list":
      return handleRoutineList(ctx, envelope);
    case "routine.upsert":
      return handleRoutineUpsert(ctx, envelope);
    case "routine.delete":
      return handleRoutineDelete(ctx, envelope);
    case "routine.run_now":
      return handleRoutineRunNow(ctx, envelope);
    case "mode.list":
      return handleModeList(ctx, envelope);
    case "users.list":
      return handleUsersList(ctx, envelope);
    case "attachment.upload":
      return handleAttachmentUpload(ctx, envelope);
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
