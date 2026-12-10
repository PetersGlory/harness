const { query } = require("../utils/db");

async function list({ tenantId, role }) {
  if (role === "owner") {
    return query("SELECT id, name, status, created_at FROM tenants ORDER BY created_at ASC");
  }
  return query("SELECT id, name, status, created_at FROM tenants WHERE id = ?", [tenantId]);
}

async function get(id) {
  const rows = await query("SELECT id, name, status, created_at FROM tenants WHERE id = ? LIMIT 1", [
    id,
  ]);
  return rows[0] || null;
}

module.exports = { list, get };
