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
const policyModel = require("../models/policyModel");
const { audit } = require("../utils/audit");
const { broadcastToUser } = require("./broadcast");
const routineRunner = require("../services/routineRunner");
const routineScheduler = require("../services/routineScheduler");
const taskRunner = require("../services/taskRunner");
const analyserRunner = require("../services/analyserRunner");
const policyEngine = require("../services/policyEngine");
const attachmentText = require("../services/attachmentText");
const dshEngine = require("../services/dshEngine");
const { recordUsagePart } = require("../services/usageTracker");
const { streamChatParts, completeChat } = require("./ollama");
const { MAX_ATTACHMENT_BYTES } = require("../utils/limits");

const EMPTY_SHA256 = crypto.createHash("sha256").update("").digest("hex");
const OLLAMA_THINK = process.env.OLLAMA_THINK === "true";

const DOCUMENT_PATH_RE = /^documents\/[A-Za-z0-9_-]{1,64}\.(md|csv|ppt|pdf)$/;
const MEMORY_MAX_FILE_BYTES = Number(process.env.MEMORY_MAX_FILE_BYTES || 5242880);
const MEMORY_MAX_TOTAL_BYTES = Number(process.env.MEMORY_MAX_TOTAL_BYTES || 52428800);
const MEMORY_MAX_FILE_CHARS = Number(process.env.MEMORY_MAX_FILE_CHARS || 5000000);
const MEMORY_MAX_TOTAL_CHARS = Number(process.env.MEMORY_MAX_TOTAL_CHARS || 50000000);
const DOCUMENT_MAX_COUNT = Number(process.env.DOCUMENT_MAX_COUNT || 100);
const MANIFEST_MAX_BYTES = Number(process.env.MANIFEST_MAX_BYTES || 262144);
const SETTINGS_PHOTO_MAX_CHARS = Number(process.env.SETTINGS_PHOTO_MAX_CHARS || 2000000);
const SETTINGS_PHOTO_MAX_BYTES = Number(
  process.env.SETTINGS_PHOTO_MAX_BYTES || Math.floor((SETTINGS_PHOTO_MAX_CHARS * 3) / 4)
);
const GROUP_MAX_MEMBERS = Number(process.env.GROUP_MAX_MEMBERS || 100);
const ATTACHMENT_STAGE_TTL_MS = Number(process.env.ATTACHMENT_STAGE_TTL_MS || 3600000);
const MANIFEST_KINDS = new Set(["word", "excel", "powerpoint", "pdf"]);
const UPLOAD_MIME_EXTENSIONS = new Map([
  ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", new Set(["docx"])],
  ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", new Set(["xlsx"])],
  ["application/vnd.openxmlformats-officedocument.presentationml.presentation", new Set(["pptx"])],
  ["application/pdf", new Set(["pdf"])],
  ["text/plain", new Set(["txt", "text", "log"])],
  ["text/markdown", new Set(["md", "markdown"])],
  ["text/csv", new Set(["csv"])],
  ["application/json", new Set(["json"])],
  ["image/png", new Set(["png"])],
  ["image/jpeg", new Set(["jpg", "jpeg"])],
  ["audio/webm", new Set(["webm"])],
  ["audio/ogg", new Set(["ogg"])],
  ["audio/mp4", new Set(["m4a", "mp4"])],
]);
const UPLOAD_EXTENSION_MIMES = new Map();
for (const [mime, exts] of UPLOAD_MIME_EXTENSIONS) {
  for (const ext of exts) UPLOAD_EXTENSION_MIMES.set(ext, mime);
}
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
const SETTINGS_TONES = new Set([
  "warm",
  "balanced",
  "neutral",
  "professional",
  "friendly",
  "formal",
  "casual",
  "concise",
  "direct",
  "playful",
  "precise",
  "supportive",
  "inspiring",
]);
const SETTINGS_THEMES = new Set(["system", "light", "dark", "auto"]);
const LANGUAGE_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;

function isValidMemoryPath(file) {
  if (typeof file !== "string") return false;
  if (file === "memory.md" || file === "agent.md" || file === memoryModel.MANIFEST_FILE) {
    return true;
  }
  return DOCUMENT_PATH_RE.test(file);
}

function isValidManifest(content) {
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  if (typeof parsed.version !== "number" || !Number.isFinite(parsed.version)) return false;
  if (!Array.isArray(parsed.documents)) return false;
  if (parsed.collections !== undefined && !Array.isArray(parsed.collections)) return false;
  for (const doc of parsed.documents) {
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) return false;
    if (typeof doc.id !== "string" || !doc.id || doc.id.length > 255) return false;
    if (!MANIFEST_KINDS.has(doc.kind)) return false;
    if (typeof doc.name !== "string") return false;
    const updatedAtValid =
      (typeof doc.updatedAt === "number" && Number.isFinite(doc.updatedAt)) ||
      (typeof doc.updatedAt === "string" && doc.updatedAt.length > 0);
    if (!updatedAtValid) return false;
  }
  return true;
}

