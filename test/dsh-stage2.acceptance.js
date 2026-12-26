const test = require("node:test");
const assert = require("node:assert/strict");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { WebSocket } = require("ws");

require("dotenv").config();
process.env.ROUTINE_POLL_MS = process.env.ROUTINE_POLL_MS || "3600000";

const { pool, query } = require("../utils/db");
const { hashPassword, uuid } = require("../utils/security");
const { migrate } = require("../db/migrate");
const policyModel = require("../models/policyModel");
const chatModel = require("../models/chatModel");
const taskModel = require("../models/taskModel");
const routineModel = require("../models/routineModel");
const usageModel = require("../models/usageModel");
const memoryModel = require("../models/memoryModel");
const analyserRunModel = require("../models/analyserRunModel");
const taskRunner = require("../services/taskRunner");
const routineRunner = require("../services/routineRunner");
const analyserRunner = require("../services/analyserRunner");
const dshEngine = require("../services/dshEngine");

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function openClient(wsUrl) {
  const ws = new WebSocket(wsUrl);
  const frames = [];
  const waiters = [];
  const opened = new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  const closed = new Promise((resolve) => ws.once("close", resolve));
  ws.on("message", (raw) => {
    let frame;
    try {
      frame = JSON.parse(raw.toString());
    } catch {
      return;
    }
    frames.push(frame);
    for (let index = waiters.length - 1; index >= 0; index -= 1) {
      const waiter = waiters[index];
      if (!waiter.predicate(frame)) continue;
      waiters.splice(index, 1);
      waiter.resolve(frame);
    }
  });
  function waitFor(predicate, timeout = 10000) {
    const existing = frames.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve };
      const timer = setTimeout(() => {
        const index = waiters.indexOf(waiter);
        if (index >= 0) waiters.splice(index, 1);
        reject(new Error("timed out waiting for websocket frame"));
      }, timeout);
      waiter.resolve = (frame) => {
        clearTimeout(timer);
        resolve(frame);
      };
      waiters.push(waiter);
    });
  }
  function send(type, payload) {
    const id = uuid();
    ws.send(
      JSON.stringify({
        v: "1",
        channel: "desktop",
        id,
        seq: 0,
        ts: Date.now(),
        type,
        payload,
        signature: "",
      })
    );
    return id;
  }
  return { ws, frames, opened, closed, waitFor, send };
}

function committed(text, usage, reasoning) {
  const content = [];
  if (reasoning) content.push({ type: "reasoning", text: reasoning });
  content.push({ type: "text", text });
  return {
    finishReason: "stop",
    finalResponse: text,
    events: [
      {
        type: "assistant/message",
        data: {
          message: { role: "assistant", content },
          usage,
        },
      },
    ],
  };
}

async function waitTask(taskId, statuses, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const task = await taskModel.get(taskId);
    if (task && statuses.includes(task.status)) return task;
    await delay(30);
  }
  throw new Error(`task ${taskId} did not reach ${statuses.join("/")}`);
}

