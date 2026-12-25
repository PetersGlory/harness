const { uuid } = require("../utils/security");
const taskModel = require("../models/taskModel");
const approvalModel = require("../models/approvalModel");
const policyModel = require("../models/policyModel");
const usageModel = require("../models/usageModel");
const deviceModel = require("../models/deviceModel");
const chatModel = require("../models/chatModel");
const registry = require("../gateway/registry");
const { broadcastToUser } = require("../gateway/broadcast");
const policyEngine = require("./policyEngine");
const toolRegistry = require("./toolRegistry");
const { completeChat } = require("../gateway/ollama");
const dshEngine = require("./dshEngine");
const { recordUsagePart } = require("./usageTracker");

const APPROVAL_TTL_MS = Number(process.env.APPROVAL_TTL_MS || 60000);
const TOOL_TTL_MS = Number(process.env.TOOL_TTL_MS || 120000);
const TERMINAL = new Set(["completed", "failed", "cancelled"]);
const NO_TOOL_MATCH_TEXT =
  "I couldn't match that request to an available action. Try naming the action you want, or include the tool name explicitly.";

const TOOL_SPECS = {
  "system.info": {
    description: "Get basic information about the user's computer (platform, architecture, hostname, uptime).",
    parameters: {
      type: "object",
      properties: {},
    },
  },
  "file.read": {
    description: "Read a file from the user's desktop by path.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path to the file to read." },
      },
      required: ["path"],
    },
  },
  "file.write": {
    description: "Write text content to a file on the user's desktop.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path to the file to write." },
        content: { type: "string", description: "Text content to write." },
      },
      required: ["path", "content"],
    },
  },
  "system.notify": {
    description: "Show a desktop notification to the user.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Notification title." },
        body: { type: "string", description: "Notification body." },
      },
      required: ["title"],
    },
  },
};

const DSH_TOOL_NAMES = {
  system_info: "system.info",
  file_read: "file.read",
  file_write: "file.write",
  system_notify: "system.notify",
};

const approvals = new Map();
const toolCalls = new Map();
const waitingForDevice = new Map();
const approvedForTask = new Map();
const cancelledTasks = new Set();
const taskPlans = new Map();
const taskControllers = new Map();

function emit(userId, type, payload) {
  return broadcastToUser(userId, type, payload);
}

function emitPlan(task, steps) {
  return emit(task.user_id, "agent.plan.update", {
    taskId: task.id,
    conversationId: task.conversation_id || null,
    steps,
  });
}

function finishPlan(task, status) {
  const steps = taskPlans.get(task.id);
  if (!steps) return Promise.resolve();
  const active = steps.find((step) => step.status === "active");
  if (active) active.status = status;
  return emitPlan(task, steps);
}

function emitTask(task, status, detail) {
  const payload = { taskId: task.id, status, title: task.title };
  if (detail) payload.detail = detail;
  return emit(task.user_id, "task.status", payload);
}

function detectTools(text, explicitTool) {
  if (explicitTool && typeof explicitTool.name === "string" && explicitTool.name) {
    return [{ name: explicitTool.name, params: explicitTool.params || {} }];
  }
  if (typeof text !== "string") return [];

  const at = /^@tool:([\w.]+)\s*(\{[\s\S]*\})?\s*$/i.exec(text.trim());
  if (at) {
    let params = {};
    if (at[2]) {
      try {
        params = JSON.parse(at[2]);
      } catch {
        params = {};
      }
    }
    return [{ name: at[1], params }];
  }

  const read = /^(?:please\s+)?read\s+(?:the\s+)?file\s+["']?(.+?)["']?\s*$/i.exec(text.trim());
  if (read) {
    return [{ name: "file.read", params: { path: read[1] } }];
  }

  return [];
}

function buildToolDefinitions() {
  return toolRegistry.names().map((name) => ({
    type: "function",
    function: {
      name,
      description: TOOL_SPECS[name]?.description || name,
      parameters: TOOL_SPECS[name]?.parameters || { type: "object", properties: {} },
    },
  }));
}

function normalizeToolCall(toolCall) {
  if (!toolCall || typeof toolCall !== "object") return null;
  const fn = toolCall.function && typeof toolCall.function === "object" ? toolCall.function : toolCall;
  const name = fn.name;
  if (typeof name !== "string" || !toolRegistry.isKnown(name)) return null;
  let args = fn.arguments ?? fn.params ?? {};
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch {
      args = {};
    }
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) args = {};
  return { name, params: args };
}

