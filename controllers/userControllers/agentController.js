const taskModel = require("../../models/taskModel");
const chatModel = require("../../models/chatModel");
const usageModel = require("../../models/usageModel");
const policyModel = require("../../models/policyModel");
const taskRunner = require("../../services/taskRunner");
const { isNonEmptyString } = require("../../utils/validate");

function mapTask(row) {
  return {
    id: row.id,
    userId: row.user_id,
    conversationId: row.conversation_id,
    status: row.status,
    title: row.title,
    detail: row.detail,
    mode: row.mode,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function createTask(req, res) {
  try {
    const { text, conversationId, mode, tool } = req.body || {};
    const hasTool = tool && isNonEmptyString(tool.name);
    if (!isNonEmptyString(text) && !hasTool) {
      return res.status(400).json({ error: "text or tool is required" });
    }
    const task = await taskRunner.startFromRest({
      userId: req.auth.sub,
      tenantId: req.auth.tenantId,
      conversationId: conversationId || null,
      text: isNonEmptyString(text) ? text : "",
      mode: mode === "ask" ? "ask" : "act",
      tool: hasTool ? tool : null,
    });
    return res.status(202).json(mapTask(task));
  } catch (err) {
    console.error("create task failed", err.message);
    return res.status(500).json({ error: "Internal error" });
  }
}

async function getTask(req, res) {
  try {
    const task = await taskModel.get(req.params.taskId);
    if (!task || task.user_id !== req.auth.sub) {
      return res.status(404).json({ error: "Task not found" });
    }
    return res.json(mapTask(task));
  } catch (err) {
    console.error("get task failed", err.message);
    return res.status(500).json({ error: "Internal error" });
  }
}

async function cancelTask(req, res) {
  try {
    const result = await taskRunner.cancelTask(req.auth.sub, req.params.taskId);
    if (!result.ok) {
      const status = result.reason === "not_found" ? 404 : 409;
      return res.status(status).json({ error: result.reason });
    }
    return res.json({ ok: true });
  } catch (err) {
    console.error("cancel task failed", err.message);
    return res.status(500).json({ error: "Internal error" });
  }
}

async function decideApproval(req, res) {
  try {
    const decision = req.body?.decision;
    const result = await taskRunner.resolveApproval(
      req.auth.sub,
      req.params.approvalId,
      decision
    );
    if (!result.ok) {
      const status = result.reason === "not_found" ? 404 : 400;
      return res.status(status).json({ error: result.reason });
    }
    return res.json({ ok: true });
  } catch (err) {
    console.error("approval decision failed", err.message);
    return res.status(500).json({ error: "Internal error" });
  }
}

async function getUsage(req, res) {
  try {
    const totals = await usageModel.totals(req.auth.sub, req.query.period);
    return res.json(totals);
  } catch (err) {
    console.error("usage failed", err.message);
    return res.status(500).json({ error: "Internal error" });
  }
}

async function listMessages(req, res) {
  try {
    const { conversationId } = req.params;
    const messages = await chatModel.listMessages(conversationId, req.auth.sub);
    return res.json({ conversationId, messages });
  } catch (err) {
    console.error("conversation history failed", err.message);
    return res.status(500).json({ error: "Internal error" });
  }
}

async function effectivePolicy(req, res) {
  try {
    const policy = await policyModel.effective(req.auth.tenantId);
    return res.json({
      tenantId: req.auth.tenantId,
      subject: req.query.subject || req.auth.sub,
      version: policy ? policy.version : null,
      policy: policy ? policy.document : null,
    });
  } catch (err) {
    console.error("effective policy failed", err.message);
    return res.status(500).json({ error: "Internal error" });
  }
}

module.exports = { createTask, getTask, cancelTask, decideApproval, getUsage, listMessages, effectivePolicy };
