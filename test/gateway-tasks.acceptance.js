const test = require("node:test");
const assert = require("node:assert");
const { WebSocket } = require("ws");

require("dotenv").config();

const { pool, query } = require("../utils/db");
const { hashPassword, uuid } = require("../utils/security");
const { migrate } = require("../db/migrate");
const policyModel = require("../models/policyModel");

async function call(base, method, route, token, body) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${base}${route}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, text, json };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitTask(base, token, taskId, statuses, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const res = await call(base, "GET", `/v1/agent/tasks/${taskId}`, token);
    if (res.json && statuses.includes(res.json.status)) return res.json;
    await sleep(50);
  }
  throw new Error(`task ${taskId} did not reach ${statuses.join("/")}`);
}

function openClient(wsUrl) {
  const ws = new WebSocket(wsUrl);
  const messages = [];
  const waiters = [];

  ws.on("message", (raw) => {
    let envelope;
    try {
      envelope = JSON.parse(raw.toString());
    } catch {
      return;
    }
    messages.push(envelope);
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      const waiter = waiters[i];
      if (waiter.type !== envelope.type) continue;
      if (waiter.pred && !waiter.pred(envelope.payload)) continue;
      waiters.splice(i, 1);
      clearTimeout(waiter.timer);
      waiter.resolve(envelope);
    }
  });

  function waitFor(type, pred, timeout = 8000) {
    const found = messages.find(
      (envelope) => envelope.type === type && (!pred || pred(envelope.payload))
    );
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for ${type}`)), timeout);
      waiters.push({ type, pred, resolve, timer });
    });
  }

  function send(type, payload) {
    ws.send(
      JSON.stringify({
        v: "1",
        channel: "desktop",
        id: uuid(),
        seq: 0,
        ts: Date.now(),
        type,
        payload,
        signature: "",
      })
    );
  }

  const opened = new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });

  const closed = new Promise((resolve) => ws.once("close", resolve));

  return { ws, messages, waitFor, send, opened, closed };
}

test("gateway tasks, approvals, tools and usage", { timeout: 60000 }, async (t) => {
  try {
    await pool.query("SELECT 1");
  } catch {
    t.skip("MySQL is not reachable; set DB_* in .env and run npm run migrate");
    return;
  }

  await migrate({ closePool: false });

  const tenantId = uuid();
  const userId = uuid();
  const email = `gateway-${Date.now()}@example.com`;
  const password = "Password123!";

  await query("INSERT INTO tenants (id, name) VALUES (?, ?)", [tenantId, "Gateway Test"]);
  await query(
    "INSERT INTO users (id, tenant_id, email, password_hash, display_name, status, role) VALUES (?, ?, ?, ?, ?, 'active', 'member')",
    [userId, tenantId, email, await hashPassword(password), "Gateway"]
  );

  async function publishPolicy(document) {
    const draft = await policyModel.createDraft({
      id: uuid(),
      tenantId,
      document,
      createdBy: userId,
    });
    await policyModel.publish(draft.id, tenantId);
  }

  await publishPolicy({
    tools: { allow: ["file.read", "system.info"], approval: ["file.read"] },
  });

  const { start } = require("../server");
  const { httpServer } = await start(0);
  const port = httpServer.address().port;
  const base = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/desktop`;

  const login = await call(base, "POST", "/auth/login", null, { email, password });
  assert.strictEqual(login.status, 200);
  const token = login.json.accessToken;

  const client = openClient(`${wsUrl}?token=${encodeURIComponent(token)}`);
  await client.opened;
  client.send("device.state", { state: "awake", name: "Test PC", platform: "win32" });
  await client.waitFor("ack");

  try {
    const unauthorized = await call(base, "GET", `/v1/agent/usage`);
    assert.strictEqual(unauthorized.status, 401);

    const policy = await call(base, "GET", "/v1/policies/effective", token);
    assert.strictEqual(policy.status, 200);
    assert.strictEqual(policy.json.version, 1);

    const first = await call(base, "POST", "/v1/agent/tasks", token, {
      text: "read file notes.md",
      mode: "act",
    });
    assert.strictEqual(first.status, 202);
    const firstTaskId = first.json.id;

    const approval = await client.waitFor("approval.request", (payload) => payload.taskId === firstTaskId);
    assert.strictEqual(approval.payload.risk, "medium");
    assert.strictEqual(approval.payload.tool, "file.read");

    const awaiting = await call(base, "GET", `/v1/agent/tasks/${firstTaskId}`, token);
    assert.strictEqual(awaiting.json.status, "awaiting_approval");

    const approved = await call(
      base,
      "POST",
      `/v1/agent/approvals/${approval.payload.requestId}`,
      token,
      { decision: "approve_once" }
    );
    assert.strictEqual(approved.status, 200);

    const invoke = await client.waitFor("tool.invoke", (payload) => payload.taskId === firstTaskId);
    assert.strictEqual(invoke.payload.tool, "file.read");
    assert.strictEqual(invoke.payload.params.path, "notes.md");

    client.send("tool.result", {
      callId: invoke.payload.callId,
      taskId: firstTaskId,
      status: "ok",
      result: { content: "hello" },
    });

    const done = await waitTask(base, token, firstTaskId, ["completed", "failed"]);
    assert.strictEqual(done.status, "completed");
    await client.waitFor("task.status", (payload) => payload.taskId === firstTaskId && payload.status === "completed");
    const usageFrames = client.messages.filter(
      (message) => message.type === "usage.update"
    );
    assert.ok(usageFrames.length >= 1);

    const usage = await call(base, "GET", "/v1/agent/usage", token);
    assert.strictEqual(usage.status, 200);
    assert.ok(usage.json.toolCalls >= 1);

    const deniedTask = await call(base, "POST", "/v1/agent/tasks", token, {
      text: "read a file",
      mode: "act",
      tool: { name: "file.read", params: { path: "secret.txt" } },
    });
    assert.strictEqual(deniedTask.status, 202);
    const denyApproval = await client.waitFor(
      "approval.request",
      (payload) => payload.taskId === deniedTask.json.id
    );
    await call(base, "POST", `/v1/agent/approvals/${denyApproval.payload.requestId}`, token, {
      decision: "deny",
    });
    const denied = await waitTask(base, token, deniedTask.json.id, ["failed"]);
    assert.strictEqual(denied.detail, "approval_deny");

    await publishPolicy({ tools: { allow: ["system.info"] } });

    const blocked = await call(base, "POST", "/v1/agent/tasks", token, {
      text: "read a file",
      mode: "act",
      tool: { name: "file.read", params: { path: "blocked.txt" } },
    });
    const blockedResult = await waitTask(base, token, blocked.json.id, ["failed"]);
    assert.strictEqual(blockedResult.detail, "policy_denied:denied_by_policy");

    const serverTool = await call(base, "POST", "/v1/agent/tasks", token, {
      text: "describe this machine",
      mode: "act",
      tool: { name: "system.info", params: {} },
    });
    const serverResult = await waitTask(base, token, serverTool.json.id, ["completed", "failed"]);
    assert.strictEqual(serverResult.status, "completed");
    const serverApprovals = await query("SELECT id FROM approvals WHERE task_id = ?", [
      serverTool.json.id,
    ]);
    assert.strictEqual(serverApprovals.length, 0);

    await publishPolicy({
      tools: { allow: ["file.read"], approval: ["file.read"] },
    });

    const cancelledTask = await call(base, "POST", "/v1/agent/tasks", token, {
      text: "read a file",
      mode: "act",
      tool: { name: "file.read", params: { path: "cancel.txt" } },
    });
    const cancelApproval = await client.waitFor(
      "approval.request",
      (payload) => payload.taskId === cancelledTask.json.id
    );
    const cancelled = await call(
      base,
      "POST",
      `/v1/agent/tasks/${cancelledTask.json.id}/cancel`,
      token
    );
    assert.strictEqual(cancelled.status, 200);
    await waitTask(base, token, cancelledTask.json.id, ["cancelled"]);
    const lateDecision = await call(
      base,
      "POST",
      `/v1/agent/approvals/${cancelApproval.payload.requestId}`,
      token,
      { decision: "approve_once" }
    );
    assert.strictEqual(lateDecision.status, 404);

    client.ws.close();
    await client.closed;

    const waitingTask = await call(base, "POST", "/v1/agent/tasks", token, {
      text: "read a file",
      mode: "act",
      tool: { name: "file.read", params: { path: "waiting.txt" } },
    });
    const waitingApproval = await waitTask(base, token, waitingTask.json.id, ["awaiting_approval"]);
    assert.strictEqual(waitingApproval.status, "awaiting_approval");
    const [approvalRow] = await query(
      "SELECT id FROM approvals WHERE task_id = ? ORDER BY created_at DESC LIMIT 1",
      [waitingTask.json.id]
    );
    const lateApprove = await call(
      base,
      "POST",
      `/v1/agent/approvals/${approvalRow.id}`,
      token,
      { decision: "approve_once" }
    );
    assert.strictEqual(lateApprove.status, 200);
    await waitTask(base, token, waitingTask.json.id, ["waiting_for_pc"]);

    const second = openClient(`${wsUrl}?token=${encodeURIComponent(token)}`);
    await second.opened;
    second.send("device.state", { state: "awake", name: "Test PC" });
    const secondInvoke = await second.waitFor(
      "tool.invoke",
      (payload) => payload.taskId === waitingTask.json.id
    );
    second.send("tool.result", {
      callId: secondInvoke.payload.callId,
      taskId: waitingTask.json.id,
      status: "ok",
      result: { content: "ready" },
    });
    const resumed = await waitTask(base, token, waitingTask.json.id, ["completed", "failed"]);
    assert.strictEqual(resumed.status, "completed");
    second.ws.close();
    await second.closed;
  } finally {
    try {
      client.ws.close();
    } catch {
      // already closed
    }
    const closed = new Promise((resolve) => httpServer.close(resolve));
    httpServer.closeAllConnections?.();
    await closed;
    await query("DELETE FROM tenants WHERE id = ?", [tenantId]);
    await pool.end();
  }
});
