const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const http = require("http");
const { WebSocket } = require("ws");
const ExcelJS = require("exceljs");

require("dotenv").config();

process.env.ROUTINE_POLL_MS = process.env.ROUTINE_POLL_MS || "3600000";
process.env.ANALYSER_BATCH_DOCS = process.env.ANALYSER_BATCH_DOCS || "4";

const { pool, query } = require("../utils/db");
const { hashPassword, uuid } = require("../utils/security");
const { migrate } = require("../db/migrate");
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

function buildMockResponse(message) {
  const docIds = [...message.matchAll(/<<<DOC id: (\S+) name:/g)].map((m) => m[1]);
  const columns = [...message.matchAll(/- id: (\S+) \| format: (\S+) \|/g)].map((m) => ({
    id: m[1],
    format: m[2],
  }));
  const rows = docIds.map((documentId) => {
    const cells = {};
    for (const column of columns) {
      if (column.format === "score") cells[column.id] = "high";
      else if (documentId === "d2" && column.id === "c1") cells[column.id] = "=SUM(A1:A2)";
      else cells[column.id] = `answer-${documentId}-${column.id}`;
    }
    return { documentId, cells };
  });
  rows.reverse();
  rows.push({ documentId: "ghost", cells: { c1: "should be ignored" } });
  return { rows };
}