async function suggestToolSpecs({ text, system, userId }) {
  const toolPrompt = [
    "You are in Act mode.",
    "Choose a tool only when it is needed to perform the user's request.",
    "When a tool is needed, call exactly the matching tool with valid JSON arguments.",
    "When no tool is needed, do not call a tool; instead reply with one short sentence explaining what you can help with.",
  ].join(" ");
  const fullSystem = typeof system === "string" && system.trim()
    ? `${system}\n\n${toolPrompt}`
    : toolPrompt;
  try {
    const result = await completeChat({
      message: text,
      system: fullSystem,
      tools: buildToolDefinitions(),
      think: false,
    });
    if (userId && result.usage) await recordUsagePart(userId, result.usage);
    const specs = [];
    for (const call of result.toolCalls || []) {
      const spec = normalizeToolCall(call);
      if (spec) specs.push(spec);
    }
    const explanation =
      !specs.length && typeof result.content === "string" && result.content.trim()
        ? result.content.trim().slice(0, 1000)
        : "";
    return { specs, explanation };
  } catch (err) {
    console.error("tool selection failed", err.message);
    return { specs: [], explanation: "" };
  }
}

async function isDeviceAwake(userId) {
  const online = [...registry.forUser(userId)].some(
    (ctx) => ctx.ws && ctx.ws.readyState === 1
  );
  if (!online) return false;
  const latest = await deviceModel.latestByUser(userId);
  if (!latest) return true;
  return latest.state === "awake";
}

async function createTask({ userId, conversationId, text, mode, title, specs }) {
  const id = uuid();
  await taskModel.create({
    id,
    userId,
    conversationId: conversationId || null,
    status: "planning",
    title: (title || text || "Task").slice(0, 255),
    mode: mode || "act",
  });
  const task = await taskModel.get(id);
  await emitTask(task, "planning");
  const steps = [
    { index: 0, text: "Understand the request", status: "done" },
    { index: 1, text: specs.length ? "Run tools" : "Respond", status: "active" },
  ];
  taskPlans.set(task.id, steps);
  await emitPlan(task, steps);
  return task;
}

async function waitForDevice(task, spec) {
  if (await isDeviceAwake(task.user_id)) return true;
  const readyPromise = new Promise((resolve) => {
    const set = waitingForDevice.get(task.user_id) || new Set();
    set.add({ taskId: task.id, tool: spec.name, resolve });
    waitingForDevice.set(task.user_id, set);
  });
  await taskModel.updateStatus(task.id, "waiting_for_pc");
  await emitTask(task, "waiting_for_pc", "device_offline");
  await emit(task.user_id, "task.waiting_for_pc", {
    taskId: task.id,
    reason: "device_offline",
    blockedTool: spec.name,
  });
  await readyPromise;
  return !cancelledTasks.has(task.id);
}

async function requestApproval(task, spec, decision) {
  const approvalId = uuid();
  const expiresAt = Date.now() + APPROVAL_TTL_MS;
  const requiresLocalConfirm = decision.risk === "high";
  await approvalModel.create({
    id: approvalId,
    taskId: task.id,
    tool: spec.name,
    summary: `Approve ${spec.name}`,
    risk: decision.risk,
    params: spec.params,
    requiresLocalConfirm,
    expiresAt,
  });

  const verdictPromise = new Promise((resolve) => {
    const timer = setTimeout(() => {
      approvals.delete(approvalId);
      approvalModel.decide(approvalId, "timeout").catch(() => {});
      resolve("timeout");
    }, APPROVAL_TTL_MS);
    approvals.set(approvalId, {
      resolve,
      timer,
      userId: task.user_id,
      taskId: task.id,
      tool: spec.name,
    });
  });

  await taskModel.updateStatus(task.id, "awaiting_approval");
  await emitTask(task, "awaiting_approval", "approval_requested");
  await emit(task.user_id, "approval.request", {
    requestId: approvalId,
    taskId: task.id,
    tool: spec.name,
    summary: `Approve ${spec.name}`,
    params: Object.entries(spec.params || {}).map(([key, value]) => ({
      key,
      value: String(value),
    })),
    risk: decision.risk,
    expiresAt,
    requiresLocalConfirm,
  });

  const verdict = await verdictPromise;

  if (verdict === "approve_for_task") {
    if (!approvedForTask.has(task.id)) approvedForTask.set(task.id, new Set());
    approvedForTask.get(task.id).add(spec.name);
    return { ok: true };
  }
  if (verdict === "approve_once") return { ok: true };
  return { ok: false, reason: verdict };
}

