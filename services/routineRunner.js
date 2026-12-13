const chatModel = require("../models/chatModel");
const routineModel = require("../models/routineModel");
const { streamChat } = require("../gateway/ollama");
const { broadcastToUser } = require("../gateway/broadcast");
const { uuid } = require("../utils/security");

const active = new Map();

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

    let full = "";
    for await (const delta of streamChat({
      message: routine.prompt,
      signal: controller.signal,
    })) {
      full += delta;
      await broadcastToUser(routine.user_id, "agent.message.delta", {
        conversationId: conversation.id,
        messageId: assistant.id,
        text: delta,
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
      await broadcastToUser(routine.user_id, "error", {
        code: "routine_failed",
        message: "Routine failed",
        retryable: true,
      });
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