function sanitizeAttachmentName(name) {
  if (typeof name !== "string") return null;
  const cleaned = name
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[\\/]/g, "_")
    .trim();
  if (!cleaned || cleaned.length > 255 || cleaned === "." || cleaned === "..") return null;
  return cleaned;
}

function attachmentExtension(name) {
  const idx = name.lastIndexOf(".");
  if (idx <= 0 || idx === name.length - 1) return "";
  return name.slice(idx + 1).toLowerCase();
}

function normalizeUploadMime(mime, name) {
  let raw = typeof mime === "string" ? mime.trim().toLowerCase().split(";")[0].trim() : "";
  if (raw === "text/x-markdown") raw = "text/markdown";
  if (raw === "audio/m4a") raw = "audio/mp4";
  if (!raw || raw === "application/octet-stream") {
    raw = UPLOAD_EXTENSION_MIMES.get(attachmentExtension(name)) || raw;
  }
  return raw;
}

function isValidUploadType(mime, name) {
  const allowedExts = UPLOAD_MIME_EXTENSIONS.get(mime);
  if (!allowedExts) return false;
  return allowedExts.has(attachmentExtension(name));
}

function attachmentUrl(ref) {
  const base = String(process.env.PUBLIC_BASE_URL || "").replace(/\/+$/, "");
  return `${base}/v1/attachments/${encodeURIComponent(ref)}`;
}

function attachmentKind(row) {
  return attachmentText.classify(row.name, row.mime).kind;
}

function shapeGroupAttachment(row) {
  return {
    ref: row.ref,
    kind: attachmentKind(row),
    name: row.name,
    url: attachmentUrl(row.ref),
  };
}

function collectAttachmentRefs(attachments) {
  if (attachments === undefined || attachments === null) return { refs: [] };
  if (!Array.isArray(attachments)) return { error: "invalid_attachments" };
  const refs = [];
  const seen = new Set();
  for (const item of attachments) {
    const ref = typeof item === "string" ? item : item?.ref;
    if (typeof ref !== "string" || !ref || ref.length > 128 || seen.has(ref)) {
      return { error: "invalid_attachment" };
    }
    seen.add(ref);
    refs.push(ref);
  }
  return { refs };
}

async function attachmentContextForGroupMessage(groupMessageId, tenantId) {
  const rows = await attachmentModel.listByGroupMessageIds([groupMessageId], tenantId);
  return attachmentText.buildAttachmentPrompt(rows);
}

const NON_PERSISTENT_FRAME_TYPES = new Set(["agent.thinking.delta"]);