async function invokeDesktop(task, spec, callId) {
  const ready = await waitForDevice(task, spec);
  if (!ready) {
    return { status: "error", error: "cancelled" };
  }
  await taskModel.updateStatus(task.id, "running");
  await emitTask(task, "running");
  await emit(task.user_id, "tool.invoke", {
    callId,
    taskId: task.id,
    tool: spec.name,
    params: spec.params || {},
  });

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      toolCalls.delete(callId);
      resolve({ status: "error", error: "tool_timeout" });
    }, TOOL_TTL_MS);
    toolCalls.set(callId, {
      resolve,
      timer,
      userId: task.user_id,
      taskId: task.id,
    });
  });
}

async function performToolCall(task, spec, callId) {
  const started = Date.now();
  await taskModel.updateStatus(task.id, "running");
  await emitTask(task, "running");
  let argsSummary = "{}";
  try {
    argsSummary = JSON.stringify(spec.params || {}).slice(0, 200);
  } catch {
  }
  await emit(task.user_id, "tool.call", {
    callId,
    taskId: task.id,
    tool: spec.name,
    phase: "started",
    argsSummary,
  });
  await usageModel.increment(task.user_id, "tool_calls", 1);

  let result;
  try {
    if (toolRegistry.isServerSide(spec.name)) {
      result = { status: "ok", result: toolRegistry.runServer(spec.name, spec.params) };
    } else {
      result = await invokeDesktop(task, spec, callId);
      await usageModel.increment(task.user_id, "desktop_actions", 1);
    }
  } catch (err) {
    result = {
      status: "error",
      error: err?.reason || err?.message || "tool_failed",
    };
  }
  if (!result || typeof result !== "object") {
    result = { status: "ok", result };
  }

  await emit(task.user_id, "tool.call", {
    callId,
    taskId: task.id,
    tool: spec.name,
    phase: "finished",
    durationMs: Date.now() - started,
    result: { status: result.status || "ok" },
  });

  const totals = await usageModel.totals(task.user_id);
  await emit(task.user_id, "usage.update", totals);
  return result;
}

async function executeTool(task, spec) {
  const callId = uuid();
  const result = await performToolCall(task, spec, callId);
  if (result.status && result.status !== "ok") {
    throw Object.assign(new Error(result.error || "tool_failed"), {
      reason: result.error || "tool_failed",
    });
  }
  return result;
}

function mapDshToolName(name) {
  if (typeof name !== "string" || !name) return null;
  if (DSH_TOOL_NAMES[name]) return DSH_TOOL_NAMES[name];
  return toolRegistry.isKnown(name) ? name : null;
}

function dshToolFailure(code, message) {
  return { ok: false, error: { code, message } };
}

async function restoreTaskRunning(task) {
  if (cancelledTasks.has(task.id)) return false;
  const current = await taskModel.get(task.id);
  if (!current || TERMINAL.has(current.status)) return false;
  await taskModel.updateStatus(task.id, "running");
  await emitTask(task, "running");
  return true;
}

async function handleDshToolCall(task, call, policy, signal) {
  const name = mapDshToolName(call?.name);
  if (!name) return dshToolFailure("unknown_tool", "Unknown tool");
  if (signal?.aborted || cancelledTasks.has(task.id)) {
    return dshToolFailure("cancelled", "Task was cancelled");
  }

  const args =
    call?.args && typeof call.args === "object" && !Array.isArray(call.args)
      ? call.args
      : {};
  const spec = { name, params: args };
  const decision = policyEngine.evaluate(policy, name);
  if (!decision.allowed) {
    return dshToolFailure(
      decision.reason === "unknown_tool" ? "unknown_tool" : "policy_denied",
      "Tool call denied by policy"
    );
  }

  const preApproved = approvedForTask.get(task.id)?.has(name);
  if (decision.requiresApproval && !preApproved) {
    const approval = await requestApproval(task, spec, decision);
    if (!approval.ok) {
      if (approval.reason === "cancelled") {
        return dshToolFailure("approval_cancelled", "Tool approval was cancelled");
      }
      await restoreTaskRunning(task);
      if (approval.reason === "timeout") {
        return dshToolFailure("approval_timeout", "Tool approval timed out");
      }
      return dshToolFailure("approval_denied", "Tool approval was denied");
    }
  }

  if (signal?.aborted || cancelledTasks.has(task.id)) {
    return dshToolFailure("cancelled", "Task was cancelled");
  }
  const result = await performToolCall(task, spec, uuid());
  if (result.status === "ok") {
    return { ok: true, result: result.result === undefined ? null : result.result };
  }
  const error = typeof result.error === "string" ? result.error : "tool_failed";
  if (error === "tool_timeout") {
    return dshToolFailure("tool_timeout", "Tool execution timed out");
  }
  if (error === "cancelled") {
    return dshToolFailure("cancelled", "Tool execution was cancelled");
  }
  return dshToolFailure("tool_failed", "Tool execution failed");
}

