const { query } = require("../utils/db");

async function log({ tenantId, actorId, action, target, meta }) {
  await query(
    "INSERT INTO audit_log (tenant_id, actor_id, action, target, meta_json) VALUES (?, ?, ?, ?, ?)",
    [
      tenantId || null,
      actorId || null,
      action,
      target || null,
      meta ? JSON.stringify(meta) : null,
    ]
  );
}

module.exports = { log };
