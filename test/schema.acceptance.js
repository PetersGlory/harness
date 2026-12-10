const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");

require("dotenv").config();

const { pool, query } = require("../utils/db");
const { hashPassword, uuid } = require("../utils/security");
const { migrate } = require("../db/migrate");
const auditChain = require("../services/auditChain");
const groupModel = require("../models/groupModel");
const policyModel = require("../models/policyModel");
const taskModel = require("../models/taskModel");
const approvalModel = require("../models/approvalModel");
const usageModel = require("../models/usageModel");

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

test("workflow tables, audit chain and models", { timeout: 30000 }, async (t) => {
  try {
    await pool.query("SELECT 1");
  } catch {
    t.skip("MySQL is not reachable; set DB_* in .env and run npm run migrate");
    return;
  }

  await migrate({ closePool: false });

  const expectedTables = [
    "groups",
    "group_members",
    "group_messages",
    "enrollment_tokens",
    "policies",
    "sessions",
    "tasks",
    "approvals",
    "usage_events",
    "attachments",
  ];
  for (const table of expectedTables) {
    const rows = await query("SHOW TABLES LIKE ?", [table]);
    assert.strictEqual(rows.length, 1, `missing table ${table}`);
  }

  const auditTenant = uuid();
  await auditChain.append({ tenantId: auditTenant, action: "test.one", target: "a" });
  await auditChain.append({ tenantId: auditTenant, action: "test.two", target: "b" });
  await auditChain.append({ tenantId: auditTenant, action: "test.three", target: "c" });
  const verified = await auditChain.verifyTenant(auditTenant);
  assert.strictEqual(verified.ok, true);
  assert.strictEqual(verified.checked, 3);

  const [middle] = await query(
    "SELECT id FROM audit_log WHERE tenant_id = ? ORDER BY id ASC LIMIT 1 OFFSET 1",
    [auditTenant]
  );
  await query("UPDATE audit_log SET hash = ? WHERE id = ?", ["f".repeat(64), middle.id]);
  const tampered = await auditChain.verifyTenant(auditTenant);
  assert.strictEqual(tampered.ok, false);
  await query("DELETE FROM audit_log WHERE tenant_id = ?", [auditTenant]);

  const tenantId = uuid();
  const userId = uuid();
  await query("INSERT INTO tenants (id, name) VALUES (?, ?)", [tenantId, "Schema Test"]);
  await query(
    "INSERT INTO users (id, tenant_id, email, password_hash, display_name, role) VALUES (?, ?, ?, ?, ?, ?)",
    [userId, tenantId, `schema-${Date.now()}@example.com`, await hashPassword("Password123!"), "Schema", "member"]
  );

  const groupId = await groupModel.create({
    id: uuid(),
    tenantId,
    name: "Test Group",
    hostUserId: userId,
  });
  const groups = await groupModel.listByTenant(tenantId);
  assert.ok(groups.some((g) => g.id === groupId));
  await groupModel.updateSettings(groupId, { name: "Renamed", agentMuted: true });
  const renamed = await groupModel.get(tenantId, groupId);
  assert.strictEqual(renamed.name, "Renamed");
  assert.strictEqual(renamed.agent_muted, 1);

  const draft = await policyModel.createDraft({
    id: uuid(),
    tenantId,
    document: { tools: ["system.info"] },
    createdBy: userId,
  });
  assert.strictEqual(draft.version, 1);
  const published = await policyModel.publish(draft.id, tenantId);
  assert.strictEqual(published.status, "published");
  const effective = await policyModel.effective(tenantId);
  assert.strictEqual(effective.version, 1);

  const taskId = await taskModel.create({
    id: uuid(),
    userId,
    conversationId: null,
    status: "planning",
    title: "Demo task",
    mode: "act",
  });
  const approvalId = await approvalModel.create({
    id: uuid(),
    taskId,
    tool: "file.read",
    summary: "Read a file",
    risk: "high",
    params: { path: "notes.md" },
    requiresLocalConfirm: true,
    expiresAt: Date.now() + 60000,
  });
  await approvalModel.decide(approvalId, "approve_once");
  const decided = await approvalModel.get(approvalId);
  assert.strictEqual(decided.decision, "approve_once");

  await usageModel.increment(userId, "tokens.input", 10, "2030-01-01");
  await usageModel.increment(userId, "tokens.input", 5, "2030-01-01");
  await usageModel.increment(userId, "tool_calls", 1, "2030-01-01");
  const totals = await usageModel.totals(userId, "2030-01-01");
  assert.strictEqual(totals.tokens.input, 15);
  assert.strictEqual(totals.toolCalls, 1);

  await query("DELETE FROM tenants WHERE id = ?", [tenantId]);
});

test("pkce, desktop login and prod redirect rules", { timeout: 30000 }, async (t) => {
  try {
    await pool.query("SELECT 1");
  } catch {
    t.skip("MySQL is not reachable; set DB_* in .env and run npm run migrate");
    return;
  }

  await migrate({ closePool: false });

  const tenantId = uuid();
  const userId = uuid();
  const email = `pkce-${Date.now()}@example.com`;
  const password = "Password123!";
  await query("INSERT INTO tenants (id, name) VALUES (?, ?)", [tenantId, "PKCE Test"]);
  await query(
    "INSERT INTO users (id, tenant_id, email, password_hash, display_name, role) VALUES (?, ?, ?, ?, ?, ?)",
    [userId, tenantId, email, await hashPassword(password), "PKCE", "member"]
  );

  const { start } = require("../server");
  const { httpServer } = await start(0);
  const port = httpServer.address().port;
  const base = `http://127.0.0.1:${port}`;

  try {
    const verifier = crypto.randomBytes(32).toString("base64url");
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");

    const authorized = await post(base, "/auth/authorize", {
      email,
      password,
      redirectUri: "com.companion.desktop://auth/callback",
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    assert.strictEqual(authorized.status, 200);
    const code = authorized.json.code;

    const wrongVerifier = await post(base, "/auth/token", {
      code,
      code_verifier: "not-the-verifier",
    });
    assert.strictEqual(wrongVerifier.status, 401);

    const tokenRes = await post(base, "/auth/token", { code, code_verifier: verifier });
    assert.strictEqual(tokenRes.status, 200);
    assert.ok(tokenRes.json.accessToken && tokenRes.json.refreshToken);

    const loginRes = await post(base, "/auth/login", { email, password });
    assert.strictEqual(loginRes.status, 200);
    assert.ok(loginRes.json.accessToken);

    const previousEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    const rejected = await post(base, "/auth/authorize", {
      email,
      password,
      redirectUri: "http://localhost:9999/callback",
    });
    process.env.NODE_ENV = previousEnv;
    assert.strictEqual(rejected.status, 400);

    const sessions = await query("SELECT id FROM sessions WHERE user_id = ?", [userId]);
    assert.ok(sessions.length >= 2);
  } finally {
    const closed = new Promise((resolve) => httpServer.close(resolve));
    httpServer.closeAllConnections?.();
    await closed;
    await query("DELETE FROM tenants WHERE id = ?", [tenantId]);
    await pool.end();
  }
});
