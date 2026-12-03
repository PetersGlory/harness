const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const http = require("http");
const path = require("path");
const { WebSocket } = require("ws");

require("dotenv").config();

const { pool, query } = require("../utils/db");
const { hashPassword, uuid } = require("../utils/security");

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

async function bootstrapSchema() {
  const sql = fs.readFileSync(
    path.join(__dirname, "..", "db", "migrations", "001_init.sql"),
    "utf8"
  );
  const statements = sql
    .split(/;\s*(?:\r?\n|$)/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const statement of statements) await query(statement);
  await query(
    "CREATE TABLE IF NOT EXISTS schema_migrations (name VARCHAR(255) PRIMARY KEY, applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)"
  );
}

test("server wiring and 4401 rejection", { timeout: 15000 }, async () => {
  const { start } = require("../server");
  const { httpServer } = await start(0);
  const port = httpServer.address().port;

  try {
    const health = await fetch(`http://127.0.0.1:${port}/health`);
    assert.strictEqual(health.status, 200);

    const code = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/desktop?token=invalid`);
      ws.once("close", (closeCode) => resolve(closeCode));
      ws.once("error", () => {});
      setTimeout(() => reject(new Error("close timeout")), 5000);
    });
    assert.strictEqual(code, 4401);
  } finally {
    const closed = new Promise((resolve) => httpServer.close(resolve));
    httpServer.closeAllConnections?.();
    await closed;
  }
});

test("phase 1 acceptance", { timeout: 40000 }, async (t) => {
  try {
    await pool.query("SELECT 1");
  } catch {
    t.skip("MySQL is not reachable; set DB_* in .env and run npm run migrate");
    return;
  }

  await bootstrapSchema();

  const tenantId = uuid();
  const userId = uuid();
  const email = `phase1-${Date.now()}@example.com`;
  const password = "Password123!";

  await query("INSERT INTO tenants (id, name) VALUES (?, ?)", [tenantId, "Phase 1 Test"]);
  await query(
    "INSERT INTO users (id, tenant_id, email, password_hash, display_name, role) VALUES (?, ?, ?, ?, ?, ?)",
    [userId, tenantId, email, await hashPassword(password), "Phase 1", "member"]
  );

  const adminEmail = `phase1-admin-${Date.now()}@example.com`;
  await query(
    "INSERT INTO users (id, tenant_id, email, password_hash, display_name, role) VALUES (?, ?, ?, ?, ?, ?)",
    [uuid(), tenantId, adminEmail, await hashPassword(password), "Phase 1 Admin", "admin"]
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

  let ws;
  let ws2;

  try {
    const authorized = await post(base, "/auth/authorize", {
      email,
      password,
      redirectUri: "com.companion.desktop://auth/callback",
    });
    assert.strictEqual(authorized.status, 200);
    assert.ok(authorized.json.code);

    const tokenRes = await post(base, "/auth/token", { code: authorized.json.code });
    assert.strictEqual(tokenRes.status, 200);
    const pair = tokenRes.json;
    assert.ok(pair.accessToken && pair.refreshToken);

    ws = await openSocket(`ws://127.0.0.1:${port}/desktop?token=${pair.accessToken}`);
    const c1 = collector(ws);

    const conversationId = uuid();
    const clientMsgId = uuid();
    ws.send(
      JSON.stringify({
        v: "1",
        channel: "desktop",
        id: uuid(),
        seq: 0,
        ts: Date.now(),
        type: "user.message",
        payload: {
          clientMsgId,
          conversationId,
          text: "hi",
          mode: "ask",
          attachments: [],
          skillIds: [],
        },
        signature: "",
      })
    );

    const done = await c1.waitFor((f) => f.type === "agent.message.done");
    assert.strictEqual(done.payload.conversationId, conversationId);
    const deltas = c1.frames
      .filter((f) => f.type === "agent.message.delta")
      .map((f) => f.payload.text)
      .join("");
    assert.strictEqual(deltas, "Hello world");

    const lastSeq = done.seq;
    ws.close();
    await new Promise((resolve) => ws.once("close", resolve));

    ws2 = await openSocket(`ws://127.0.0.1:${port}/desktop?token=${pair.accessToken}`);
    const c2 = collector(ws2);
    ws2.send(
      JSON.stringify({
        v: "1",
        channel: "desktop",
        id: uuid(),
        seq: 0,
        ts: Date.now(),
        type: "session.resume",
        payload: { lastSeq: lastSeq - 1 },
        signature: "",
      })
    );

    const replayed = await c2.waitFor(
      (f) => f.type === "agent.message.done" && f.seq === lastSeq
    );
    assert.strictEqual(replayed.payload.conversationId, conversationId);

    const logout = await post(base, "/auth/logout", {
      refreshToken: pair.refreshToken,
    });
    assert.strictEqual(logout.status, 200);

    const refreshed = await post(base, "/auth/refresh", {
      refreshToken: pair.refreshToken,
    });
    assert.strictEqual(refreshed.status, 401);

    const adminLogin = await post(base, "/v1/admin/auth/login", {
      email: adminEmail,
      password,
    });
    assert.strictEqual(adminLogin.status, 200);
    const adminPair = adminLogin.json;

    const stepUp = await post(
      base,
      "/v1/admin/auth/step-up",
      { password },
      { Authorization: `Bearer ${adminPair.accessToken}` }
    );
    assert.strictEqual(stepUp.status, 200);
    assert.strictEqual(stepUp.json.ok, true);
    assert.ok(stepUp.json.accessToken);

    const wrongKind = await post(base, "/auth/refresh", {
      refreshToken: adminPair.refreshToken,
    });
    assert.strictEqual(wrongKind.status, 401);

    const adminRefresh = await post(base, "/v1/admin/auth/refresh", {
      refreshToken: adminPair.refreshToken,
    });
    assert.strictEqual(adminRefresh.status, 200);
    assert.notStrictEqual(adminRefresh.json.refreshToken, adminPair.refreshToken);
  } finally {
    if (ws) ws.close();
    if (ws2) ws2.close();
    const closed = new Promise((resolve) => httpServer.close(resolve));
    httpServer.closeAllConnections?.();
    await closed;
    await new Promise((resolve) => mockOllama.close(resolve));
    await query("DELETE FROM tenants WHERE id = ?", [tenantId]);
    await pool.end();
  }
});
