const test = require("node:test");
const assert = require("node:assert/strict");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { WebSocket } = require("ws");

require("dotenv").config();

const { pool, query } = require("../utils/db");
const { hashPassword, uuid } = require("../utils/security");
const { migrate } = require("../db/migrate");
const policyModel = require("../models/policyModel");
const chatModel = require("../models/chatModel");
const groupModel = require("../models/groupModel");
const dshEngine = require("../services/dshEngine");

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function request(base, method, route, token, body) {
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
      const waiter = {
        predicate,
        resolve: (frame) => {
          clearTimeout(timer);
          resolve(frame);
        },
      };
      const timer = setTimeout(() => {
        const index = waiters.indexOf(waiter);
        if (index >= 0) waiters.splice(index, 1);
        reject(new Error("timed out waiting for websocket frame"));
      }, timeout);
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

async function waitAck(client, requestId) {
  return client.waitFor((frame) => frame.type === "ack" && frame.payload.refId === requestId);
}

function runResult(text, reasoning) {
  return {
    finishReason: "stop",
    finalResponse: text,
    events: [
      {
        type: "assistant/message",
        data: {
          message: {
            role: "assistant",
            content: [
              { type: "reasoning", text: reasoning },
              { type: "text", text },
            ],
          },
        },
      },
    ],
  };
}

test("DeepSeek Harness engine routes Ask and group chat, history, thinking, errors, and admin status", { timeout: 60000 }, async (t) => {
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
  const adminEmail = `dsh-admin-${Date.now()}@example.com`;
  const memberEmail = `dsh-member-${Date.now()}@example.com`;
  const originalDshEnabled = process.env.DSH_ENABLED;
  let tempRoot = null;
  let engine = null;
  let httpServer = null;
  let client = null;

  try {
    tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "harness-dsh-acceptance-"));
    await query("INSERT INTO tenants (id, name) VALUES (?, ?)", [tenantId, "DSH Test"]);
    await query(
      "INSERT INTO users (id, tenant_id, email, password_hash, display_name, status, role) VALUES (?, ?, ?, ?, ?, 'active', 'admin')",
      [adminId, tenantId, adminEmail, await hashPassword(password), "DSH Admin"]
    );
    await query(
      "INSERT INTO users (id, tenant_id, email, password_hash, display_name, status, role) VALUES (?, ?, ?, ?, ?, 'active', 'member')",
      [memberId, tenantId, memberEmail, await hashPassword(password), "DSH Member"]
    );
    const draft = await policyModel.createDraft({
      id: uuid(),
      tenantId,
      document: { thinking: true },
      createdBy: adminId,
    });
    await policyModel.publish(draft.id, tenantId);

    const calls = [];
    const allRuns = [];
    const factory = async (options) => {
      const record = { options, runs: 0, prompts: [], closed: false };
      const harness = {
        options,
        start: async () => {},
        close: async () => {
          record.closed = true;
        },
        session() {
          return {
            run: async (prompt) => {
              record.runs += 1;
              record.prompts.push(prompt);
              allRuns.push({ prompt, options, record });
              if (prompt.includes("Current user message:\ntrigger chat failure")) {
                throw new Error("secret chat failure detail");
              }
              if (prompt.includes("Current user message:\ngroup fail question")) {
                throw new Error("secret group failure detail");
              }
              if (prompt.includes("Current user message:\nfirst question")) {
                return runResult("dsh answer one", "hidden reasoning");
              }
              if (prompt.includes("Current user message:\nsecond question")) {
                return runResult("dsh answer two", "hidden reasoning two");
              }
              if (prompt.includes("Current user message:\ngroup followup")) {
                return runResult("dsh group followup", "group hidden reasoning");
              }
              if (prompt.includes("Current user message:\ngroup question")) {
                return runResult("dsh group answer", "group hidden reasoning");
              }
              throw new Error("unexpected fake harness prompt");
            },
          };
        },
      };
      calls.push(record);
      return harness;
    };

    engine = dshEngine.createDshEngine({
      env: {
        DSH_ENABLED: "true",
        OLLAMA_NUM_CTX: "8192",
        OLLAMA_OPENAI_URL: "http://127.0.0.1:11434/v1",
        DSH_MODEL: "dsh-test-model",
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
    const originalPreflight = engine.preflight;
    let preflightCalls = 0;
    engine.preflight = (...args) => {
      preflightCalls += 1;
      return originalPreflight(...args);
    };
    process.env.DSH_ENABLED = "true";

    const { start } = require("../server");
    const started = await start(0);
    httpServer = started.httpServer;
    assert.equal(preflightCalls, 1);
    const port = httpServer.address().port;
    const base = `http://127.0.0.1:${port}`;
    const wsUrl = `ws://127.0.0.1:${port}/desktop`;

    const memberLogin = await request(base, "POST", "/auth/login", null, {
      email: memberEmail,
      password,
    });
    assert.equal(memberLogin.status, 200);
    const memberToken = memberLogin.json.accessToken;
    const adminLogin = await request(base, "POST", "/v1/admin/auth/login", null, {
      email: adminEmail,
      password,
    });
    assert.equal(adminLogin.status, 200);
    const adminToken = adminLogin.json.accessToken;

    client = openClient(`${wsUrl}?token=${encodeURIComponent(memberToken)}`);
    await client.opened;

    const attachmentRef = `dsh-att-${Date.now()}`;
    const attachmentBytes = Buffer.from("A".repeat(30000));
    let mark = client.frames.length;
    let requestId = client.send("attachment.upload", {
      ref: attachmentRef,
      name: "big.txt",
      mime: "text/plain",
      size: attachmentBytes.length,
      data: attachmentBytes.toString("base64"),
    });
    let ack = await waitAck(client, requestId);
    assert.equal(ack.payload.status, "accepted");

    const conversationId = uuid();
    mark = client.frames.length;
    requestId = client.send("user.message", {
      clientMsgId: "dsh-chat-1",
      conversationId,
      text: "first question",
      mode: "ask",
      attachments: [{ ref: attachmentRef }],
    });
    ack = await waitAck(client, requestId);
    assert.equal(ack.payload.status, "accepted");
    await client.waitFor(
      (frame) => frame.type === "agent.message.done" && frame.payload.conversationId === conversationId
    );
    const firstTurn = client.frames.slice(mark);
    const noticeIndex = firstTurn.findIndex(
      (frame) =>
        frame.type === "agent.message.delta" &&
        frame.payload.text.includes('Text from "big.txt" was truncated to fit the model context window.')
    );
    const thinkingIndex = firstTurn.findIndex((frame) => frame.type === "agent.thinking.delta");
    const answerIndex = firstTurn.findIndex(
      (frame) => frame.type === "agent.message.delta" && frame.payload.text === "dsh answer one"
    );
    assert.ok(noticeIndex >= 0);
    assert.ok(thinkingIndex > noticeIndex);
    assert.ok(answerIndex > thinkingIndex);
    assert.ok(
      firstTurn[noticeIndex].payload.text.includes(
        'Note: Text from "big.txt" was truncated to fit the model context window.'
      )
    );
    assert.equal(firstTurn[thinkingIndex].payload.text, "hidden reasoning");
    assert.equal(allRuns.length, 1);
    assert.equal(allRuns[0].options.provider, "ollama");
    assert.equal(allRuns[0].options.model, "dsh-test-model");
    assert.equal(allRuns[0].options.reasoningEffort, "medium");
    assert.equal(allRuns[0].options.maxTokens, 512);
    assert.ok(allRuns[0].prompt.includes("Current user message:\nfirst question"));
    assert.ok(allRuns[0].prompt.includes("Attached files (extracted text):"));

    const firstAssistants = await query(
      "SELECT text FROM messages WHERE conversation_id = ? AND role = 'assistant'",
      [conversationId]
    );
    assert.equal(firstAssistants.length, 1);
    assert.ok(
      firstAssistants[0].text.includes(
        'Note: Text from "big.txt" was truncated to fit the model context window.'
      )
    );
    assert.ok(firstAssistants[0].text.endsWith("dsh answer one"));
    assert.ok(!firstAssistants[0].text.includes("hidden reasoning"));

    mark = client.frames.length;
    requestId = client.send("user.message", {
      clientMsgId: "dsh-chat-2",
      conversationId,
      text: "second question",
      mode: "ask",
    });
    ack = await waitAck(client, requestId);
    assert.equal(ack.payload.status, "accepted");
    await client.waitFor(
      (frame) =>
        frame.type === "agent.message.done" &&
        frame.payload.conversationId === conversationId &&
        frame.payload.messageId !== firstTurn.find((item) => item.type === "agent.message.done")?.payload.messageId
    );
    const secondTurn = client.frames.slice(mark);
    assert.equal(
      secondTurn.some(
        (frame) =>
          frame.type === "agent.message.delta" &&
          (frame.payload.text.includes("Attachment text was truncated") ||
            frame.payload.text.includes("Earlier conversation history was omitted"))
      ),
      false
    );
    assert.equal(allRuns.length, 2);
    assert.equal(allRuns[1].record, allRuns[0].record);
    assert.ok(allRuns[1].prompt.includes("User: first question\n"));
    assert.ok(allRuns[1].prompt.includes("Assistant: "));
    assert.ok(allRuns[1].prompt.includes("dsh answer one"));
    assert.ok(allRuns[1].prompt.includes("Current user message:\nsecond question"));
    assert.equal(allRuns[1].prompt.split("second question").length - 1, 1);
    const secondAnswerIndex = secondTurn.findIndex(
      (frame) => frame.type === "agent.message.delta" && frame.payload.text === "dsh answer two"
    );
    assert.ok(secondAnswerIndex >= 0);
    assert.ok(
      secondTurn.findIndex((frame) => frame.type === "agent.thinking.delta") < secondAnswerIndex
    );
    const allAssistants = await query(
      "SELECT text FROM messages WHERE conversation_id = ? AND role = 'assistant'",
      [conversationId]
    );
    assert.equal(allAssistants.length, 2);
    assert.ok(allAssistants.some((row) => row.text === "dsh answer two"));

    const status = await request(
      base,
      "GET",
      `/v1/admin/tenants/${tenantId}/integration/dsh`,
      adminToken
    );
    assert.equal(status.status, 200);
    assert.equal(status.json.tenantId, tenantId);
    assert.equal(status.json.provider, "dsh");
    assert.equal(status.json.enabled, true);
    assert.equal(status.json.configured, true);
    assert.equal(status.json.status, "ready");
    assert.equal(status.json.node, process.versions.node);
    assert.equal(typeof status.json.dsh, "string");
    assert.ok(status.json.dsh.length > 0);
    assert.equal(status.json.model, "dsh-test-model");
    assert.equal(status.json.contextWindow, 8192);
    assert.equal(status.json.maxTokens, 512);
    assert.equal(status.json.processCount, 1);
    assert.equal(status.json.maxProcesses, 2);
    assert.equal(status.json.queued, 0);
    assert.equal(status.json.maxQueue, 8);
    assert.equal(status.json.lastError, null);

    const failureConversationId = uuid();
    mark = client.frames.length;
    requestId = client.send("user.message", {
      clientMsgId: "dsh-chat-fail",
      conversationId: failureConversationId,
      text: "trigger chat failure",
      mode: "ask",
    });
    ack = await waitAck(client, requestId);
    assert.equal(ack.payload.status, "accepted");
    await client.waitFor(
      (frame) =>
        frame.type === "agent.message.done" &&
        frame.payload.conversationId === failureConversationId
    );
    const failureTurn = client.frames.slice(mark);
    const errorFrame = failureTurn.find((frame) => frame.type === "error");
    assert.ok(errorFrame);
    assert.equal(errorFrame.payload.code, "dsh_runtime_failed");
    assert.equal(errorFrame.payload.message, "DeepSeek Harness runtime failed");
    assert.equal(errorFrame.payload.retryable, true);
    assert.equal(JSON.stringify(failureTurn).includes("secret chat failure detail"), false);

    const groupId = uuid();
    requestId = client.send("group.create", { groupId, name: "DSH Group" });
    ack = await waitAck(client, requestId);
    assert.equal(ack.payload.status, "accepted");

    mark = client.frames.length;
    requestId = client.send("group.message", {
      groupId,
      clientMsgId: "dsh-group-1",
      text: "group question",
      mode: "ask",
    });
    ack = await waitAck(client, requestId);
    assert.equal(ack.payload.status, "accepted");
    const groupDone = await client.waitFor(
      (frame) => frame.type === "group.message.done" && frame.payload.groupId === groupId
    );
    const groupTurn = client.frames.slice(mark);
    assert.equal(groupDone.payload.text, "dsh group answer");
    assert.ok(
      groupTurn.some(
        (frame) =>
          frame.type === "group.message.delta" && frame.payload.text === "dsh group answer"
      )
    );
    assert.equal(
      groupTurn.some((frame) => JSON.stringify(frame.payload).includes("group hidden reasoning")),
      false
    );
    const groupAssistantOne = await query(
      "SELECT text FROM group_messages WHERE tenant_id = ? AND group_id = ? AND role = 'assistant'",
      [tenantId, groupId]
    );
    assert.equal(groupAssistantOne.length, 1);
    assert.equal(groupAssistantOne[0].text, "dsh group answer");

    mark = client.frames.length;
    requestId = client.send("group.message", {
      groupId,
      clientMsgId: "dsh-group-2",
      text: "group followup",
      mode: "ask",
    });
    ack = await waitAck(client, requestId);
    assert.equal(ack.payload.status, "accepted");
    const groupFollowupDone = await client.waitFor(
      (frame) =>
        frame.type === "group.message.done" &&
        frame.payload.groupId === groupId &&
        frame.payload.messageId !== groupDone.payload.messageId
    );
    assert.equal(groupFollowupDone.payload.text, "dsh group followup");
    const lastRun = allRuns[allRuns.length - 1];
    assert.ok(lastRun.prompt.includes("User: group question\n"));
    assert.ok(lastRun.prompt.includes("Assistant: dsh group answer\n"));
    assert.ok(lastRun.prompt.includes("Current user message:\ngroup followup"));
    assert.equal(lastRun.options.reasoningEffort, "medium");

    mark = client.frames.length;
    requestId = client.send("group.message", {
      groupId,
      clientMsgId: "dsh-group-fail",
      text: "group fail question",
      mode: "ask",
    });
    ack = await waitAck(client, requestId);
    assert.equal(ack.payload.status, "accepted");
    await client.waitFor(
      (frame) =>
        frame.type === "group.message.done" &&
        frame.payload.groupId === groupId &&
        frame.payload.messageId !== groupDone.payload.messageId &&
        frame.payload.messageId !== groupFollowupDone.payload.messageId
    );
    const groupFailure = client.frames.slice(mark);
    const groupError = groupFailure.find((frame) => frame.type === "error");
    assert.ok(groupError);
    assert.equal(groupError.payload.code, "dsh_runtime_failed");
    assert.equal(groupError.payload.message, "DeepSeek Harness runtime failed");
    assert.equal(groupError.payload.retryable, true);
    assert.equal(JSON.stringify(groupFailure).includes("secret group failure detail"), false);

    const recentConversationId = uuid();
    await query("INSERT INTO conversations (id, user_id, title) VALUES (?, ?, ?)", [
      recentConversationId,
      memberId,
      "Recent history",
    ]);
    const baseSec = Math.floor(Date.now() / 1000) - 10000;
    const messageRows = [];
    const groupMessageRows = [];
    const recentGroupId = uuid();
    await groupModel.create({
      id: recentGroupId,
      tenantId,
      name: "Recent DSH History Group",
      hostUserId: memberId,
    });
    for (let index = 1; index <= 505; index += 1) {
      const createdAt = new Date((baseSec + index) * 1000);
      messageRows.push([
        uuid(),
        recentConversationId,
        index % 2 ? "user" : "assistant",
        `history ${index}`,
        memberId,
        createdAt,
      ]);
      groupMessageRows.push([
        uuid(),
        tenantId,
        recentGroupId,
        memberId,
        index % 2 ? "user" : "assistant",
        `group history ${index}`,
        createdAt,
      ]);
    }
    await query(
      "INSERT INTO messages (id, conversation_id, role, text, sender_id, created_at) VALUES ?",
      [messageRows]
    );
    await query(
      "INSERT INTO group_messages (id, tenant_id, group_id, sender_id, role, text, created_at) VALUES ?",
      [groupMessageRows]
    );
    const recentMessages = await chatModel.listRecentMessages(
      recentConversationId,
      memberId,
      500
    );
    assert.equal(recentMessages.length, 500);
    assert.equal(recentMessages[0].text, "history 6");
    assert.equal(recentMessages[499].text, "history 505");
    const recentGroupMessages = await groupModel.listRecentMessages(
      tenantId,
      recentGroupId,
      500
    );
    assert.equal(recentGroupMessages.length, 500);
    assert.equal(recentGroupMessages[0].text, "group history 6");
    assert.equal(recentGroupMessages[499].text, "group history 505");
  } finally {
    if (client) {
      try {
        client.ws.close();
      } catch {
      }
      await Promise.race([client.closed, delay(1000)]);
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
