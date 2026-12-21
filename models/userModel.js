const { query } = require("../utils/db");

async function listByTenant(tenantId, { limit = 100, offset = 0, search } = {}) {
  if (search) {
    const like = `%${search}%`;
    return query(
      "SELECT id, tenant_id, email, display_name, status, role, created_at FROM users WHERE tenant_id = ? AND (email LIKE ? OR display_name LIKE ?) ORDER BY created_at DESC LIMIT ? OFFSET ?",
      [tenantId, like, like, Number(limit), Number(offset)]
    );
  }
  return query(
    "SELECT id, tenant_id, email, display_name, status, role, created_at FROM users WHERE tenant_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?",
    [tenantId, Number(limit), Number(offset)]
  );
}

async function get(tenantId, userId) {
  const rows = await query(
    "SELECT id, tenant_id, email, display_name, status, role, created_at FROM users WHERE id = ? AND tenant_id = ? LIMIT 1",
    [userId, tenantId]
  );
  return rows[0] || null;
}

async function findByEmail(tenantId, email) {
  const rows = await query(
    "SELECT id, tenant_id, email, display_name, status, role, created_at FROM users WHERE tenant_id = ? AND email = ? LIMIT 1",
    [tenantId, email]
  );
  return rows[0] || null;
}

async function create({ id, tenantId, email, passwordHash, displayName, role }) {
  await query(
    "INSERT INTO users (id, tenant_id, email, password_hash, display_name, status, role) VALUES (?, ?, ?, ?, ?, 'active', ?)",
    [id, tenantId, email, passwordHash, displayName || null, role || "member"]
  );
  return id;
}

async function updateStatus(tenantId, userId, status) {
  await query("UPDATE users SET status = ? WHERE id = ? AND tenant_id = ?", [
    status,
    userId,
    tenantId,
  ]);
}

async function updatePassword(tenantId, userId, passwordHash) {
  await query("UPDATE users SET password_hash = ? WHERE id = ? AND tenant_id = ?", [
    passwordHash,
    userId,
    tenantId,
  ]);
}

async function updateAdmin(tenantId, userId, { displayName, status, role }) {
  const sets = [];
  const params = [];
  if (displayName !== undefined) {
    sets.push("display_name = ?");
    params.push(displayName || null);
  }
  if (status !== undefined) {
    sets.push("status = ?");
    params.push(status);
  }
  if (role !== undefined) {
    sets.push("role = ?");
    params.push(role);
  }
  if (!sets.length) return;
  params.push(userId, tenantId);
  await query(`UPDATE users SET ${sets.join(", ")} WHERE id = ? AND tenant_id = ?`, params);
}

module.exports = {
  listByTenant,
  get,
  findByEmail,
  create,
  updateStatus,
  updatePassword,
  updateAdmin,
};