async function sendFrame(ctx, type, payload) {
  if (!ctx.ws || ctx.ws.readyState !== 1) return null;
  const envelope = build(type, payload);
  if (NON_PERSISTENT_FRAME_TYPES.has(type)) {
    envelope.seq = Number(ctx.connSeq) || 0;
  } else {
    const seq = await chatModel.appendEvent({
      userId: ctx.userId,
      envelopeId: envelope.id,
      type,
      payload: envelope.payload,
      ts: envelope.ts,
    });
    envelope.seq = seq;
    ctx.connSeq = seq;
  }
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

function buildModeSystemPrompt(modes) {
  const active = (modes || []).filter(
    (mode) => mode && typeof mode.instructions === "string" && mode.instructions.trim()
  );
  if (!active.length) return "";
  return [
    "Follow the selected mode instructions for this reply:",
    ...active.map((mode) => `## ${mode.name}\n${mode.instructions.trim()}`),
  ].join("\n\n");
}

async function resolveSelectedModes(tenantId, skillIds) {
  if (!Array.isArray(skillIds)) return [];
  const ids = [];
  const seen = new Set();
  for (const skillId of skillIds.slice(0, 12)) {
    if (typeof skillId !== "string" || !skillId || skillId.length > 64 || seen.has(skillId)) {
      continue;
    }
    seen.add(skillId);
    ids.push(skillId);
  }
  const modes = [];
  for (const id of ids) {
    const mode = await modeModel.get(tenantId, id);
    if (mode && mode.enabled !== false) modes.push(mode);
  }
  return modes;
}

async function attachmentContextForMessage(messageId, userId, tenantId) {
  const rows = await attachmentModel.listByMessageIds([messageId], userId, tenantId);
  return attachmentText.buildAttachmentPrompt(rows);
}

function dshHistoryFromRows(rows, excludedIds) {
  const history = [];
  for (const row of rows || []) {
    if (!row || excludedIds.has(row.id)) continue;
    if (row.role !== "user" && row.role !== "assistant") continue;
    if (typeof row.text !== "string" || !row.text.trim()) continue;
    history.push({ role: row.role, text: row.text });
  }
  return history;
}

async function resolveDshThinking(tenantId, userId) {
  try {
    const policy = await policyModel.effective(tenantId, userId);
    return policy?.document?.thinking === true;
  } catch (err) {
    console.error("dsh thinking policy lookup failed", err.message);
    return false;
  }
}

async function loadDshHistory(label, loader) {
  try {
    return await loader();
  } catch (err) {
    console.error(`dsh ${label} history load failed`, err.message);
    return [];
  }
}

function publicStreamError(err) {
  if (dshEngine.isDshError(err)) {
    return {
      code: typeof err.code === "string" && err.code.startsWith("dsh_") ? err.code : "dsh_runtime_failed",
      message:
        err.name === "DshError" && typeof err.message === "string" && err.message
          ? err.message
          : "DeepSeek Harness runtime failed",
      retryable: Boolean(err.retryable),
    };
  }
  return { code: "ai_failed", message: "AI service failed", retryable: true };
}

async function runChat(ctx, { conversationId, messageId, userMessageId, text, ts, system, attachmentContext }) {
  const controller = new AbortController();
  ctx.streams.set(messageId, controller);
  const messageTs = Number(ts) || Date.now();
  let full = "";
  let answerStarted = false;
  const useDsh = dshEngine.isEnabled();
  const noticePrefix = attachmentContext?.noticePrefix || "";
  const promptText = attachmentContext?.promptSection
    ? `${text}\n\n${attachmentContext.promptSection}`
    : text;

  try {
    let history = [];
    let think = false;
    if (!useDsh && noticePrefix) {
      full += noticePrefix;
      await sendFrame(ctx, "agent.message.delta", {
        conversationId,
        messageId,
        text: noticePrefix,
        ts: messageTs,
      });
    }
    let parts;
    if (useDsh) {
      history = await loadDshHistory("conversation", async () =>
        dshHistoryFromRows(
          await chatModel.listRecentMessages(conversationId, ctx.userId, 500),
          new Set([userMessageId, messageId])
        )
      );
      think = await resolveDshThinking(ctx.tenantId, ctx.userId);
      parts = dshEngine.getDefaultEngine().streamChatParts({
        tenantId: ctx.tenantId,
        userId: ctx.userId,
        message: text,
        system,
        history,
        attachmentContext,
        think,
        signal: controller.signal,
      });
    } else {
      parts = streamChatParts({
        message: promptText,
        system,
        signal: controller.signal,
        think: OLLAMA_THINK,
      });
    }

    for await (const part of parts) {
      if (part.type === "usage") {
        await recordUsagePart(ctx.userId, part);
        continue;
      }
      if (part.type === "tool_call") continue;
      if (part.type === "thinking") {
        if (answerStarted || !part.text) continue;
        await sendFrame(ctx, "agent.thinking.delta", {
          conversationId,
          messageId,
          text: part.text,
          ts: messageTs,
        });
        continue;
      }
      if (part.type === "notice") {
        if (!part.text) continue;
        full += part.text;
        await sendFrame(ctx, "agent.message.delta", {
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
      const failure = publicStreamError(err);
      await sendError(ctx, failure.code, failure.message, failure.retryable);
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
  await attachmentModel.linkMany(ctx.userId, ctx.tenantId, attachments, userMessageId);
  const selectedModes = await resolveSelectedModes(ctx.tenantId, skillIds);
  await incrementModeUsage(ctx.userId, selectedModes);
  const system = buildModeSystemPrompt(selectedModes);

  if (mode === "act") {
    let attachmentContext = null;
    try {
      attachmentContext = await attachmentContextForMessage(userMessageId, ctx.userId, ctx.tenantId);
    } catch (err) {
      console.error("attachment extraction failed", err.message);
    }
    let specs = taskRunner.detectTools(text, tool);
    let explanation = "";
    const hasExplicitTool = Boolean(tool && tool.name);
    const useDsh = !specs.length && !hasExplicitTool && dshEngine.isEnabled();
    if (!specs.length && !useDsh && process.env.ACT_TOOL_CALLING !== "false") {
      const promptText = attachmentContext?.promptSection
        ? `${text}\n\n${attachmentContext.promptSection}`
        : text;
      const suggested = await taskRunner.suggestToolSpecs({
        text: promptText,
        system,
        userId: ctx.userId,
      });
      specs = suggested.specs;
      explanation = suggested.explanation;
    }
    if (!specs.length && !useDsh) {
      explanation =
        (attachmentContext?.noticePrefix || "") +
        (explanation ||
          "I couldn't match that request to an available action. Try naming the action you want, or include the tool name explicitly.");
    }
    await taskRunner.startTask({
      userId: ctx.userId,
      tenantId: ctx.tenantId,
      conversationId: conversation.id,
      text,
      mode: "act",
      tool,
      specs,
      explanation,
      system,
      useDsh,
      attachmentContext,
      userMessageId,
    });
    await ack(ctx, envelope.id, "accepted");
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

  let attachmentContext = null;
  try {
    attachmentContext = await attachmentContextForMessage(userMessageId, ctx.userId, ctx.tenantId);
  } catch (err) {
    console.error("attachment extraction failed", err.message);
  }

  await ack(ctx, envelope.id, "accepted");
  runChat(ctx, {
    conversationId: conversation.id,
    messageId: assistant.id,
    userMessageId,
    text,
    ts: assistant.createdAt,
    system,
    attachmentContext,
  });
}

async function handleResume(ctx, envelope) {
  const PAGE_SIZE = 500;
  let cursor = Number(envelope.payload?.lastSeq) || 0;
  while (true) {
    const rows = await chatModel.eventsAfter(ctx.userId, cursor, PAGE_SIZE);
    if (!rows.length) break;
    for (const row of rows) {
      const seq = Number(row.id);
      if (seq > cursor) cursor = seq;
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
          seq,
          ts: Number(row.ts),
          type: row.type,
          payload,
          signature: "",
        })
      );
    }
    ctx.connSeq = Math.max(Number(ctx.connSeq) || 0, cursor);
    if (rows.length < PAGE_SIZE || ctx.ws.readyState !== 1) break;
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
  const messages = conversation
    ? await chatModel.listMessages(conversationId, ctx.userId)
    : [];
  await ack(ctx, envelope.id, "accepted");
  await sendFrame(ctx, "conversation.transcript", {
    requestId: envelope.payload?.requestId,
    conversationId,
    title: conversation ? conversation.title : "New chat",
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
  const messages = conversation
    ? await chatModel.listMessages(conversationId, ctx.userId)
    : [];
  await ack(ctx, envelope.id, "accepted");
  await sendFrame(ctx, "conversation.history", {
    requestId: envelope.payload?.requestId,
    conversationId,
    title: conversation ? conversation.title : "New chat",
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
  await attachmentModel.linkMany(ctx.userId, ctx.tenantId, attachments, userMessageId);
  const selectedModes = await resolveSelectedModes(ctx.tenantId, skillIds);
  await incrementModeUsage(ctx.userId, selectedModes);
  const system = buildModeSystemPrompt(selectedModes);

  let attachmentContext = null;
  try {
    attachmentContext = await attachmentContextForMessage(userMessageId, ctx.userId, ctx.tenantId);
  } catch (err) {
    console.error("attachment extraction failed", err.message);
  }
  let specs = taskRunner.detectTools(text, tool);
  let explanation = "";
  const taskMode = mode || "act";
  const hasExplicitTool = Boolean(tool && tool.name);
  const useDsh =
    !specs.length && !hasExplicitTool && taskMode !== "ask" && dshEngine.isEnabled();
  if (
    !specs.length &&
    !useDsh &&
    taskMode !== "ask" &&
    process.env.ACT_TOOL_CALLING !== "false"
  ) {
    const promptText = attachmentContext?.promptSection
      ? `${text}\n\n${attachmentContext.promptSection}`
      : text;
    const suggested = await taskRunner.suggestToolSpecs({
      text: promptText,
      system,
      userId: ctx.userId,
    });
    specs = suggested.specs;
    explanation = suggested.explanation;
  }
  if (!specs.length && !useDsh) {
    explanation =
      (attachmentContext?.noticePrefix || "") +
      (explanation ||
        "I couldn't match that request to an available action. Try naming the action you want, or include the tool name explicitly.");
  }

  const { task } = await taskRunner.startTask({
    userId: ctx.userId,
    tenantId: ctx.tenantId,
    conversationId: conversation.id,
    text,
    mode: taskMode,
    title,
    tool,
    specs,
    explanation,
    system,
    useDsh,
    attachmentContext,
    userMessageId,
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
  const members = await groupModel.listMembers(group.tenant_id, group.id);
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
  const members = await groupModel.listMembers(tenantId, groupId);
  const ids = new Set(members.map((m) => m.user_id));
  for (const id of extraUserIds) ids.add(id);
  for (const memberId of ids) {
    const groups = await groupModel.listForUser(tenantId, memberId);
    const shaped = await Promise.all(groups.map(shapeGroup));
    await broadcastToUser(memberId, "group.list", { groups: shaped });
  }
}

async function broadcastGroupEvent(group, type, payload) {
  const members = await groupModel.listMembers(group.tenant_id, group.id);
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
  const member = await groupModel.getMember(groupId, ctx.userId, ctx.tenantId);
  if (!member) {
    await ack(ctx, envelope.id, "rejected", "not_a_member");
    return;
  }
  const rows = await groupModel.listMessages(ctx.tenantId, groupId);
  const attachments = await groupModel.listAttachmentsForGroup(ctx.tenantId, groupId);
  const byMessage = new Map();
  for (const file of attachments) {
    if (!file.ref) continue;
    if (!byMessage.has(file.message_id)) byMessage.set(file.message_id, []);
    byMessage.get(file.message_id).push(shapeGroupAttachment(file));
  }
  const messages = rows.map((row) => {
    const message = {
      id: row.id,
      role: row.role,
      text: row.text,
      senderId: row.sender_id || null,
      senderName: row.sender_name || null,
      ts: toEpochMs(row.created_at),
      attachments: byMessage.get(row.id) || [],
    };
    if (row.client_msg_id) message.clientMsgId = row.client_msg_id;
    return message;
  });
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
  const caller = await groupModel.getMember(groupId, ctx.userId, ctx.tenantId);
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
  const existing = await groupModel.getMember(groupId, target.id, ctx.tenantId);
  if (existing) {
    await ack(ctx, envelope.id, "rejected", "already_member");
    return;
  }
  if ((await groupModel.countMembers(ctx.tenantId, groupId)) >= GROUP_MAX_MEMBERS) {
    await ack(ctx, envelope.id, "rejected", "group_full");
    return;
  }
  await groupModel.addMember(groupId, ctx.tenantId, target.id, "member");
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
  const caller = await groupModel.getMember(groupId, ctx.userId, ctx.tenantId);
  if (!caller || (caller.role !== "host" && caller.role !== "admin")) {
    await ack(ctx, envelope.id, "rejected", "admins_only");
    return;
  }
  const target = await groupModel.getMember(groupId, userId, ctx.tenantId);
  if (!target) {
    await ack(ctx, envelope.id, "rejected", "not_a_member");
    return;
  }
  if (userId === group.host_user_id) {
    await ack(ctx, envelope.id, "rejected", "host_cannot_be_removed");
    return;
  }
  if (caller.role !== "host" && target.role === "admin") {
    await ack(ctx, envelope.id, "rejected", "member_changes_host_only");
    return;
  }
  await groupModel.removeMember(groupId, ctx.tenantId, userId);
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
  const caller = await groupModel.getMember(groupId, ctx.userId, ctx.tenantId);
  if (!caller || (caller.role !== "host" && caller.role !== "admin")) {
    await ack(ctx, envelope.id, "rejected", "admins_only");
    return;
  }
  if (userId === group.host_user_id) {
    await ack(ctx, envelope.id, "rejected", "host_is_admin");
    return;
  }
  const target = await groupModel.getMember(groupId, userId, ctx.tenantId);
  if (!target) {
    await ack(ctx, envelope.id, "rejected", "not_a_member");
    return;
  }
  const desired = admin ? "admin" : "member";
  if (caller.role !== "host" && (target.role === "admin" || desired === "admin")) {
    await ack(ctx, envelope.id, "rejected", "member_changes_host_only");
    return;
  }
  if (target.role === desired) {
    await ack(ctx, envelope.id, "rejected", "unchanged");
    return;
  }
  await groupModel.setRole(groupId, ctx.tenantId, userId, desired);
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

async function runGroupChat(ctx, group, messageId, text, { system, attachmentContext, userMessageId } = {}) {
  const controller = new AbortController();
  ctx.streams.set(messageId, controller);
  let full = "";
  const useDsh = dshEngine.isEnabled();
  const noticePrefix = attachmentContext?.noticePrefix || "";
  const promptText = attachmentContext?.promptSection
    ? `${text}\n\n${attachmentContext.promptSection}`
    : text;
  try {
    let history = [];
    let think = false;
    if (!useDsh && noticePrefix) {
      full += noticePrefix;
      await broadcastGroupEvent(group, "group.message.delta", {
        groupId: group.id,
        messageId,
        text: noticePrefix,
      });
    }
    let parts;
    if (useDsh) {
      history = await loadDshHistory("group", async () =>
        dshHistoryFromRows(
          await groupModel.listRecentMessages(group.tenant_id, group.id, 500),
          new Set([userMessageId, messageId])
        )
      );
      think = await resolveDshThinking(group.tenant_id, ctx.userId);
      parts = dshEngine.getDefaultEngine().streamChatParts({
        tenantId: group.tenant_id,
        userId: ctx.userId,
        message: text,
        system,
        history,
        attachmentContext,
        think,
        signal: controller.signal,
      });
    } else {
      parts = streamChatParts({
        message: promptText,
        system,
        signal: controller.signal,
        think: OLLAMA_THINK,
      });
    }
    for await (const part of parts) {
      if (part.type === "usage") {
        await recordUsagePart(ctx.userId, part);
        continue;
      }
      if (part.type === "thinking" || part.type === "tool_call") continue;
      if (part.type === "notice") {
        if (!part.text) continue;
        full += part.text;
        await broadcastGroupEvent(group, "group.message.delta", {
          groupId: group.id,
          messageId,
          text: part.text,
        });
        continue;
      }
      full += part.text;
      await broadcastGroupEvent(group, "group.message.delta", {
        groupId: group.id,
        messageId,
        text: part.text,
      });
    }
    await groupModel.updateMessageText(group.tenant_id, messageId, full);
    await broadcastGroupEvent(group, "group.message.done", {
      groupId: group.id,
      messageId,
      text: full,
    });
  } catch (err) {
    await groupModel.updateMessageText(group.tenant_id, messageId, full);
    if (err.name === "AbortError") {
      await broadcastGroupEvent(group, "group.message.done", {
        groupId: group.id,
        messageId,
        text: full,
      });
    } else {
      console.error("group chat stream failed", err.message);
      const failure = publicStreamError(err);
      await broadcastGroupEvent(group, "error", failure);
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

async function incrementModeUsage(userId, modes) {
  if (!Array.isArray(modes)) return;
  const seen = new Set();
  for (const mode of modes.slice(0, 12)) {
    const id = typeof mode === "string" ? mode : mode?.id;
    if (typeof id !== "string" || !id || id.length > 64 || seen.has(id)) continue;
    seen.add(id);
    await usageModel.increment(userId, `mode:${id}`, 1);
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
  const refsResult = collectAttachmentRefs(attachments);
  if (refsResult.error) {
    await ack(ctx, envelope.id, "rejected", refsResult.error);
    return;
  }
  const group = await groupModel.get(ctx.tenantId, groupId);
  if (!group) {
    await ack(ctx, envelope.id, "rejected", "not_found");
    return;
  }
  const member = await groupModel.getMember(groupId, ctx.userId, ctx.tenantId);
  if (!member) {
    await ack(ctx, envelope.id, "rejected", "not_a_member");
    return;
  }
  if (clientMsgId) {
    const existing = await groupModel.findMessageByClientId(ctx.tenantId, groupId, clientMsgId);
    if (existing) {
      await ack(ctx, envelope.id, "duplicate");
      return;
    }
  }

  const msgId = uuid();
  let persisted;
  try {
    persisted = await groupModel.appendUserMessageWithAttachments({
      id: msgId,
      tenantId: ctx.tenantId,
      groupId,
      senderId: ctx.userId,
      text,
      clientMsgId,
      attachmentRefs: refsResult.refs,
    });
  } catch (err) {
    if (err.code === "ER_DUP_ENTRY") {
      await ack(ctx, envelope.id, "duplicate");
      return;
    }
    if (err.code === "ATTACHMENT_CONFLICT") {
      await ack(ctx, envelope.id, "rejected", "attachment_in_use");
      return;
    }
    throw err;
  }
  if (persisted.duplicate) {
    await ack(ctx, envelope.id, "duplicate");
    return;
  }
  if (persisted.error) {
    await ack(ctx, envelope.id, "rejected", persisted.error);
    return;
  }

  const selectedModes = await resolveSelectedModes(ctx.tenantId, skillIds);
  await incrementModeUsage(ctx.userId, selectedModes);
  const system = buildModeSystemPrompt(selectedModes);
  await ack(ctx, envelope.id, "accepted");

  const ts = Date.now();
  const turnMessage = {
    id: msgId,
    role: "user",
    text,
    senderId: ctx.userId,
    senderName: ctx.email || null,
    ts,
    attachments: persisted.attachments.map(shapeGroupAttachment),
  };
  if (clientMsgId) turnMessage.clientMsgId = clientMsgId;
  await broadcastGroupEvent(group, "group.turn", {
    groupId,
    message: turnMessage,
  });

  const assistantId = uuid();
  await groupModel.appendMessage({
    id: assistantId,
    tenantId: ctx.tenantId,
    groupId,
    senderId: null,
    role: "assistant",
    text: "",
  });
  let attachmentContext = null;
  try {
    attachmentContext = await attachmentContextForGroupMessage(msgId, ctx.tenantId);
  } catch (err) {
    console.error("group attachment extraction failed", err.message);
  }
  runGroupChat(ctx, group, assistantId, text, {
    system,
    attachmentContext,
    userMessageId: msgId,
  }).catch((err) => console.error("group chat failed", err.message));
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
  const members = await groupModel.listMembers(group.tenant_id, group.id);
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
  const member = await groupModel.getMember(groupId, ctx.userId, ctx.tenantId);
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
  const member = await groupModel.getMember(groupId, ctx.userId, ctx.tenantId);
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
    await ack(ctx, envelope.id, "rejected", "invalid_path");
    return;
  }

  const row = await memoryModel.get(ctx.userId, ctx.tenantId, file);
  if (!row) {
    await ack(ctx, envelope.id, "rejected", "not_found");
    return;
  }
  await ack(ctx, envelope.id, "accepted");
  await sendFrame(ctx, "memory.state", {
    file: row.file,
    content: row.content,
    sha256: row.sha256,
    version: row.version,
  });
}

async function handleMemorySave(ctx, envelope) {
  const { file, content, baseSha256, requestId } = envelope.payload || {};
  if (!isValidMemoryPath(file)) {
    await ack(ctx, envelope.id, "rejected", "invalid_path");
    return;
  }
  if (typeof content !== "string") {
    await ack(ctx, envelope.id, "rejected", "content_required");
    return;
  }
  if (baseSha256 !== undefined && baseSha256 !== null && typeof baseSha256 !== "string") {
    await ack(ctx, envelope.id, "rejected", "invalid_base_sha");
    return;
  }
  if (requestId !== undefined && requestId !== null) {
    if (typeof requestId !== "string" || requestId.length === 0 || requestId.length > 128) {
      await ack(ctx, envelope.id, "rejected", "invalid_request_id");
      return;
    }
  }
  if (file === memoryModel.MANIFEST_FILE && !isValidManifest(content)) {
    await ack(ctx, envelope.id, "rejected", "invalid:manifest");
    return;
  }

  const sha256 = crypto.createHash("sha256").update(content).digest("hex");
  const result = await memoryModel.saveIfSha({
    userId: ctx.userId,
    tenantId: ctx.tenantId,
    file,
    content,
    baseSha256: typeof baseSha256 === "string" ? baseSha256 : "",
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
  const safeName = sanitizeAttachmentName(name);
  if (!safeName) {
    await ack(ctx, envelope.id, "rejected", "invalid_name");
    return;
  }
  if (typeof data !== "string" || !data) {
    await ack(ctx, envelope.id, "rejected", "data_required");
    return;
  }
  const existing = await attachmentModel.findByRef(ctx.userId, ctx.tenantId, ref);
  if (existing) {
    await ack(ctx, envelope.id, "duplicate");
    return;
  }

  const compact = data.trim();
  if (
    !compact ||
    compact.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)
  ) {
    await ack(ctx, envelope.id, "rejected", "invalid_data");
    return;
  }
  const maxEncodedLength = Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4;
  if (compact.length > maxEncodedLength) {
    await ack(ctx, envelope.id, "rejected", "too_large");
    return;
  }
  const bytes = Buffer.from(compact, "base64");
  if (!bytes.length) {
    await ack(ctx, envelope.id, "rejected", "invalid_data");
    return;
  }
  if (bytes.length > MAX_ATTACHMENT_BYTES) {
    await ack(ctx, envelope.id, "rejected", "too_large");
    return;
  }
  if (size !== undefined && size !== null) {
    const declared = Number(size);
    if (!Number.isFinite(declared) || declared !== bytes.length) {
      await ack(ctx, envelope.id, "rejected", "size_mismatch");
      return;
    }
  }
  const normalizedMime = normalizeUploadMime(mime, safeName);
  if (!isValidUploadType(normalizedMime, safeName)) {
    await ack(ctx, envelope.id, "rejected", "unsupported_type");
    return;
  }
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  try {
    await attachmentModel.stage({
      id: uuid(),
      userId: ctx.userId,
      tenantId: ctx.tenantId,
      ref,
      name: safeName,
      mime: normalizedMime,
      size: bytes.length,
      sha256,
      data: bytes,
    });
  } catch (err) {
    if (err.code === "ER_DUP_ENTRY") {
      await ack(ctx, envelope.id, "duplicate");
      return;
    }
    console.error("attachment upload failed", err.message);
    await ack(ctx, envelope.id, "rejected", "storage_error");
    return;
  }
  await ack(ctx, envelope.id, "accepted");
}

function validateSettingsValue(field, value) {
  if (value === null) return field === "photo" ? "invalid:photo" : null;
  if (typeof value !== "string") return `invalid:${field}`;
  if (field === "agentName") {
    if (!value.trim() || value.length > 255) return "invalid:agentName";
    return null;
  }
  if (field === "tone") {
    if (!SETTINGS_TONES.has(value.trim().toLowerCase())) return "invalid:tone";
    return null;
  }
  if (field === "language") {
    if (!LANGUAGE_RE.test(value.trim()) || value.length > 32) return "invalid:language";
    return null;
  }
  if (field === "theme") {
    if (!SETTINGS_THEMES.has(value.trim().toLowerCase())) return "invalid:theme";
    return null;
  }
  if (field === "photo") {
    if (value === "") return null;
    if (value.length > SETTINGS_PHOTO_MAX_CHARS) return "photo_too_large";
    const match = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
    if (!match) return "invalid:photo";
    const payload = match[2];
    if (!payload || payload.length % 4 !== 0) return "invalid:photo";
    const bytes = Buffer.from(payload, "base64");
    if (!bytes.length || bytes.toString("base64") !== payload) return "invalid:photo";
    if (bytes.length > SETTINGS_PHOTO_MAX_BYTES) return "photo_too_large";
    return null;
  }
  if (field === "voice") {
    if (value.length > 128) return "invalid:voice";
    return null;
  }
  if (field === "avatar") {
    if (value.length > 4096) return "invalid:avatar";
    return null;
  }
  if (field === "username") {
    if (value.length > 255) return "invalid:username";
    return null;
  }
  return null;
}

async function handleSettingsUpdate(ctx, envelope) {
  const payload = envelope.payload || {};
  try {
    const baseVersion = Number(payload.baseVersion);
    if (
      payload.baseVersion === undefined ||
      payload.baseVersion === null ||
      payload.baseVersion === "" ||
      !Number.isInteger(baseVersion) ||
      baseVersion < 0
    ) {
      await ack(ctx, envelope.id, "rejected", "invalid:baseVersion");
      return;
    }

    const patch = {};
    for (const field of SETTINGS_FIELDS) {
      if (!(field in payload)) continue;
      const value = payload[field];
      const error = validateSettingsValue(field, value);
      if (error) {
        await ack(ctx, envelope.id, "rejected", error);
        return;
      }
      if (value === null || (field === "photo" && value === "")) patch[field] = null;
      else if (field === "agentName" || field === "language" || field === "theme" || field === "tone") {
        patch[field] = value.trim();
      } else {
        patch[field] = value;
      }
    }

    const policy = await policyModel.effective(ctx.tenantId, ctx.userId);
    const locked = policyEngine.lockedSettings(policy?.document);
    for (const field of Object.keys(patch)) {
      if (locked.has(field)) {
        await ack(ctx, envelope.id, "rejected", "policy_locked");
        return;
      }
    }

    const result = await settingsModel.updateIfVersion(ctx.userId, ctx.tenantId, baseVersion, patch);
    if (result.conflict) {
      await ack(ctx, envelope.id, "rejected", "version_conflict");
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
  } catch (err) {
    console.error("settings update failed", err.message);
    await ack(ctx, envelope.id, "rejected", "internal_error");
  }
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

  try {
    await dispatchFrame(ctx, envelope);
  } catch (err) {
    console.error("gateway frame failed", err.message);
    try {
      await ack(ctx, envelope.id, "rejected", "internal_error");
    } catch {
      // connection already closed
    }
  }
}

async function dispatchFrame(ctx, envelope) {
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
    case "group.routine.upsert":
    case "group.routine.delete":
      await ack(ctx, envelope.id, "rejected", "not_implemented");
      return;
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
    default: {
      const optionalUnsupported =
        envelope.type.startsWith("voice.") || envelope.type.startsWith("analyser.");
      await ack(
        ctx,
        envelope.id,
        "rejected",
        optionalUnsupported ? "not_implemented" : "unsupported_type"
      );
      if (!optionalUnsupported) {
        await sendError(
          ctx,
          "unsupported_type",
          `Unsupported frame type: ${envelope.type}`
        );
      }
    }
  }
}

module.exports = { handleMessage, sendFrame, sendError };