function taskHistoryFromRows(rows, excludedIds) {
  const history = [];
  for (const row of rows || []) {
    if (!row || excludedIds.has(row.id)) continue;
    if (row.role !== "user" && row.role !== "assistant") continue;
    if (typeof row.text !== "string" || !row.text.trim()) continue;
    history.push({ role: row.role, text: row.text });
  }
  return history;
}

async function loadTaskHistory(task, userMessageId) {
  if (!task.conversation_id) return [];
  try {
    const rows = await chatModel.listRecentMessages(
      task.conversation_id,
      task.user_id,
      500
    );
    const excluded = new Set();
    if (userMessageId) excluded.add(userMessageId);
    return taskHistoryFromRows(rows, excluded);
  } catch (err) {
    console.error("dsh task history load failed", err.message);
    return [];
  }
}

async function runDshTask(
  task,
  { text, system, attachmentContext = null, userMessageId, toolsEnabled = true } = {}
) {
  const controller = new AbortController();
  taskControllers.set(task.id, controller);
  try {
    if (!task.tenant_id) task.tenant_id = await tenantOf(task);
    let policy = null;
    try {
      policy = await policyModel.effective(task.tenant_id, task.user_id);
    } catch (err) {
      console.error("dsh task policy lookup failed", err.message);
    }
    const think = policy?.document?.thinking === true;
    const history = await loadTaskHistory(task, userMessageId);
    await taskModel.updateStatus(task.id, "running");
    await emitTask(task, "running");

    let content = "";
    const parts = dshEngine.getDefaultEngine().streamChatParts({
      tenantId: task.tenant_id,
      userId: task.user_id,
      message: typeof text === "string" ? text : "",
      system: system || undefined,
      history,
      attachmentContext,
      think,
      capability: "act",
      tools: toolsEnabled !== false,
      onToolCall: (call) => handleDshToolCall(task, call, policy, controller.signal),
      signal: controller.signal,
    });
    for await (const part of parts) {
      if (part.type === "usage") {
        await recordUsagePart(task.user_id, part);
        continue;
      }
      if (part.type === "content" || part.type === "notice") {
        content += part.text;
      }
    }
    const current = await taskModel.get(task.id);
    if (!current || TERMINAL.has(current.status) || cancelledTasks.has(task.id)) {
      return { ok: false };
    }
    await completeTask(task, "completed", content || "Task completed.");
    return { ok: true };
  } catch (err) {
    if (err.name === "AbortError" || controller.signal.aborted || cancelledTasks.has(task.id)) {
      return { ok: false };
    }
    const current = await taskModel.get(task.id).catch(() => null);
    if (current && TERMINAL.has(current.status)) return { ok: false };
    const detail = dshEngine.isDshError(err)
      ? typeof err.code === "string"
        ? err.code
        : "dsh_runtime_failed"
      : err?.reason || err?.message || "task_failed";
    console.error("dsh act task failed", detail);
    await completeTask(task, "failed", detail).catch(() => {});
    return { ok: false };
  } finally {
    if (taskControllers.get(task.id) === controller) taskControllers.delete(task.id);
  }
}

