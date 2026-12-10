const { query, withTransaction } = require("../utils/db");

async function create({ id, tenantId, tokenHash, createdBy, expiresAt }) {
  await query(
    "INSERT INTO enrollment_tokens (id, tenant_id, token_hash, created_by, expires_at) VALUES (?, ?, ?, ?, ?)",
    [id, tenantId, tokenHash, createdBy || null, expiresAt || null]
  );
  return id;
}

function consume(tokenHash) {
  return withTransaction(async (conn) => {
    const [rows] = await conn.query(
      "SELECT * FROM enrollment_tokens WHERE token_hash = ? AND used_at IS NULL AND (expires_at IS NULL OR expires_at > NOW()) FOR UPDATE",
      [tokenHash]
    );
    const row = rows[0];
    if (!row) return null;
    await conn.query("UPDATE enrollment_tokens SET used_at = NOW() WHERE id = ?", [row.id]);
    return row;
  });
}

async function listByTenant(tenantId, limit = 200) {
  return query(
    "SELECT id, tenant_id, created_by, expires_at, used_at, created_at FROM enrollment_tokens WHERE tenant_id = ? ORDER BY created_at DESC LIMIT ?",
    [tenantId, Number(limit)]
  );
}

async function revoke(id, tenantId) {
  await query(
    "UPDATE enrollment_tokens SET used_at = NOW() WHERE id = ? AND tenant_id = ? AND used_at IS NULL",
    [id, tenantId]
  );
}

module.exports = { create, consume, listByTenant, revoke };
