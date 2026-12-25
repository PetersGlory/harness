const chatModel = require("../models/chatModel");
const routineModel = require("../models/routineModel");
const policyModel = require("../models/policyModel");
const { query } = require("../utils/db");
const { streamChatParts } = require("../gateway/ollama");
const { broadcastToUser, broadcastTransientToUser } = require("../gateway/broadcast");
const { uuid } = require("../utils/security");
const dshEngine = require("./dshEngine");
const { recordUsagePart } = require("./usageTracker");

const OLLAMA_THINK = process.env.OLLAMA_THINK === "true";
const active = new Map();

async function tenantOfUser(userId) {
  const rows = await query("SELECT tenant_id FROM users WHERE id = ? LIMIT 1", [userId]);
  return rows[0] ? rows[0].tenant_id : null;
}

async function ensureRoutineConversation(routine) {
  if (routine.conversation_id) {
    return { id: routine.conversation_id, user_id: routine.user_id };
  }
  const conversation = await chatModel.ensureConversation(
    routine.user_id,
    null,
    `Routine: ${routine.name}`.slice(0, 80)
  );
  await routineModel.setConversationId(routine.id, conversation.id);
  return conversation;
}

function routineFailure(err) {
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
  return { code: "routine_failed", message: "Routine failed", retryable: true };
}

async function runRoutine(routine, runId) {
  const controller = new AbortController();
  active.set(runId, controller);

  try {
    await routineModel.setRunStatus(runId, "running", { firedAt: Date.now() });
    const conversation = await ensureRoutineConversation(routine);

    await chatModel.addMessage({
      id: uuid(),
      conversationId: conversation.id,
      role: "user",
      text: routine.prompt,
      senderId: routine.user_id,
      clientMsgId: null,
    });

    const assistantId = uuid();
    const assistant = await chatModel.addMessage({
      id: assistantId,
      conversationId: conversation.id,
      role: "assistant",
      text: "",
      senderId: null,
      clientMsgId: null,
    });
    const messageTs = assistant.createdAt;

    const useDsh = dshEngine.isEnabled();
    let parts;
    if (useDsh) {
      const tenantId = await tenantOfUser(routine.user_id);
      let think = false;
      try {
        const policy = await policyModel.effective(tenantId, routine.user_id);
        think = policy?.document?.thinking === true;
      } catch (err) {
        console.error("routine policy lookup failed", err.message);
      }
      parts = dshEngine.getDefaultEngine().streamChatParts({
        tenantId,
        userId: routine.user_id,
        message: routine.prompt,
        think,
        capability: "routine",
        tools: false,
        signal: controller.signal,
      });
    } else {
      parts = streamChatParts({
        message: routine.prompt,
        signal: controller.signal,
        think: OLLAMA_THINK,
      });
    }

    let full = "";
    let answerStarted = false;
    for await (const part of parts) {
      if (part.type === "usage") {
        await recordUsagePart(routine.user_id, part);
        continue;
      }
      if (part.type === "thinking") {
        if (answerStarted || !part.text) continue;
        await broadcastTransientToUser(routine.user_id, "agent.thinking.delta", {
          conversationId: conversation.id,
          messageId: assistant.id,
          text: part.text,
          ts: messageTs,
        });
        continue;
      }
      if (part.type !== "content" && part.type !== "notice") continue;
      if (!part.text) continue;
      if (part.type === "content") answerStarted = true;
      full += part.text;
      await broadcastToUser(routine.user_id, "agent.message.delta", {
        conversationId: conversation.id,
        messageId: assistant.id,
        text: part.text,
        ts: messageTs,
      });
    }

    await chatModel.updateMessageText(assistant.id, full);
    await routineModel.setRunStatus(runId, "done", { completedAt: Date.now() });
    await broadcastToUser(routine.user_id, "agent.message.done", {
      conversationId: conversation.id,
      messageId: assistant.id,
      ts: messageTs,
    });
    return { ok: true };
  } catch (err) {
    await routineModel.setRunStatus(runId, "failed", {
      completedAt: Date.now(),
      detail: String(err.message || err).slice(0, 500),
    });
    console.error("routine run failed", err.message);
    if (err.name !== "AbortError") {
      await broadcastToUser(routine.user_id, "error", routineFailure(err));
    }
    return { ok: false };
  } finally {
    active.delete(runId);
  }
}

function cancel(runId) {
  const controller = active.get(runId);
  if (controller) controller.abort();
}

module.exports = { runRoutine, cancel };
