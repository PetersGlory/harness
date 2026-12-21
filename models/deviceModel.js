const { query } = require("../utils/db");

async function listByTenant(tenantId, limit = 200, userId) {
  if (userId) {
    return query(
      "SELECT d.id, d.user_id, d.name, d.platform, d.device_key, d.state, d.last_seen, d.revoked_at, d.created_at, u.email, u.display_name FROM devices d JOIN users u ON u.id = d.user_id WHERE u.tenant_id = ? AND d.user_id = ? ORDER BY d.last_seen DESC LIMIT ?",
      [tenantId, userId, Number(limit)]
    );
  }
  return query(
    "SELECT d.id, d.user_id, d.name, d.platform, d.device_key, d.state, d.last_seen, d.revoked_at, d.created_at, u.email, u.display_name FROM devices d JOIN users u ON u.id = d.user_id WHERE u.tenant_id = ? ORDER BY d.last_seen DESC LIMIT ?",
    [tenantId, Number(limit)]
  );
}

async function listByUser(userId, limit = 100) {
  return query(
    "SELECT * FROM devices WHERE user_id = ? ORDER BY last_seen DESC LIMIT ?",
    [userId, Number(limit)]
  );
}

async function latestByUser(userId) {
  const rows = await query(
    "SELECT id, state, device_key, last_seen FROM devices WHERE user_id = ? AND revoked_at IS NULL ORDER BY last_seen DESC LIMIT 1",
    [userId]
  );
  return rows[0] || null;
}

async function revoke(deviceId, tenantId) {
  await query(
    "UPDATE devices d JOIN users u ON u.id = d.user_id SET d.revoked_at = NOW() WHERE d.id = ? AND u.tenant_id = ?",
    [deviceId, tenantId]
  );
}

async function upsertState({ id, userId, deviceKey, name, platform, state }) {
  if (deviceKey) {
    const rows = await query(
      "SELECT id FROM devices WHERE user_id = ? AND device_key = ? LIMIT 1",
      [userId, deviceKey]
    );
    if (rows[0]) {
      await query(
        "UPDATE devices SET state = ?, name = COALESCE(?, name), platform = COALESCE(?, platform), last_seen = NOW() WHERE id = ?",
        [state || "awake", name || null, platform || null, rows[0].id]
      );
      return rows[0].id;
    }
  }
  await query(
    "INSERT INTO devices (id, user_id, device_key, name, platform, state, last_seen) VALUES (?, ?, ?, ?, ?, ?, NOW())",
    [id, userId, deviceKey || null, name || null, platform || null, state || "awake"]
  );
  return id;
}

module.exports = { listByTenant, listByUser, latestByUser, revoke, upsertState };
