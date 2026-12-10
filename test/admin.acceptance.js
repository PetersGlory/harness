const test = require("node:test");
const assert = require("node:assert");

require("dotenv").config();

const { pool, query } = require("../utils/db");
const { hashPassword, uuid } = require("../utils/security");
const { migrate } = require("../db/migrate");
const groupModel = require("../models/groupModel");
const taskModel = require("../models/taskModel");
const policyModel = require("../models/policyModel");
const usageModel = require("../models/usageModel");

async function request(base, route, token) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${base}${route}`, { headers });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, text, json };
}

async function post(base, route, body) {
  const res = await fetch(`${base}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

test("admin read api", { timeout: 30000 }, async (t) => {
  try {
    await pool.query("SELECT 1");
  } catch {
    t.skip("MySQL is not reachable; set DB_* in .env and run npm run migrate");
    return;
  }

  await migrate({ closePool: false });

  const tenantId = uuid();
  const otherTenantId = uuid();
  const adminId = uuid();
  const memberId = uuid();
  const email = `admin-${Date.now()}@example.com`;
  const password = "Password123!";

  await query("INSERT INTO tenants (id, name) VALUES (?, ?), (?, ?)", [
    tenantId,
    "Admin Read Test",
    otherTenantId,
    "Other Tenant",
  ]);
  await query(
    "INSERT INTO users (id, tenant_id, email, password_hash, display_name, status, role) VALUES (?, ?, ?, ?, ?, 'active', 'admin')",
    [adminId, tenantId, email, await hashPassword(password), "Admin"]
  );
  await query(
    "INSERT INTO users (id, tenant_id, email, password_hash, display_name, status, role) VALUES (?, ?, ?, ?, ?, 'active', 'member')",
    [memberId, tenantId, `member-${Date.now()}@example.com`, await hashPassword(password), "Member"]
  );

  const groupId = await groupModel.create({
    id: uuid(),
    tenantId,
    name: "Read Group",
    hostUserId: memberId,
  });
  const taskId = await taskModel.create({
    id: uuid(),
    userId: memberId,
    status: "planning",
    title: "Read task",
    mode: "act",
  });
  await query(
    "INSERT INTO devices (id, user_id, name, platform, device_key, state, last_seen) VALUES (?, ?, ?, ?, ?, 'awake', NOW())",
    [uuid(), memberId, "Laptop", "win32", "device-key-1"]
  );
  await query(
    "INSERT INTO modes (id, tenant_id, name, description, triggers_json) VALUES (?, ?, ?, ?, ?)",
    [uuid(), tenantId, "Focus", "Focus mode", JSON.stringify(["focus"])]
  );
  const draft = await policyModel.createDraft({
    id: uuid(),
    tenantId,
    document: { tools: ["system.info"] },
    createdBy: adminId,
  });
  await policyModel.publish(draft.id, tenantId);
  await usageModel.increment(memberId, "tokens.input", 42, "2030-01-01");
  await usageModel.increment(memberId, "tool_calls", 2, "2030-01-01");

  const { start } = require("../server");
  const { httpServer } = await start(0);
  const port = httpServer.address().port;
  const base = `http://127.0.0.1:${port}`;

  try {
    const unauthorized = await request(base, `/v1/admin/tenants/${tenantId}/users`); 
    assert.strictEqual(unauthorized.status, 401);

    const login = await post(base, "/v1/admin/auth/login", { email, password });
    assert.strictEqual(login.status, 200);
    const token = login.json.accessToken;

    const tenants = await request(base, "/v1/admin/tenants", token);
    assert.strictEqual(tenants.status, 200);
    assert.ok(tenants.json.some((tenant) => tenant.id === tenantId));

    const crossTenant = await request(base, `/v1/admin/tenants/${otherTenantId}/users`, token);
    assert.strictEqual(crossTenant.status, 403);

    const users = await request(base, `/v1/admin/tenants/${tenantId}/users`, token);
    assert.strictEqual(users.status, 200);
    assert.strictEqual(users.json.length, 2);
    const member = users.json.find((user) => user.id === memberId);
    assert.strictEqual(member.email.includes("member-"), true);

    const detail = await request(base, `/v1/admin/tenants/${tenantId}/users/${memberId}`, token);
    assert.strictEqual(detail.status, 200);
    assert.strictEqual(detail.json.user.id, memberId);
    assert.ok(Array.isArray(detail.json.sessions));

    const sessions = await request(base, `/v1/admin/tenants/${tenantId}/sessions`, token);
    assert.strictEqual(sessions.status, 200);
    assert.ok(sessions.json.some((session) => session.userId === adminId));

    const tasks = await request(base, `/v1/admin/tenants/${tenantId}/tasks`, token);
    assert.strictEqual(tasks.status, 200);
    assert.ok(tasks.json.some((task) => task.id === taskId));

    const groups = await request(base, `/v1/admin/tenants/${tenantId}/groups`, token);
    assert.strictEqual(groups.status, 200);
    const group = groups.json.find((item) => item.id === groupId);
    assert.strictEqual(group.memberCount, 1);

    const modes = await request(base, `/v1/admin/tenants/${tenantId}/modes`, token);
    assert.strictEqual(modes.status, 200);
    assert.strictEqual(modes.json.length, 1);

    const modeUsage = await request(base, `/v1/admin/tenants/${tenantId}/modes/usage`, token);
    assert.strictEqual(modeUsage.status, 200);
    assert.strictEqual(modeUsage.json.total, 0);

    const devices = await request(base, `/v1/admin/tenants/${tenantId}/devices`, token);
    assert.strictEqual(devices.status, 200);
    assert.strictEqual(devices.json[0].deviceKey, "device-key-1");

    const policy = await request(
      base,
      `/v1/admin/tenants/${tenantId}/policy/effective?subject=${memberId}`,
      token
    );
    assert.strictEqual(policy.status, 200);
    assert.strictEqual(policy.json.policy.version, 1);

    const usage = await request(
      base,
      `/v1/admin/tenants/${tenantId}/usage?from=2030-01-01&to=2030-01-01`,
      token
    );
    assert.strictEqual(usage.status, 200);
    assert.strictEqual(usage.json.tokens.input, 42);
    assert.strictEqual(usage.json.toolCalls, 2);

    const series = await request(
      base,
      `/v1/admin/tenants/${tenantId}/usage/series?from=2030-01-01&to=2030-01-01`,
      token
    );
    assert.strictEqual(series.status, 200);
    assert.ok(series.json.points.length >= 2);

    const audit = await request(base, `/v1/admin/tenants/${tenantId}/audit`, token);
    assert.strictEqual(audit.status, 200);
    assert.ok(audit.json.some((entry) => entry.action === "admin.login"));

    const verified = await request(base, `/v1/admin/tenants/${tenantId}/audit/verify`, token);
    assert.strictEqual(verified.status, 200);
    assert.strictEqual(verified.json.ok, true);
    assert.ok(verified.json.checked >= 1);

    const dsh = await request(base, `/v1/admin/tenants/${tenantId}/integration/dsh`, token);
    assert.strictEqual(dsh.status, 200);
    assert.strictEqual(dsh.json.configured, false);

    const userCsv = await request(base, `/v1/admin/tenants/${tenantId}/users/export.csv`, token);
    assert.strictEqual(userCsv.status, 200);
    assert.ok(userCsv.headers.get("content-type").startsWith("text/csv"));
    assert.ok(userCsv.text.startsWith("ID,Email,Display Name,Status,Role,Created At"));

    const auditCsv = await request(base, `/v1/admin/tenants/${tenantId}/audit/export.csv`, token);
    assert.strictEqual(auditCsv.status, 200);
    assert.ok(auditCsv.text.includes("admin.login"));

    const usageCsv = await request(base, `/v1/admin/tenants/${tenantId}/usage/export.csv?from=2030-01-01&to=2030-01-01`, token);
    assert.strictEqual(usageCsv.status, 200);
    assert.ok(usageCsv.text.includes("tokens.input"));
  } finally {
    const closed = new Promise((resolve) => httpServer.close(resolve));
    httpServer.closeAllConnections?.();
    await closed;
    await query("DELETE FROM tenants WHERE id IN (?, ?)", [tenantId, otherTenantId]);
    await pool.end();
  }
});
