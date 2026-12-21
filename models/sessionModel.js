const { query } = require("../utils/db");

function requestContext(req) {
  return {
    ip: req.ip || null,
    userAgent: (req.headers["user-agent"] || "").slice(0, 255) || null,
  };
}

async function create({ id, userId, kind, deviceId, refreshId, ip, userAgent }) {
  await query(
    "INSERT INTO sessions (id, user_id, kind, device_id, refresh_id, ip, user_agent, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?, NOW())",
    [id, userId, kind, deviceId || null, refreshId || null, ip || null, userAgent || null]
  );
}

async function touchByRefreshId(refreshId) {
  await query("UPDATE sessions SET last_seen = NOW() WHERE refresh_id = ? AND revoked_at IS NULL", [
    refreshId,
  ]);
}

async function revokeByRefreshId(refreshId) {
  await query("UPDATE sessions SET revoked_at = NOW() WHERE refresh_id = ? AND revoked_at IS NULL", [
    refreshId,
  ]);
}

async function revokeByRefreshHash(tokenHash, kind) {
  await query(
    "UPDATE sessions s JOIN refresh_tokens rt ON s.refresh_id = rt.id SET s.revoked_at = NOW() WHERE rt.token_hash = ? AND rt.kind = ? AND s.revoked_at IS NULL",
    [tokenHash, kind]
  );
}

async function revokeAllForUser(userId) {
  await query("UPDATE sessions SET revoked_at = NOW() WHERE user_id = ? AND revoked_at IS NULL", [
    userId,
  ]);
}

async function listByUser(userId, limit = 100) {
  return query(
    "SELECT id, user_id, kind, device_id, refresh_id, ip, user_agent, created_at, last_seen, revoked_at FROM sessions WHERE user_id = ? ORDER BY created_at DESC LIMIT ?",
    [userId, Number(limit)]
  );
}

async function listByTenant(tenantId, limit = 200, userId) {
  if (userId) {
    return query(
      "SELECT s.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE u.tenant_id = ? AND s.user_id = ? ORDER BY s.created_at DESC LIMIT ?",
      [tenantId, userId, Number(limit)]
    );
  }
  return query(
    "SELECT s.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE u.tenant_id = ? ORDER BY s.created_at DESC LIMIT ?",
    [tenantId, Number(limit)]
  );
}

module.exports = {
  requestContext,
  create,
  touchByRefreshId,
  revokeByRefreshId,
  revokeByRefreshHash,
  revokeAllForUser,
  listByUser,
  listByTenant,
};
