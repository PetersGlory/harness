const { query } = require("../utils/db");

async function list({ tenantId, after = 0, limit = 100, action }) {
  const params = [tenantId, Number(after) || 0];
  let sql =
    "SELECT id, tenant_id, actor_id, action, target, at, meta_json FROM audit_log WHERE tenant_id = ? AND id > ?";
  if (action) {
    sql += " AND action = ?";
    params.push(action);
  }
  sql += " ORDER BY id ASC LIMIT ?";
  params.push(Number(limit));
  return query(sql, params);
}

module.exports = { list };
