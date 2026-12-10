const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const path = require("path");
const { WebSocket } = require("ws");

require("dotenv").config();

process.env.ROUTINE_POLL_MS = process.env.ROUTINE_POLL_MS || "3600000";

const { pool, query } = require("../utils/db");
const { hashPassword, uuid } = require("../utils/security");
const scheduler = require("../services/routineScheduler");

const EMPTY_SHA256 = crypto.createHash("sha256").update("").digest("hex");

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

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
    waitFor(predicate, timeoutMs = 8000) {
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

function closeSocket(ws) {
  if (!ws) return Promise.resolve();
  return new Promise((resolve) => {
    if (ws.readyState === WebSocket.CLOSED) return resolve();
    ws.once("close", resolve);
    ws.close();
  });
}

async function post(base, route, body, headers = {}) {
  const res = await fetch(`${base}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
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

function send(ws, type, payload) {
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

async function bootstrapSchema() {
  const dir = path.join(__dirname, "..", "db", "migrations");
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
  for (const file of files) {
    const sql = fs.readFileSync(path.join(dir, file), "utf8");
    const statements = sql
      .split(/;\s*(?:\r?\n|$)/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const statement of statements) await query(statement);
  }
}

test("phase 2 acceptance", { timeout: 60000 }, async (t) => {
  try {
    await pool.query("SELECT 1");
  } catch {
    t.skip("MySQL is not reachable; set DB_* in .env and run npm run migrate");
    return;
  }

  await bootstrapSchema();

  const tenantId = uuid();
  const userId = uuid();
  const email = `phase2-${Date.now()}@example.com`;
  const password = "Password123!";

  await query("INSERT INTO tenants (id, name) VALUES (?, ?)", [tenantId, "Phase 2 Test"]);
  await query(
    "INSERT INTO users (id, tenant_id, email, password_hash, display_name, role) VALUES (?, ?, ?, ?, ?, ?)",
    [userId, tenantId, email, await hashPassword(password), "Phase 2", "member"]
  );

  const modeId = uuid();
  await query(
    "INSERT INTO modes (id, tenant_id, name, description, triggers_json) VALUES (?, ?, ?, ?, ?)",
    [modeId, tenantId, "Research", "Look things up", JSON.stringify(["research"])]
  );

  const mockOllama = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/x-ndjson" });
    res.write(JSON.stringify({ message: { content: "Hello " } }) + "\n");
    res.write(JSON.stringify({ message: { content: "world" }, done: true }) + "\n");
    res.end();
  });
  await new Promise((resolve) => mockOllama.listen(0, "127.0.0.1", resolve));
  process.env.OLLAMA_API_URL = `http://127.0.0.1:${mockOllama.address().port}/api/chat`;

  const { start } = require("../server");
  const { httpServer } = await start(0);
  const port = httpServer.address().port;
  const base = `http://127.0.0.1:${port}`;

  let ws1;
  let ws2;
  let ws3;

  try {
    const authorized = await post(base, "/auth/authorize", {
      email,
      password,
      redirectUri: "com.companion.desktop://auth/callback",
    });
    assert.strictEqual(authorized.status, 200);

    const tokenRes = await post(base, "/auth/token", { code: authorized.json.code });
    assert.strictEqual(tokenRes.status, 200);
    const accessToken = tokenRes.json.accessToken;

    ws1 = await openSocket(`ws://127.0.0.1:${port}/desktop?token=${accessToken}`);
    ws2 = await openSocket(`ws://127.0.0.1:${port}/desktop?token=${accessToken}`);
    const c1 = collector(ws1);
    const c2 = collector(ws2);

    // settings sync across two devices
    send(ws1, "settings.update", { agentName: "Nova", baseVersion: 0 });
    const updated1 = await c1.waitFor(
      (f) => f.type === "settings.updated" && f.payload.version === 1
    );
    const updated2 = await c2.waitFor(
      (f) => f.type === "settings.updated" && f.payload.version === 1
    );
    assert.strictEqual(updated1.payload.agentName, "Nova");
    assert.strictEqual(updated2.payload.agentName, "Nova");

    // stale settings version is rejected as a conflict
    send(ws2, "settings.update", { tone: "warm", baseVersion: 0 });
    const conflictAck = await c2.waitFor(
      (f) =>
        f.type === "ack" &&
        f.payload.status === "rejected" &&
        f.payload.detail === "conflict"
    );
    assert.ok(conflictAck);

    // memory read of a missing file is lazily empty
    send(ws1, "memory.read", { file: "memory.md", requestId: uuid() });
    const emptyMemory = await c1.waitFor(
      (f) =>
        f.type === "memory.state" &&
        f.payload.file === "memory.md" &&
        f.payload.version === 0
    );
    assert.strictEqual(emptyMemory.payload.content, "");
    assert.strictEqual(emptyMemory.payload.sha256, EMPTY_SHA256);

    // memory save syncs across devices
    send(ws1, "memory.save", {
      file: "memory.md",
      content: "hello",
      baseSha256: EMPTY_SHA256,
      requestId: uuid(),
    });
    const mem1 = await c1.waitFor(
      (f) =>
        f.type === "memory.state" &&
        f.payload.file === "memory.md" &&
        f.payload.version === 1
    );
    const mem2 = await c2.waitFor(
      (f) =>
        f.type === "memory.state" &&
        f.payload.file === "memory.md" &&
        f.payload.version === 1
    );
    assert.strictEqual(mem1.payload.content, "hello");
    assert.strictEqual(mem2.payload.sha256, sha256("hello"));

    // stale base hash is rejected as a conflict
    send(ws1, "memory.save", {
      file: "memory.md",
      content: "other",
      baseSha256: EMPTY_SHA256,
      requestId: uuid(),
    });
    const memConflict = await c1.waitFor(
      (f) =>
        f.type === "ack" &&
        f.payload.status === "rejected" &&
        f.payload.detail === "conflict"
    );
    assert.ok(memConflict);

    // correct base hash advances the version
    send(ws1, "memory.save", {
      file: "memory.md",
      content: "hello world",
      baseSha256: sha256("hello"),
      requestId: uuid(),
    });
    const mem3 = await c1.waitFor(
      (f) =>
        f.type === "memory.state" &&
        f.payload.file === "memory.md" &&
        f.payload.version === 2
    );
    assert.strictEqual(mem3.payload.content, "hello world");

    // modes are tenant scoped
    send(ws1, "mode.list", { requestId: uuid() });
    const modeState = await c1.waitFor(
      (f) => f.type === "mode.state" && f.payload.modes.length > 0
    );
    assert.strictEqual(modeState.payload.modes[0].name, "Research");

    // online routine fire executes the prompt through the LLM
    const routineId = uuid();
    await query(
      "INSERT INTO routines (id, user_id, name, interval_ms, prompt, paused, next_run_at) VALUES (?, ?, ?, ?, ?, 0, ?)",
      [routineId, userId, "Greeting", 60000, "say hi", Date.now() - 1000]
    );
    await scheduler.tick(Date.now());
    const routineDone = await c1.waitFor((f) => f.type === "agent.message.done");
    assert.ok(routineDone.payload.conversationId);
    const deltas = c1.frames
      .filter(
        (f) =>
          f.type === "agent.message.delta" &&
          f.payload.conversationId === routineDone.payload.conversationId
      )
      .map((f) => f.payload.text)
      .join("");
    assert.strictEqual(deltas, "Hello world");
    const [routineRun] = await query(
      "SELECT status FROM routine_runs WHERE routine_id = ? ORDER BY scheduled_for DESC LIMIT 1",
      [routineId]
    );
    assert.strictEqual(routineRun.status, "done");

    // offline routine becomes a missed run
    await closeSocket(ws1);
    await closeSocket(ws2);
    ws1 = null;
    ws2 = null;

    const missedRoutineId = uuid();
    const missedScheduledFor = Date.now() - 5000;
    await query(
      "INSERT INTO routines (id, user_id, name, interval_ms, prompt, paused, next_run_at) VALUES (?, ?, ?, ?, ?, 0, ?)",
      [missedRoutineId, userId, "Offline", 60000, "say hi", missedScheduledFor]
    );
    await scheduler.tick(Date.now());

    const [missedRun] = await query(
      "SELECT id, status FROM routine_runs WHERE routine_id = ? LIMIT 1",
      [missedRoutineId]
    );
    assert.strictEqual(missedRun.status, "missed");

    ws3 = await openSocket(`ws://127.0.0.1:${port}/desktop?token=${accessToken}`);
    const c3 = collector(ws3);
    send(ws3, "routine.list", { requestId: uuid() });
    const listed = await c3.waitFor(
      (f) =>
        f.type === "routine.state" &&
        f.payload.missed.some((m) => m.routineId === missedRoutineId)
    );
    assert.strictEqual(listed.payload.missed.length, 1);

    send(ws3, "routine.run_now", {
      routineId: missedRoutineId,
      missedRunId: missedRun.id,
    });
    const runNowDone = await c3.waitFor((f) => f.type === "agent.message.done");
    assert.ok(runNowDone.payload.conversationId);
    const clearedState = await c3.waitFor(
      (f) => f.type === "routine.state" && f.payload.missed.length === 0
    );
    assert.ok(clearedState);

    const [resolvedRun] = await query(
      "SELECT status FROM routine_runs WHERE id = ? LIMIT 1",
      [missedRun.id]
    );
    assert.strictEqual(resolvedRun.status, "done");
  } finally {
    await closeSocket(ws1);
    await closeSocket(ws2);
    await closeSocket(ws3);
    scheduler.stop();
    const closed = new Promise((resolve) => httpServer.close(resolve));
    httpServer.closeAllConnections?.();
    await closed;
    await new Promise((resolve) => mockOllama.close(resolve));
    await query("DELETE FROM tenants WHERE id = ?", [tenantId]);
    await pool.end();
  }
});