async function completeTask(task, status, detail, { skipMessage = false } = {}) {
  const planStatus =
    status === "completed"
      ? "done"
      : status === "cancelled"
        ? "skipped"
        : status === "failed"
          ? "failed"
          : null;
  if (planStatus) await finishPlan(task, planStatus);
  await taskModel.updateStatus(task.id, status, detail);
  await emitTask(task, status, detail);
  taskPlans.delete(task.id);
  approvedForTask.delete(task.id);
  cancelledTasks.delete(task.id);

  if (!skipMessage && task.conversation_id) {
    const assistantId = uuid();
    const text =
      detail || (status === "completed" ? "Task completed." : "The task did not complete.");
    const assistant = await chatModel.addMessage({
      id: assistantId,
      conversationId: task.conversation_id,
      role: "assistant",
      text,
      senderId: null,
      clientMsgId: null,
    });
    await emit(task.user_id, "agent.message.done", {
      conversationId: task.conversation_id,
      messageId: assistant.id,
      ts: assistant.createdAt,
    });
  }
}

async function runTask(task, specs, { text, explanation }) {
  try {
    if (!specs.length) {
      await completeTask(task, "completed", explanation || NO_TOOL_MATCH_TEXT);
      return;
    }
    const policy = await policyModel.effective(
      task.tenant_id || (await tenantOf(task)),
      task.user_id
    );
    for (const spec of specs) {
      const decision = policyEngine.evaluate(policy, spec.name);
      if (!decision.allowed) {
        await completeTask(task, "failed", `policy_denied:${decision.reason}`);
        return;
      }
      const preApproved = approvedForTask.get(task.id)?.has(spec.name);
      if (decision.requiresApproval && !preApproved) {
        const approval = await requestApproval(task, spec, decision);
        if (!approval.ok) {
          if (approval.reason === "cancelled") return;
          const detail =
            approval.reason === "timeout" ? "approval_timeout" : `approval_${approval.reason}`;
          await completeTask(task, "failed", detail);
          return;
        }
      }
      if (cancelledTasks.has(task.id)) return;
      await executeTool(task, spec, decision);
    }
    await completeTask(task, "completed", `Completed ${specs.length} tool call(s).`);
  } catch (err) {
    const current = await taskModel.get(task.id);
    if (current && current.status === "cancelled") return;
    await completeTask(task, "failed", err.reason || err.message || "task_failed");
  } finally {
    cancelledTasks.delete(task.id);
  }
}

async function tenantOf(task) {
  const rows = await require("../utils/db").query(
    "SELECT tenant_id FROM users WHERE id = ? LIMIT 1",
    [task.user_id]
  );
  return rows[0] ? rows[0].tenant_id : null;
}

async function startTask({
  userId,
  tenantId,
  conversationId,
  text,
  mode,
  title,
  tool,
  specs: providedSpecs,
  explanation,
  system,
  useDsh = false,
  attachmentContext = null,
  userMessageId = null,
  toolsEnabled,
}) {
  const explicitSpecs = Array.isArray(providedSpecs);
  let specs = explicitSpecs ? providedSpecs : detectTools(text, tool);
  let resolvedExplanation = explanation || "";
  const hasExplicitTool = Boolean(tool && tool.name);
  const modeAct = (mode || "act") !== "ask";
  const dshAct =
    useDsh ||
    (dshEngine.isEnabled() && modeAct && !specs.length && !hasExplicitTool && !explicitSpecs);

  if (!specs.length && !dshAct && !explicitSpecs && !hasExplicitTool) {
    if (process.env.ACT_TOOL_CALLING !== "false") {
      const suggested = await suggestToolSpecs({ text, system, userId });
      specs = suggested.specs;
      resolvedExplanation = suggested.explanation;
    }
  }
  const task = await createTask({
    userId,
    conversationId,
    text,
    mode,
    title,
    specs,
  });
  if (!tenantId) tenantId = await tenantOf(task);
  task.tenant_id = tenantId;
  if (dshAct) {
    runDshTask(task, {
      text,
      system,
      attachmentContext,
      userMessageId,
      toolsEnabled:
        toolsEnabled === undefined
          ? process.env.ACT_TOOL_CALLING !== "false"
          : toolsEnabled !== false,
    }).catch((err) => {
      console.error("dsh task run failed", err.message);
    });
  } else {
    runTask(task, specs, { text, explanation: resolvedExplanation }).catch((err) => {
      console.error("task run failed", err.message);
    });
  }
  return { task, specs };
}

