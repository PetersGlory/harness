const test = require("node:test");
const assert = require("node:assert");
const http = require("http");
const { WebSocket } = require("ws");

require("dotenv").config();

const { pool, query } = require("../utils/db");
const { hashPassword, uuid } = require("../utils/security");
const { migrate } = require("../db/migrate");

function collector(ws) {
  const frames = [];
  const waiters = [];

  ws.on("message", (data) => {
    const frame = JSON.parse(data.toString());
    frames.push(frame);
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      if (waiters[i].predicate(frame)) {
        const waiter = waiters.splice(i, 1)[0];
        waiter.resolve(frame);
      }
    }
  });

  return {
    frames,
    waitFor(predicate, timeoutMs = 10000) {
      const existing = frames.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("frame timeout")), timeoutMs);
        waiters.push({
          predicate,
          resolve: (frame) => {
            clearTimeout(timer);
            resolve(frame);
          },
        });
      });
    },
  };
}

function openSocket(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
}

function sendFrame(ws, type, payload) {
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

async function post(base, route, body) {
  const res = await fetch(`${base}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

test("backend fixes: settings, memory, modes, attachments, Act, resume, reasoning", { timeout: 60000 }, async (t) => {
  try {
    await pool.query("SELECT 1");
  } catch {
    t.skip("MySQL is not reachable; set DB_* in .env and run npm run migrate");
    return;
  }

  await migrate({ closePool: false });

  const tenantId = uuid();
  const userId = uuid();
  const email = `fixes-${Date.now()}@example.com`;
  const password = "Password123!";
  const modeId = uuid();
  const disabledModeId = uuid();

  await query("INSERT INTO tenants (id, name) VALUES (?, ?)", [tenantId, "Fixes Test"]);
  await query(
    "INSERT INTO users (id, tenant_id, email, password_hash, display_name, status, role) VALUES (?, ?, ?, ?, ?, 'active', 'member')",
    [userId, tenantId, email, await hashPassword(password), "Fixes User"]
  );
  await query(
    "INSERT INTO modes (id, tenant_id, name, description, triggers_json, instructions, enabled) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [modeId, tenantId, "Review", "Review things", JSON.stringify(["review"]), "MODE_SECRET_INSTRUCTION", 1]
  );
  await query(
    "INSERT INTO modes (id, tenant_id, name, description, triggers_json, instructions, enabled) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [disabledModeId, tenantId, "Disabled", "Disabled mode", JSON.stringify([]), "DISABLED_SECRET_INSTRUCTION", 0]
  );
  await query(
    "INSERT INTO policies (id, tenant_id, version, document_json, status) VALUES (?, ?, 1, ?, 'published')",
    [
      uuid(),
      tenantId,
      JSON.stringify({ tools: { allow: ["system.info"] }, settings: { lockedFields: ["tone"] } }),
    ]
  );

  const requests = [];
  const mockOllama = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      let parsed = {};
      try {
        parsed = JSON.parse(body);
      } catch {
        parsed = {};
      }
      requests.push(parsed);

      if (Array.isArray(parsed.tools) && parsed.tools.length) {
        const userMessage = [...(parsed.messages || [])]
          .reverse()
          .find((m) => m.role === "user")?.content || "";
        const content = parsed.messages?.find((m) => m.role === "system")?.content || "";
        res.writeHead(200, { "Content-Type": "application/json" });
        if (userMessage.includes("check my system info")) {
          res.end(
            JSON.stringify({
              message: {
                content: content.includes("MODE_SECRET_INSTRUCTION") ? "mode-used" : "",
                tool_calls: [{ function: { name: "system.info", arguments: {} } }],
              },
              done: true,
            })
          );
        } else {
          res.end(
            JSON.stringify({
              message: { content: "I can only help with the available actions." },
              done: true,
            })
          );
        }
        return;
      }

      if (!parsed.stream) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ message: { content: "Visible answer" }, done: true }));
        return;
      }

      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      res.write(JSON.stringify({ message: { thinking: "native reasoning " } }) + "\n");
      res.write(JSON.stringify({ message: { content: "Visible " } }) + "\n");
      res.write(JSON.stringify({ message: { content: "answer" }, done: true }) + "\n");
      res.end();
    });
  });
  await new Promise((resolve) => mockOllama.listen(0, "127.0.0.1", resolve));
  process.env.OLLAMA_API_URL = `http://127.0.0.1:${mockOllama.address().port}/api/chat`;
  process.env.OLLAMA_THINK = "true";
  process.env.ATTACHMENT_MAX_BYTES = "1024";

  const { start } = require("../server");
  const { httpServer } = await start(0);
  const port = httpServer.address().port;
  const base = `http://127.0.0.1:${port}`;

  let ws;
  let ws2;
  try {
    const login = await post(base, "/auth/login", { email, password });
    assert.strictEqual(login.status, 200);
    const token = login.json.accessToken;

    ws = await openSocket(`ws://127.0.0.1:${port}/desktop?token=${token}`);
    const c = collector(ws);
    await c.waitFor((f) => f.type === "settings.updated" && f.payload.version === 0);
    const initialSettings = c.frames.find(
      (f) => f.type === "settings.updated" && f.payload.version === 0
    );
    assert.strictEqual(initialSettings.payload.agentName, "Assistant");
    assert.strictEqual(initialSettings.payload.tone, "balanced");
    assert.strictEqual(initialSettings.payload.theme, "system");

    const invalidTone = sendFrame(ws, "settings.update", { tone: "nonsense", baseVersion: 0 });
    const invalidAck = await c.waitFor(
      (f) => f.type === "ack" && f.payload.refId === invalidTone
    );
    assert.strictEqual(invalidAck.payload.status, "rejected");
    assert.strictEqual(invalidAck.payload.detail, "invalid:tone");

    const lockedTone = sendFrame(ws, "settings.update", { tone: "warm", baseVersion: 0 });
    const lockedAck = await c.waitFor(
      (f) => f.type === "ack" && f.payload.refId === lockedTone
    );
    assert.strictEqual(lockedAck.payload.detail, "policy_locked");

    const setName = sendFrame(ws, "settings.update", { agentName: "Nova", baseVersion: 0 });
    const setNameAck = await c.waitFor(
      (f) => f.type === "ack" && f.payload.refId === setName
    );
    assert.strictEqual(setNameAck.payload.status, "accepted");
    const saved = await c.waitFor(
      (f) => f.type === "settings.updated" && f.payload.version === 1
    );
    assert.strictEqual(saved.payload.agentName, "Nova");

    const stale = sendFrame(ws, "settings.update", { agentName: "Stale", baseVersion: 0 });
    const staleAck = await c.waitFor(
      (f) => f.type === "ack" && f.payload.refId === stale && f.payload.status === "rejected"
    );
    assert.strictEqual(staleAck.payload.detail, "version_conflict");
    const conflictState = await c.waitFor(
      (f) =>
        f.type === "settings.updated" &&
        f.payload.version === 1 &&
        f.payload.agentName === "Nova" &&
        f.seq > saved.seq
    );
    assert.ok(conflictState);

    const missingManifest = sendFrame(ws, "memory.read", {
      file: "documents/manifest.json",
      requestId: uuid(),
    });
    const missingAck = await c.waitFor(
      (f) => f.type === "ack" && f.payload.refId === missingManifest
    );
    assert.strictEqual(missingAck.payload.status, "rejected");
    assert.strictEqual(missingAck.payload.detail, "not_found");

    const memoryMd = sendFrame(ws, "memory.read", { file: "memory.md", requestId: uuid() });
    const memoryMdAck = await c.waitFor(
      (f) => f.type === "ack" && f.payload.refId === memoryMd
    );
    assert.strictEqual(memoryMdAck.payload.status, "rejected");
    assert.strictEqual(memoryMdAck.payload.detail, "not_found");
    assert.ok(!c.frames.some((f) => f.type === "memory.state" && f.payload.file === "memory.md" && f.payload.version === 0));

    const voiceReq = sendFrame(ws, "voice.session.start", { sessionId: "s1", mode: "tap" });
    const voiceAck = await c.waitFor((f) => f.type === "ack" && f.payload.refId === voiceReq);
    assert.strictEqual(voiceAck.payload.status, "rejected");
    assert.strictEqual(voiceAck.payload.detail, "not_implemented");
    const unknownAnalyserReq = sendFrame(ws, "analyser.unknown", {});
    const unknownAnalyserAck = await c.waitFor(
      (f) => f.type === "ack" && f.payload.refId === unknownAnalyserReq
    );
    assert.strictEqual(unknownAnalyserAck.payload.detail, "not_implemented");
    assert.ok(!c.frames.some((f) => f.type === "error"));

    const unknownConvId = uuid();
    const openUnknown = sendFrame(ws, "conversation.open", {
      conversationId: unknownConvId,
      requestId: uuid(),
    });
    const openUnknownAck = await c.waitFor(
      (f) => f.type === "ack" && f.payload.refId === openUnknown
    );
    assert.strictEqual(openUnknownAck.payload.status, "accepted");
    const unknownTranscript = await c.waitFor(
      (f) => f.type === "conversation.transcript" && f.payload.conversationId === unknownConvId
    );
    assert.deepStrictEqual(unknownTranscript.payload.messages, []);

    const uploadText = sendFrame(ws, "attachment.upload", {
      ref: "fix-txt",
      name: "notes.txt",
      mime: "text/plain",
      data: Buffer.from("hello from attached file").toString("base64"),
    });
    const textAck = await c.waitFor((f) => f.type === "ack" && f.payload.refId === uploadText);
    assert.strictEqual(textAck.payload.status, "accepted");

    const uploadImage = sendFrame(ws, "attachment.upload", {
      ref: "fix-img",
      name: "picture.png",
      mime: "image/png",
      data: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64"),
    });
    const imageAck = await c.waitFor((f) => f.type === "ack" && f.payload.refId === uploadImage);
    assert.strictEqual(imageAck.payload.status, "accepted");

    const uploadBig = sendFrame(ws, "attachment.upload", {
      ref: "fix-big",
      name: "big.bin",
      size: 1025,
      data: Buffer.alloc(1025).toString("base64"),
    });
    const bigAck = await c.waitFor((f) => f.type === "ack" && f.payload.refId === uploadBig);
    assert.strictEqual(bigAck.payload.status, "rejected");
    assert.strictEqual(bigAck.payload.detail, "too_large");

    const askConvId = uuid();
    requests.length = 0;
    const ask = sendFrame(ws, "user.message", {
      clientMsgId: "fix-ask-1",
      conversationId: askConvId,
      text: "Summarize these attachments",
      mode: "ask",
      attachments: [{ ref: "fix-txt" }, { ref: "fix-img" }],
      skillIds: [modeId, disabledModeId],
    });
    const askAck = await c.waitFor((f) => f.type === "ack" && f.payload.refId === ask);
    assert.strictEqual(askAck.payload.status, "accepted");
    const askDone = await c.waitFor(
      (f) => f.type === "agent.message.done" && f.payload.conversationId === askConvId
    );
    const thinking = c.frames.filter(
      (f) => f.type === "agent.thinking.delta" && f.payload.conversationId === askConvId
    );
    assert.ok(thinking.some((f) => f.payload.text.includes("native reasoning")));
    const visible = c.frames
      .filter((f) => f.type === "agent.message.delta" && f.payload.conversationId === askConvId)
      .map((f) => f.payload.text)
      .join("");
    assert.ok(visible.includes("Visible answer"));
    assert.ok(!visible.includes("native reasoning"));
    assert.ok(visible.includes("picture.png"));
    assert.ok(visible.includes("cannot be read yet"));
    const streamRequest = requests.find(
      (r) => r.stream === true && (r.messages || []).some((m) => m.role === "user" && m.content.includes("Summarize"))
    );
    assert.ok(streamRequest);
    const streamSystem = streamRequest.messages.find((m) => m.role === "system")?.content || "";
    assert.ok(streamSystem.includes("MODE_SECRET_INSTRUCTION"));
    assert.ok(!streamSystem.includes("DISABLED_SECRET_INSTRUCTION"));
    const streamUser = streamRequest.messages.find((m) => m.role === "user")?.content || "";
    assert.ok(streamUser.includes("hello from attached file"));

    const historyReq = sendFrame(ws, "conversation.open", {
      conversationId: askConvId,
      requestId: uuid(),
    });
    const historyAck = await c.waitFor((f) => f.type === "ack" && f.payload.refId === historyReq);
    assert.strictEqual(historyAck.payload.status, "accepted");
    const transcript = await c.waitFor(
      (f) => f.type === "conversation.transcript" && f.payload.conversationId === askConvId
    );
    assert.strictEqual(transcript.payload.messages.length, 2);
    const userTurn = transcript.payload.messages.find((m) => m.role === "user");
    const assistantTurn = transcript.payload.messages.find((m) => m.role === "assistant");
    assert.strictEqual(userTurn.attachments.length, 2);
    assert.strictEqual(assistantTurn.text, visible);
    assert.ok(!assistantTurn.text.includes("native reasoning"));
    const [thinkingRows] = await pool.query(
      "SELECT COUNT(*) AS count FROM gateway_events WHERE user_id = ? AND type = 'agent.thinking.delta'",
      [userId]
    );
    assert.strictEqual(Number(thinkingRows[0].count), 0);

    const actConvId = uuid();
    const act = sendFrame(ws, "user.message", {
      clientMsgId: "fix-act-1",
      conversationId: actConvId,
      text: "check my system info",
      mode: "act",
      skillIds: [modeId],
    });
    const actAck = await c.waitFor((f) => f.type === "ack" && f.payload.refId === act);
    assert.strictEqual(actAck.payload.status, "accepted");
    const actPlanning = await c.waitFor(
      (f) =>
        f.type === "task.status" &&
        f.payload.status === "planning" &&
        c.frames.find((x) => x.type === "ack" && x.payload.refId === act)
    );
    const actTaskId = actPlanning.payload.taskId;
    const actDone = await c.waitFor(
      (f) =>
        f.type === "task.status" &&
        f.payload.taskId === actTaskId &&
        f.payload.status === "completed"
    );
    assert.strictEqual(actDone.payload.status, "completed");
    const toolStarted = await c.waitFor(
      (f) =>
        f.type === "tool.call" &&
        f.payload.taskId === actTaskId &&
        f.payload.tool === "system.info" &&
        f.payload.phase === "started"
    );
    assert.ok(toolStarted);
    await c.waitFor(
      (f) => f.type === "agent.message.done" && f.payload.conversationId === actConvId
    );
    const toolRequest = requests.find(
      (r) => Array.isArray(r.tools) && r.tools.length && r.stream === false
    );
    assert.ok(toolRequest);
    assert.ok(toolRequest.messages.some((m) => m.role === "system" && m.content.includes("MODE_SECRET_INSTRUCTION")));

    const fallbackConvId = uuid();
    const fallback = sendFrame(ws, "user.message", {
      clientMsgId: "fix-act-2",
      conversationId: fallbackConvId,
      text: "tell me a joke",
      mode: "act",
    });
    const fallbackAck = await c.waitFor(
      (f) => f.type === "ack" && f.payload.refId === fallback
    );
    assert.strictEqual(fallbackAck.payload.status, "accepted");
    const fallbackPlanning = await c.waitFor(
      (f) =>
        f.type === "task.status" &&
        f.payload.status === "planning" &&
        f.payload.title === "tell me a joke"
    );
    const fallbackDone = await c.waitFor(
      (f) =>
        f.type === "task.status" &&
        f.payload.taskId === fallbackPlanning.payload.taskId &&
        f.payload.status === "completed"
    );
    assert.strictEqual(fallbackDone.payload.detail, "I can only help with the available actions.");
    await c.waitFor(
      (f) => f.type === "agent.message.done" && f.payload.conversationId === fallbackConvId
    );
    const [fallbackAssistant] = await pool.query(
      "SELECT m.text FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.id = ? AND m.role = 'assistant' LIMIT 1",
      [fallbackConvId]
    );
    assert.strictEqual(fallbackAssistant[0].text, "I can only help with the available actions.");

    for (let batchStart = 0; batchStart < 510; batchStart += 100) {
      const rowsInBatch = Math.min(100, 510 - batchStart);
      const placeholders = [];
      const params = [];
      for (let i = 0; i < rowsInBatch; i += 1) {
        placeholders.push("(?, ?, ?, ?, ?)");
        params.push(
          userId,
          uuid(),
          "test.replay",
          JSON.stringify({ index: batchStart + i }),
          Date.now()
        );
      }
      await query(
        `INSERT INTO gateway_events (user_id, envelope_id, type, payload_json, ts) VALUES ${placeholders.join(", ")}`,
        params
      );
    }

    ws2 = await openSocket(`ws://127.0.0.1:${port}/desktop?token=${token}`);
    const c2 = collector(ws2);
    const resumeReq = sendFrame(ws2, "session.resume", { lastSeq: 0 });
    const resumeAck = await c2.waitFor((f) => f.type === "ack" && f.payload.refId === resumeReq, 20000);
    assert.strictEqual(resumeAck.payload.status, "accepted");
    const replayed = c2.frames.filter((f) => f.type === "test.replay");
    assert.strictEqual(replayed.length, 510);
    for (let i = 1; i < replayed.length; i += 1) {
      assert.ok(replayed[i].seq > replayed[i - 1].seq);
    }
    assert.strictEqual(resumeAck.seq > replayed[replayed.length - 1].seq, true);
  } finally {
    try {
      if (ws) ws.close();
      if (ws2) ws2.close();
    } catch {
      // already closed
    }
    const closed = new Promise((resolve) => httpServer.close(resolve));
    httpServer.closeAllConnections?.();
    await closed;
    await new Promise((resolve) => mockOllama.close(resolve));
    await query("DELETE FROM tenants WHERE id = ?", [tenantId]);
    await pool.end();
  }
});