test("DSH Stage 2 Act tools, routine thinking, usage accounting, and /api/chat routing", { timeout: 60000 }, async (t) => {
  try {
    await pool.query("SELECT 1");
  } catch {
    t.skip("MySQL is not reachable; set DB_* in .env and run npm run migrate");
    return;
  }

  await migrate({ closePool: false });

  const tenantId = uuid();
  const adminId = uuid();
  const memberId = uuid();
  const password = "Password123!";
  const adminEmail = `dsh-stage2-admin-${Date.now()}@example.com`;
  const memberEmail = `dsh-stage2-member-${Date.now()}@example.com`;
  const originalDshEnabled = process.env.DSH_ENABLED;
  let tempRoot = null;
  let engine = null;
  let httpServer = null;
  let wsClient = null;

  try {
    tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "harness-dsh-stage2-"));
    await query("INSERT INTO tenants (id, name) VALUES (?, ?)", [tenantId, "DSH Stage 2"]);
    await query(
      "INSERT INTO users (id, tenant_id, email, password_hash, display_name, status, role) VALUES (?, ?, ?, ?, ?, 'active', 'admin')",
      [adminId, tenantId, adminEmail, await hashPassword(password), "DSH Stage 2 Admin"]
    );
    await query(
      "INSERT INTO users (id, tenant_id, email, password_hash, display_name, status, role) VALUES (?, ?, ?, ?, ?, 'active', 'member')",
      [memberId, tenantId, memberEmail, await hashPassword(password), "DSH Stage 2 Member"]
    );
    const draft = await policyModel.createDraft({
      id: uuid(),
      tenantId,
      document: {
        thinking: true,
        tools: { allow: ["system.info"], approval: [], deny: [] },
      },
      createdBy: adminId,
    });
    await policyModel.publish(draft.id, tenantId);

    const seen = [];
    const factory = async (options) => {
      const record = { options, prompts: [] };
      seen.push(record);
      return {
        start: async () => {},
        close: async () => {
          record.closed = true;
        },
        session() {
          return {
            run: async (prompt) => {
              record.prompts.push(prompt);
              if (prompt.includes("Current user message:\nact bridge test")) {
                const res = await fetch(`${options.env.DSH_BRIDGE_URL}/tools/call`, {
                  method: "POST",
                  headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${options.env.DSH_BRIDGE_TOKEN}`,
                  },
                  body: JSON.stringify({
                    name: "system_info",
                    args: {},
                    callId: "stage2-call-1",
                  }),
                });
                record.toolResponse = await res.json();
                return committed(
                  "Act complete",
                  { inputTokens: 6, outputTokens: 2, cacheReadTokens: 1 },
                  "act hidden reasoning"
                );
              }
              if (prompt.includes("Current user message:\nws act bridge test")) {
                const res = await fetch(`${options.env.DSH_BRIDGE_URL}/tools/call`, {
                  method: "POST",
                  headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${options.env.DSH_BRIDGE_TOKEN}`,
                  },
                  body: JSON.stringify({
                    name: "system_info",
                    args: {},
                    callId: "stage2-ws-call-1",
                  }),
                });
                record.wsToolResponse = await res.json();
                return committed("WS Act complete", { inputTokens: 2, outputTokens: 1 });
              }
              if (prompt.includes("Current user message:\nact failure test")) {
                throw new Error("secret stage2 act failure detail");
              }
              if (prompt.includes("routine-bridge-test")) {
                return committed(
                  "Routine complete",
                  { inputTokens: 3, outputTokens: 1 },
                  "secret routine thinking"
                );
              }
              if (prompt.includes("<<<DOC id: d1 name:")) {
                return committed(
                  JSON.stringify({ rows: [{ documentId: "d1", cells: { c1: "analysed" } }] }),
                  { inputTokens: 5, outputTokens: 3 }
                );
              }
              if (prompt.includes("api-chat-bridge-test")) {
                return committed("API complete", { inputTokens: 4, outputTokens: 2 });
              }
              throw new Error("unexpected stage2 prompt");
            },
          };
        },
      };
    };

    engine = dshEngine.createDshEngine({
      env: {
        DSH_ENABLED: "true",
        OLLAMA_NUM_CTX: "8192",
        OLLAMA_OPENAI_URL: "http://127.0.0.1:11434/v1",
        DSH_MODEL: "dsh-stage2-model",
        DSH_MAX_TOKENS: "512",
        DSH_IDLE_MS: "600000",
        DSH_MAX_PROCESSES: "2",
        DSH_TURN_TIMEOUT_MS: "5000",
        DSH_MAX_QUEUE: "8",
        DSH_INITIALIZE_TIMEOUT_MS: "5000",
        DSH_HOME_ROOT: path.join(tempRoot, "dsh-home"),
      },
      harnessFactory: factory,
    });
    dshEngine.setDefaultEngineForTests(engine);
    process.env.DSH_ENABLED = "true";

    const conversation = await chatModel.ensureConversation(memberId, null, "Stage 2");
    const before = await usageModel.totals(memberId);

    const act = await taskRunner.startTask({
      userId: memberId,
      tenantId,
      conversationId: conversation.id,
      text: "act bridge test",
      mode: "act",
      useDsh: true,
    });
    const actDone = await waitTask(act.task.id, ["completed", "failed"]);
    assert.equal(actDone.status, "completed");
    assert.equal(actDone.detail, "Act complete");
    const actRecord = seen.find((item) => item.prompts.some((p) => p.includes("act bridge test")));
    assert.ok(actRecord);
    assert.equal(actRecord.options.env.DSH_BRIDGE_TOOLS, "true");
    assert.equal(actRecord.options.reasoningEffort, "medium");
    assert.equal(actRecord.toolResponse.ok, true);
    assert.equal(actRecord.toolResponse.result.platform, process.platform);
    const afterAct = await usageModel.totals(memberId);
    assert.equal(afterAct.tokens.input - before.tokens.input, 7);
    assert.equal(afterAct.tokens.output - before.tokens.output, 2);
    assert.equal(afterAct.toolCalls - before.toolCalls, 1);
    const actMessages = await chatModel.listRecentMessages(conversation.id, memberId, 20);
    assert.ok(actMessages.some((message) => message.role === "assistant" && message.text === "Act complete"));

    const failed = await taskRunner.startTask({
      userId: memberId,
      tenantId,
      conversationId: conversation.id,
      text: "act failure test",
      mode: "act",
      useDsh: true,
    });
    const failedDone = await waitTask(failed.task.id, ["completed", "failed"]);
    assert.equal(failedDone.status, "failed");
    assert.equal(failedDone.detail, "dsh_runtime_failed");
    assert.equal(JSON.stringify(failedDone).includes("secret stage2 act failure detail"), false);

    const routineId = uuid();
    const routine = await routineModel.createRoutine({
      id: routineId,
      userId: memberId,
      name: "Stage 2 routine",
      intervalMs: 60000,
      prompt: "routine-bridge-test",
      paused: true,
      nextRunAt: Date.now() + 60000,
    });
    const runId = uuid();
    assert.equal(
      await routineModel.createRun({
        id: runId,
        routineId,
        scheduledFor: Date.now(),
        status: "pending",
      }),
      true
    );
    const beforeRoutine = await usageModel.totals(memberId);
    const routineResult = await routineRunner.runRoutine(routine, runId);
    assert.equal(routineResult.ok, true);
    const run = await routineModel.getRun(runId);
    assert.equal(run.status, "done");
    const routineRecord = seen.find((item) =>
      item.prompts.some((prompt) => prompt.includes("routine-bridge-test"))
    );
    assert.ok(routineRecord);
    assert.equal(routineRecord.options.env.DSH_BRIDGE_TOOLS, "false");
    assert.equal(routineRecord.options.reasoningEffort, "medium");
    const afterRoutine = await usageModel.totals(memberId);
    assert.equal(afterRoutine.tokens.input - beforeRoutine.tokens.input, 3);
    assert.equal(afterRoutine.tokens.output - beforeRoutine.tokens.output, 1);
    const refreshedRoutine = await routineModel.getOwned(memberId, routineId);
    const routineMessages = await chatModel.listRecentMessages(
      refreshedRoutine.conversation_id,
      memberId,
      20
    );
    assert.ok(
      routineMessages.some(
        (message) => message.role === "assistant" && message.text === "Routine complete"
      )
    );
    const thinkingEvents = await query(
      "SELECT id FROM gateway_events WHERE user_id = ? AND type = ? LIMIT 1",
      [memberId, "agent.thinking.delta"]
    );
    assert.equal(thinkingEvents.length, 0);

    const quota = {
      userId: memberId,
      tenantId,
      baseSha256: memoryModel.EMPTY_SHA256,
      maxFileBytes: 1024 * 1024,
      maxTotalBytes: 4 * 1024 * 1024,
      maxFileChars: 1024 * 1024,
      maxTotalChars: 4 * 1024 * 1024,
      maxDocumentCount: 100,
      manifestMaxBytes: 256 * 1024,
    };
    const manifest = JSON.stringify({
      version: 1,
      documents: [{ id: "d1", kind: "word", name: "Doc", updatedAt: 1 }],
      collections: [],
    });
    await memoryModel.saveIfSha({
      ...quota,
      file: memoryModel.MANIFEST_FILE,
      content: manifest,
      sha256: require("node:crypto").createHash("sha256").update(manifest).digest("hex"),
      requestId: uuid(),
    });
    const docText = "Stage 2 analyser document";
    await memoryModel.saveIfSha({
      ...quota,
      file: "documents/d1.md",
      content: docText,
      sha256: require("node:crypto").createHash("sha256").update(docText).digest("hex"),
      requestId: uuid(),
    });
    const beforeAnalyser = await usageModel.totals(memberId);
    const analyserRunId = uuid();
    await analyserRunModel.createRun({
      id: analyserRunId,
      userId: memberId,
      tenantId,
      title: "Stage 2 analyser",
      idempotencyKey: uuid(),
      columns: [{ id: "c1", label: "Out", format: "text" }],
      documentIds: ["d1"],
    });
    await analyserRunner.startRun(analyserRunId);
    const analyserRun = await analyserRunModel.get(analyserRunId);
    assert.equal(analyserRun.status, "done");
    const cells = await analyserRunModel.getCells(analyserRunId);
    assert.equal(cells.find((cell) => cell.columnId === "c1").value, "analysed");
    const analyserRecord = seen.find((item) =>
      item.prompts.some((prompt) => prompt.includes("<<<DOC id: d1 name:"))
    );
    assert.ok(analyserRecord);
    assert.equal(analyserRecord.options.env.DSH_BRIDGE_TOOLS, "false");
    assert.equal(analyserRecord.options.reasoningEffort, "off");
    const afterAnalyser = await usageModel.totals(memberId);
    assert.equal(afterAnalyser.tokens.input - beforeAnalyser.tokens.input, 5);
    assert.equal(afterAnalyser.tokens.output - beforeAnalyser.tokens.output, 3);

    const { start } = require("../server");
    const started = await start(0);
    httpServer = started.httpServer;
    const base = `http://127.0.0.1:${httpServer.address().port}`;

    const badAuth = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer invalid-token",
      },
      body: JSON.stringify({ message: "api-chat-bridge-test" }),
    });
    assert.equal(badAuth.status, 401);

    const login = await fetch(`${base}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: memberEmail, password }),
    });
    assert.equal(login.status, 200);
    const loginJson = await login.json();
    const beforeChat = await usageModel.totals(memberId);
    const chat = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${loginJson.accessToken}`,
      },
      body: JSON.stringify({ message: "api-chat-bridge-test" }),
    });
    assert.equal(chat.status, 200);
    assert.deepEqual(await chat.json(), { response: "API complete" });
    const chatRecord = seen.find((item) =>
      item.prompts.some((prompt) => prompt.includes("api-chat-bridge-test"))
    );
    assert.ok(chatRecord);
    assert.equal(chatRecord.options.env.DSH_BRIDGE_TOOLS, "false");
    assert.equal(chatRecord.options.reasoningEffort, "off");
    const afterChat = await usageModel.totals(memberId);
    assert.equal(afterChat.tokens.input - beforeChat.tokens.input, 4);
    assert.equal(afterChat.tokens.output - beforeChat.tokens.output, 2);

    wsClient = openClient(
      `ws://127.0.0.1:${httpServer.address().port}/desktop?token=${encodeURIComponent(loginJson.accessToken)}`
    );
    await wsClient.opened;
    await wsClient.waitFor((frame) => frame.type === "settings.updated");

    const beforeWsAct = await usageModel.totals(memberId);
    const wsActMark = wsClient.frames.length;
    const taskRequestId = wsClient.send("task.request", {
      text: "ws act bridge test",
      mode: "act",
    });
    const taskAck = await wsClient.waitFor(
      (frame) => frame.type === "ack" && frame.payload.refId === taskRequestId
    );
    assert.equal(taskAck.payload.status, "accepted");
    const taskAccepted = await wsClient.waitFor((frame) => frame.type === "task.accepted");
    const wsTaskDone = await wsClient.waitFor(
      (frame) =>
        frame.type === "task.status" &&
        frame.payload.taskId === taskAccepted.payload.taskId &&
        frame.payload.status === "completed"
    );
    assert.equal(wsTaskDone.payload.detail, "WS Act complete");
    await wsClient.waitFor(
      (frame) =>
        frame.type === "agent.message.done" && wsClient.frames.indexOf(frame) >= wsActMark
    );
    const wsToolStarted = wsClient.frames.find(
      (frame) =>
        frame.type === "tool.call" &&
        frame.payload.taskId === taskAccepted.payload.taskId &&
        frame.payload.phase === "started"
    );
    const wsToolFinished = wsClient.frames.find(
      (frame) =>
        frame.type === "tool.call" &&
        frame.payload.taskId === taskAccepted.payload.taskId &&
        frame.payload.phase === "finished"
    );
    assert.equal(wsToolStarted.payload.tool, "system.info");
    assert.equal(wsToolFinished.payload.result.status, "ok");
    const wsActRecord = seen.find((item) =>
      item.prompts.some((prompt) => prompt.includes("ws act bridge test"))
    );
    assert.equal(wsActRecord.wsToolResponse.ok, true);
    const afterWsAct = await usageModel.totals(memberId);
    assert.equal(afterWsAct.tokens.input - beforeWsAct.tokens.input, 2);
    assert.equal(afterWsAct.tokens.output - beforeWsAct.tokens.output, 1);

    const beforeWsRoutine = await usageModel.totals(memberId);
    const routineRequestId = wsClient.send("routine.run_now", { routineId });
    const routineAck = await wsClient.waitFor(
      (frame) => frame.type === "ack" && frame.payload.refId === routineRequestId
    );
    assert.equal(routineAck.payload.status, "accepted");
    const routineConversationId = refreshedRoutine.conversation_id;
    const routineThinking = await wsClient.waitFor(
      (frame) =>
        frame.type === "agent.thinking.delta" &&
        frame.payload.conversationId === routineConversationId &&
        frame.payload.text === "secret routine thinking"
    );
    assert.ok(routineThinking);
    const routineDelta = await wsClient.waitFor(
      (frame) =>
        frame.type === "agent.message.delta" &&
        frame.payload.conversationId === routineConversationId &&
        frame.payload.text === "Routine complete"
    );
    assert.ok(routineDelta);
    await wsClient.waitFor(
      (frame) =>
        frame.type === "agent.message.done" &&
        frame.payload.conversationId === routineConversationId
    );
    await wsClient.waitFor(
      (frame) =>
        frame.type === "routine.state" &&
        frame.payload.routines.some((routineRow) => routineRow.id === routineId)
    );
    const afterWsRoutine = await usageModel.totals(memberId);
    assert.equal(afterWsRoutine.tokens.input - beforeWsRoutine.tokens.input, 3);
    assert.equal(afterWsRoutine.tokens.output - beforeWsRoutine.tokens.output, 1);

    const beforeWsAnalyser = await usageModel.totals(memberId);
    const wsAnalyserCreate = await fetch(`${base}/v1/analyser/runs`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${loginJson.accessToken}`,
        "Idempotency-Key": uuid(),
      },
      body: JSON.stringify({
        title: "WS analyser",
        documentIds: ["d1"],
        columns: [{ id: "c1", label: "Out", format: "text" }],
      }),
    });
    assert.equal(wsAnalyserCreate.status, 202);
    const wsAnalyserRun = await wsAnalyserCreate.json();
    const wsAnalyserDone = await wsClient.waitFor(
      (frame) =>
        frame.type === "analyser.run.done" && frame.payload.runId === wsAnalyserRun.runId
    );
    assert.equal(wsAnalyserDone.payload.rows[0].cells.c1, "analysed");
    const afterWsAnalyser = await usageModel.totals(memberId);
    assert.equal(afterWsAnalyser.tokens.input - beforeWsAnalyser.tokens.input, 5);
    assert.equal(afterWsAnalyser.tokens.output - beforeWsAnalyser.tokens.output, 3);
    const wsThinkingEvents = await query(
      "SELECT id FROM gateway_events WHERE user_id = ? AND type = ? LIMIT 1",
      [memberId, "agent.thinking.delta"]
    );
    assert.equal(wsThinkingEvents.length, 0);
  } finally {
    if (wsClient) {
      try {
        wsClient.ws.close();
      } catch {
      }
      await Promise.race([wsClient.closed, delay(1000)]);
    }
    if (httpServer) {
      const closed = new Promise((resolve) => httpServer.close(resolve));
      httpServer.closeAllConnections?.();
      await closed;
    }
    if (engine) await engine.shutdown().catch(() => {});
    dshEngine.resetDefaultEngineForTests();
    if (originalDshEnabled === undefined) delete process.env.DSH_ENABLED;
    else process.env.DSH_ENABLED = originalDshEnabled;
    if (tempRoot) await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
    await query("DELETE FROM tenants WHERE id = ?", [tenantId]).catch(() => {});
    await pool.end();
  }
});