async function startFromRest({ userId, tenantId, conversationId, text, mode, tool }) {
  let specs = detectTools(text, tool);
  let explanation = "";
  const hasExplicitTool = Boolean(tool && tool.name);
  const modeAct = (mode || "act") !== "ask";
  const useDsh = dshEngine.isEnabled() && modeAct && !specs.length && !hasExplicitTool;
  if (!specs.length && !hasExplicitTool && !useDsh && String(text || "").trim()) {
    if (process.env.ACT_TOOL_CALLING !== "false") {
      const suggested = await suggestToolSpecs({ text, userId });
      specs = suggested.specs;
      explanation = suggested.explanation;
    }
  }
  if (!specs.length && !useDsh) {
    const task = await createTask({ userId, conversationId, text, mode, specs });
    task.tenant_id = tenantId;
    await completeTask(task, "completed", explanation || "No tools were requested.", {
      skipMessage: !conversationId,
    });
    return task;
  }
  const { task } = await startTask({
    userId,
    tenantId,
    conversationId,
    text,
    mode,
    tool,
    specs,
    explanation,
    useDsh,
  });
  return task;
}

async function completeSimpleTask(task, detail) {
  const current = await taskModel.get(task.id);
  if (current && current.status === "cancelled") return;
  await completeTask(task, "completed", detail, { skipMessage: true });
}

async function resolveApproval(userId, approvalId, decision) {
  const allowed = ["approve_once", "approve_for_task", "deny"];
  if (!allowed.includes(decision)) return { ok: false, reason: "invalid_decision" };
  const entry = approvals.get(approvalId);
  if (!entry || entry.userId !== userId) return { ok: false, reason: "not_found" };
  approvals.delete(approvalId);
  clearTimeout(entry.timer);
  await approvalModel.decide(approvalId, decision);
  entry.resolve(decision);
  return { ok: true };
}

async function handleToolResult(userId, payload) {
  const callId = payload?.callId;
  if (!callId) return false;
  const entry = toolCalls.get(callId);
  if (!entry || entry.userId !== userId) return false;
  toolCalls.delete(callId);
  clearTimeout(entry.timer);
  entry.resolve({
    status: payload.status === "ok" ? "ok" : "error",
    result: payload.result,
    error: payload.error,
  });
  return true;
}

async function resumeWaiting(userId) {
  const set = waitingForDevice.get(userId);
  if (!set || !set.size) return;
  if (!(await isDeviceAwake(userId))) return;
  waitingForDevice.delete(userId);
  for (const entry of set) entry.resolve();
}

async function cancelTask(userId, taskId) {
  const task = await taskModel.get(taskId);
  if (!task || task.user_id !== userId) return { ok: false, reason: "not_found" };
  if (TERMINAL.has(task.status)) return { ok: false, reason: "already_finished" };

  cancelledTasks.add(taskId);
  const controller = taskControllers.get(taskId);
  if (controller) controller.abort();
  for (const [id, entry] of approvals) {
    if (entry.taskId !== taskId) continue;
    approvals.delete(id);
    clearTimeout(entry.timer);
    entry.resolve("cancelled");
  }
  for (const [id, entry] of toolCalls) {
    if (entry.taskId !== taskId) continue;
    toolCalls.delete(id);
    clearTimeout(entry.timer);
    entry.resolve({ status: "error", error: "cancelled" });
  }
  const set = waitingForDevice.get(userId);
  if (set) {
    for (const entry of [...set]) {
      if (entry.taskId !== taskId) continue;
      set.delete(entry);
      entry.resolve();
    }
  }

  await completeTask(task, "cancelled", "cancelled", { skipMessage: true });
  return { ok: true };
}

async function cancelActiveForUser(userId) {
  const tasks = await taskModel.listByUser(userId, 25);
  for (const task of tasks) {
    if (!TERMINAL.has(task.status)) await cancelTask(userId, task.id);
  }
}

async function hasActiveConversation(userId, conversationId) {
  if (!conversationId) return false;
  const tasks = await taskModel.listByUser(userId, 50);
  return tasks.some(
    (task) => task.conversation_id === conversationId && !TERMINAL.has(task.status)
  );
}

module.exports = {
  detectTools,
  suggestToolSpecs,
  createTask,
  startTask,
  startFromRest,
  completeSimpleTask,
  completeTask,
  runTask,
  resolveApproval,
  handleToolResult,
  resumeWaiting,
  cancelTask,
  cancelActiveForUser,
  hasActiveConversation,
};
