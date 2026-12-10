const test = require("node:test");
const assert = require("node:assert");

require("dotenv").config();

const { pool, query } = require("../utils/db");
const { hashPassword, uuid } = require("../utils/security");
const { migrate } = require("../db/migrate");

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
  return { status: res.status, headers: res.headers, text, json };
}

test("admin write api with step-up", { timeout: 30000 }, async (t) => {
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
  const email = `write-admin-${Date.now()}@example.com`;
  const memberEmail = `write-member-${Date.now()}@example.com`;
  const password = "Password123!";
  const deviceId = uuid();

  await query("INSERT INTO tenants (id, name) VALUES (?, ?), (?, ?)", [
    tenantId,
    "Admin Write Test",
    otherTenantId,
    "Other Tenant",
  ]);
  await query(
    "INSERT INTO users (id, tenant_id, email, password_hash, display_name, status, role) VALUES (?, ?, ?, ?, ?, 'active', 'admin')",
    [adminId, tenantId, email, await hashPassword(password), "Admin"]
  );
  await query(
    "INSERT INTO users (id, tenant_id, email, password_hash, display_name, status, role) VALUES (?, ?, ?, ?, ?, 'active', 'member')",
    [memberId, tenantId, memberEmail, await hashPassword(password), "Member"]
  );
  await query(
    "INSERT INTO devices (id, user_id, name, platform, device_key, state, last_seen) VALUES (?, ?, ?, ?, ?, 'awake', NOW())",
    [deviceId, memberId, "Laptop", "win32", "write-device-key"]
  );

  const { start } = require("../server");
  const { httpServer } = await start(0);
  const port = httpServer.address().port;
  const base = `http://127.0.0.1:${port}`;

  try {
    const login = await call(base, "POST", "/v1/admin/auth/login", null, { email, password });
    assert.strictEqual(login.status, 200);
    const firstToken = login.json.accessToken;

    const denied = await call(base, "POST", `/v1/admin/tenants/${tenantId}/policies`, firstToken, {
      document: { tools: [] },
    });
    assert.strictEqual(denied.status, 403);
    assert.strictEqual(denied.json.error, "step_up_required");

    const stepUp = await call(base, "POST", "/v1/admin/auth/step-up", firstToken, { password });
    assert.strictEqual(stepUp.status, 200);
    const token = stepUp.json.accessToken;

    const created = await call(base, "POST", `/v1/admin/tenants/${tenantId}/policies`, token, {
      document: { tools: ["system.info"] },
    });
    assert.strictEqual(created.status, 201);
    assert.strictEqual(created.json.version, 1);
    const policyId = created.json.id;

    const policies = await call(base, "GET", `/v1/admin/tenants/${tenantId}/policies`, token);
    assert.strictEqual(policies.status, 200);
    assert.strictEqual(policies.json.length, 1);

    const policy = await call(
      base,
      "GET",
      `/v1/admin/tenants/${tenantId}/policies/${policyId}`,
      token
    );
    assert.strictEqual(policy.status, 200);
    assert.deepStrictEqual(policy.json.document, { tools: ["system.info"] });

    const published = await call(
      base,
      "POST",
      `/v1/admin/tenants/${tenantId}/policies/${policyId}/publish`,
      token
    );
    assert.strictEqual(published.status, 200);
    assert.strictEqual(published.json.status, "published");

    const enrollment = await call(base, "POST", `/v1/admin/tenants/${tenantId}/enrollment`, token, {
      expiresInDays: 7,
    });
    assert.strictEqual(enrollment.status, 201);
    assert.ok(enrollment.json.token.length > 20);
    const enrollmentId = enrollment.json.id;

    const enrollmentList = await call(
      base,
      "GET",
      `/v1/admin/tenants/${tenantId}/enrollment`,
      token
    );
    assert.strictEqual(enrollmentList.status, 200);
    assert.strictEqual(enrollmentList.json[0].usedAt, null);

    const revokedEnrollment = await call(
      base,
      "POST",
      `/v1/admin/tenants/${tenantId}/enrollment/${enrollmentId}/revoke`,
      token
    );
    assert.strictEqual(revokedEnrollment.status, 200);
    const enrollmentAfter = await call(
      base,
      "GET",
      `/v1/admin/tenants/${tenantId}/enrollment`,
      token
    );
    assert.ok(enrollmentAfter.json[0].usedAt);

    const memberLogin = await call(base, "POST", "/auth/login", null, {
      email: memberEmail,
      password,
    });
    assert.strictEqual(memberLogin.status, 200);

    const suspended = await call(
      base,
      "PATCH",
      `/v1/admin/tenants/${tenantId}/users/${memberId}`,
      token,
      { status: "suspended" }
    );
    assert.strictEqual(suspended.status, 200);
    assert.strictEqual(suspended.json.status, "suspended");

    const sessions = await query("SELECT revoked_at FROM sessions WHERE user_id = ?", [memberId]);
    assert.ok(sessions.length >= 1);
    assert.ok(sessions.every((session) => session.revoked_at));

    const badRole = await call(
      base,
      "PATCH",
      `/v1/admin/tenants/${tenantId}/users/${memberId}`,
      token,
      { role: "superuser" }
    );
    assert.strictEqual(badRole.status, 400);

    const group = await call(base, "POST", `/v1/admin/tenants/${tenantId}/groups`, token, {
      name: "Ops",
      hostUserId: memberId,
    });
    assert.strictEqual(group.status, 201);
    const groupId = group.json.id;

    const updatedGroup = await call(
      base,
      "PATCH",
      `/v1/admin/tenants/${tenantId}/groups/${groupId}`,
      token,
      { name: "Operations", agentMuted: true }
    );
    assert.strictEqual(updatedGroup.status, 200);
    assert.strictEqual(updatedGroup.json.name, "Operations");
    assert.strictEqual(updatedGroup.json.agentMuted, true);

    const deviceRevoke = await call(
      base,
      "POST",
      `/v1/admin/tenants/${tenantId}/devices/${deviceId}/revoke`,
      token
    );
    assert.strictEqual(deviceRevoke.status, 200);
    const devices = await call(base, "GET", `/v1/admin/tenants/${tenantId}/devices`, token);
    assert.ok(devices.json[0].revokedAt);

    const crossTenant = await call(
      base,
      "POST",
      `/v1/admin/tenants/${otherTenantId}/policies`,
      token,
      { document: {} }
    );
    assert.strictEqual(crossTenant.status, 403);

    const verified = await call(
      base,
      "GET",
      `/v1/admin/tenants/${tenantId}/audit/verify`,
      token
    );
    assert.strictEqual(verified.status, 200);
    assert.strictEqual(verified.json.ok, true);
    const audit = await call(base, "GET", `/v1/admin/tenants/${tenantId}/audit`, token);
    const actions = audit.json.map((entry) => entry.action);
    for (const action of [
      "policy.create",
      "policy.publish",
      "enrollment.create",
      "enrollment.revoke",
      "user.update",
      "group.create",
      "group.update",
      "device.revoke",
    ]) {
      assert.ok(actions.includes(action), `missing audit action ${action}`);
    }
  } finally {
    const closed = new Promise((resolve) => httpServer.close(resolve));
    httpServer.closeAllConnections?.();
    await closed;
    await query("DELETE FROM tenants WHERE id IN (?, ?)", [tenantId, otherTenantId]);
    await pool.end();
  }
});