test("analyser acceptance", { timeout: 90000 }, async (t) => {
  try {
    await pool.query("SELECT 1");
  } catch {
    t.skip("MySQL is not reachable; set DB_* in .env and run npm run migrate");
    return;
  }

  await migrate({ closePool: false });

  const tenantId = uuid();
  const userId = uuid();
  const email = `analyser-${Date.now()}@example.com`;
  const password = "Password123!";

  await query("INSERT INTO tenants (id, name) VALUES (?, ?)", [tenantId, "Analyser Test"]);
  await query(
    "INSERT INTO users (id, tenant_id, email, password_hash, display_name, role) VALUES (?, ?, ?, ?, ?, ?)",
    [userId, tenantId, email, await hashPassword(password), "Analyser", "member"]
  );

  const mockOllama = http.createServer((req, res) => {
    res.on("error", () => {});
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      let message = "";
      try {
        const parsed = JSON.parse(body);
        message = (parsed.messages || []).find((m) => m.role === "user")?.content || "";
      } catch {
        message = "";
      }
      const payload = JSON.stringify({ rows: buildMockResponse(message).rows });
      setTimeout(() => {
        if (res.writableEnded) return;
        res.writeHead(200, { "Content-Type": "application/x-ndjson" });
        res.write(
          JSON.stringify({
            message: { content: "```json\n" + payload + "\n```" },
            done: true,
          }) + "\n"
        );
        res.end();
      }, 300);
    });
  });
  await new Promise((resolve) => mockOllama.listen(0, "127.0.0.1", resolve));
  process.env.OLLAMA_API_URL = `http://127.0.0.1:${mockOllama.address().port}/api/chat`;

  const { start } = require("../server");
  const { httpServer } = await start(0);
  const port = httpServer.address().port;
  const base = `http://127.0.0.1:${port}`;

  let ws;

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
    const authHeader = { Authorization: `Bearer ${accessToken}` };

    ws = await openSocket(`ws://127.0.0.1:${port}/desktop?token=${accessToken}`);
    const c = collector(ws);

    const manifest = {
      version: 1,
      documents: [
        { id: "d1", kind: "word", name: "Contract", updatedAt: 1 },
        { id: "d2", kind: "word", name: "Invoice", updatedAt: 1 },
      ],
      collections: [],
    };

    send(ws, "memory.save", {
      file: "documents/manifest.json",
      content: JSON.stringify(manifest),
      baseSha256: EMPTY_SHA256,
      requestId: uuid(),
    });
    await c.waitFor(
      (f) => f.type === "memory.state" && f.payload.file === "documents/manifest.json"
    );

    send(ws, "memory.save", {
      file: "documents/d1.md",
      content: "Alpha contract content",
      baseSha256: EMPTY_SHA256,
      requestId: uuid(),
    });
    send(ws, "memory.save", {
      file: "documents/d2.md",
      content: "Beta invoice content",
      baseSha256: EMPTY_SHA256,
      requestId: uuid(),
    });
    await c.waitFor(
      (f) => f.type === "memory.state" && f.payload.file === "documents/d1.md"
    );
    await c.waitFor(
      (f) => f.type === "memory.state" && f.payload.file === "documents/d2.md"
    );

    // invalid extension is rejected
    send(ws, "memory.save", {
      file: "documents/d3.exe",
      content: "nope",
      baseSha256: EMPTY_SHA256,
      requestId: uuid(),
    });
    const invalidAck = await c.waitFor(
      (f) =>
        f.type === "ack" && f.payload.status === "rejected" && f.payload.detail === "invalid_file"
    );
    assert.ok(invalidAck);

    // invalid manifest JSON is rejected
    send(ws, "memory.save", {
      file: "documents/manifest.json",
      content: "{not json",
      baseSha256: sha256(JSON.stringify(manifest)),
      requestId: uuid(),
    });
    const manifestAck = await c.waitFor(
      (f) =>
        f.type === "ack" &&
        f.payload.status === "rejected" &&
        f.payload.detail === "manifest_invalid"
    );
    assert.ok(manifestAck);

    // structured analyser run maps by IDs and ignores model-returned junk
    const idempotencyKey = uuid();
    const create = await post(
      base,
      "/v1/analyser/runs",
      {
        title: "Draft",
        documentIds: ["d1", "d2"],
        columns: [
          { id: "c1", label: "Details", format: "text" },
          { id: "c2", label: "Quality score", format: "score" },
        ],
      },
      { ...authHeader, "Idempotency-Key": idempotencyKey }
    );
    assert.strictEqual(create.status, 202);
    const runId = create.json.runId;
    assert.ok(runId);

    const done = await c.waitFor(
      (f) => f.type === "analyser.run.done" && f.payload.runId === runId
    );
    assert.strictEqual(done.payload.rows.length, 2);
    assert.strictEqual(done.payload.rows[0].documentId, "d1");
    assert.strictEqual(done.payload.rows[0].cells.c1, "answer-d1-c1");
    assert.strictEqual(done.payload.rows[1].documentId, "d2");
    assert.strictEqual(done.payload.rows[1].cells.c2, "High");

    // duplicate idempotency key replays the same run
    const duplicate = await post(
      base,
      "/v1/analyser/runs",
      {
        title: "Draft",
        documentIds: ["d1", "d2"],
        columns: [
          { id: "c1", label: "Details", format: "text" },
          { id: "c2", label: "Quality score", format: "score" },
        ],
      },
      { ...authHeader, "Idempotency-Key": idempotencyKey }
    );
    assert.strictEqual(duplicate.status, 202);
    assert.strictEqual(duplicate.json.runId, runId);

    // export produces a real workbook with document/column order preserved
    const exportRes = await fetch(`${base}/v1/analyser/runs/${runId}/export.xlsx`, {
      method: "POST",
      headers: authHeader,
    });
    assert.strictEqual(exportRes.status, 200);
    assert.match(
      exportRes.headers.get("content-type"),
      /spreadsheetml\.sheet/
    );
    const buffer = Buffer.from(await exportRes.arrayBuffer());
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer);
    const sheet = workbook.worksheets[0];
    assert.strictEqual(sheet.getRow(1).getCell(1).value, "Document");
    assert.strictEqual(sheet.getRow(1).getCell(2).value, "Details");
    assert.strictEqual(sheet.getRow(2).getCell(1).value, "Contract");
    assert.strictEqual(sheet.getRow(3).getCell(1).value, "Invoice");
    assert.strictEqual(sheet.getRow(2).getCell(2).value, "answer-d1-c1");
    assert.strictEqual(sheet.getRow(3).getCell(2).value, "'=SUM(A1:A2)");

    // cancellation leaves no partially applied table
    const cancelCreate = await post(
      base,
      "/v1/analyser/runs",
      {
        title: "Cancel me",
        documentIds: ["d1", "d2"],
        columns: [{ id: "c1", label: "Details", format: "text" }],
      },
      { ...authHeader, "Idempotency-Key": uuid() }
    );
    assert.strictEqual(cancelCreate.status, 202);
    const cancelRunId = cancelCreate.json.runId;
    await c.waitFor(
      (f) =>
        f.type === "analyser.run.update" &&
        f.payload.runId === cancelRunId &&
        f.payload.status === "running"
    );
    send(ws, "analyser.cancel", { runId: cancelRunId });
    await c.waitFor(
      (f) =>
        f.type === "analyser.run.update" &&
        f.payload.runId === cancelRunId &&
        f.payload.status === "cancelled"
    );
    const cancelled = await fetch(`${base}/v1/analyser/runs/${cancelRunId}`, {
      headers: authHeader,
    }).then((r) => r.json());
    assert.strictEqual(cancelled.status, "cancelled");
    assert.strictEqual(cancelled.rows, undefined);

    // over-budget runs fail with context_limit instead of truncating
    const bigContent = "x".repeat(70000);
    for (const id of ["d3", "d4"]) {
      send(ws, "memory.save", {
        file: `documents/${id}.md`,
        content: bigContent,
        baseSha256: EMPTY_SHA256,
        requestId: uuid(),
      });
      await c.waitFor(
        (f) => f.type === "memory.state" && f.payload.file === `documents/${id}.md`
      );
    }
    send(ws, "memory.save", {
      file: "documents/manifest.json",
      content: JSON.stringify({
        version: 2,
        documents: [
          ...manifest.documents,
          { id: "d3", kind: "word", name: "Big3", updatedAt: 2 },
          { id: "d4", kind: "word", name: "Big4", updatedAt: 2 },
        ],
        collections: [],
      }),
      baseSha256: sha256(JSON.stringify(manifest)),
      requestId: uuid(),
    });
    await c.waitFor(
      (f) =>
        f.type === "memory.state" &&
        f.payload.file === "documents/manifest.json" &&
        f.payload.version === 2
    );

    const contextCreate = await post(
      base,
      "/v1/analyser/runs",
      {
        title: "Too big",
        documentIds: ["d3", "d4"],
        columns: [{ id: "c1", label: "Details", format: "text" }],
      },
      { ...authHeader, "Idempotency-Key": uuid() }
    );
    assert.strictEqual(contextCreate.status, 202);
    const contextError = await c.waitFor(
      (f) =>
        f.type === "analyser.run.error" &&
        f.payload.runId === contextCreate.json.runId
    );
    assert.strictEqual(contextError.payload.code, "context_limit");
  } finally {
    await closeSocket(ws);
    scheduler.stop();
    const closed = new Promise((resolve) => httpServer.close(resolve));
    httpServer.closeAllConnections?.();
    await closed;
    await new Promise((resolve) => mockOllama.close(resolve));
    await query("DELETE FROM tenants WHERE id = ?", [tenantId]);
    await pool.end();
  }
});
