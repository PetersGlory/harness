const crypto = require("crypto");
const { build } = require("../utils/envelope");
const { uuid } = require("../utils/security");
const chatModel = require("../models/chatModel");
const { streamChat } = require("./ollama");

const EMPTY_SHA256 = crypto.createHash("sha256").update("").digest("hex");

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

async function runChat(ctx, { conversationId, messageId, text }) {
  const controller = new AbortController();
  ctx.streams.set(messageId, controller);
  let full = "";

  try {
    for await (const delta of streamChat({
      message: text,
      signal: controller.signal,
    })) {
      full += delta;
      await sendFrame(ctx, "agent.message.delta", {
        conversationId,
        messageId,
        text: delta,
      });
    }

    await chatModel.updateMessageText(messageId, full);
    await sendFrame(ctx, "agent.message.done", { conversationId, messageId });
  } catch (err) {
    await chatModel.updateMessageText(messageId, full);
    if (err.name === "AbortError") {
      await sendFrame(ctx, "agent.message.done", { conversationId, messageId });
    } else {
      console.error("chat stream failed", err.message);
      await sendError(ctx, "ai_failed", "AI service failed", true);
      await sendFrame(ctx, "agent.message.done", { conversationId, messageId });
    }
  } finally {
    ctx.streams.delete(messageId);
  }
}

async function handleUserMessage(ctx, envelope) {
  const { clientMsgId, conversationId, text } = envelope.payload || {};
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

  const assistantId = uuid();
  await chatModel.addMessage({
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
    messageId: assistantId,
    text,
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

async function handleCancel(ctx, envelope) {
  for (const controller of ctx.streams.values()) {
    controller.abort();
  }
  ctx.streams.clear();
  await ack(ctx, envelope.id, "accepted");
}

async function handleDeviceState(ctx, envelope) {
  const state = envelope.payload?.state || "awake";
  await chatModel.touchDevice(ctx.userId, state, envelope.payload?.name, envelope.payload?.platform);
  await ack(ctx, envelope.id, "accepted");
}

async function handleRoutineList(ctx, envelope) {
  await ack(ctx, envelope.id, "accepted");
  await sendFrame(ctx, "routine.state", { routines: [], missed: [] });
}

async function handleModeList(ctx, envelope) {
  await ack(ctx, envelope.id, "accepted");
  await sendFrame(ctx, "mode.state", { modes: [] });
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
  await ack(ctx, envelope.id, "accepted");
  await sendFrame(ctx, "memory.state", {
    file: envelope.payload?.file || "",
    content: "",
    sha256: EMPTY_SHA256,
    version: 1,
  });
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
    case "user.cancel":
      return handleCancel(ctx, envelope);
    case "device.state":
      return handleDeviceState(ctx, envelope);
    case "routine.list":
      return handleRoutineList(ctx, envelope);
    case "mode.list":
      return handleModeList(ctx, envelope);
    case "users.list":
      return handleUsersList(ctx, envelope);
    case "memory.read":
      return handleMemoryRead(ctx, envelope);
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
