const { query } = require("../utils/db");

function shape(rows, period) {
  const map = {};
  for (const row of rows) map[row.kind] = Number(row.amount);
  return {
    period,
    tokens: { input: map["tokens.input"] || 0, output: map["tokens.output"] || 0 },
    toolCalls: map["tool_calls"] || 0,
    desktopActions: map["desktop_actions"] || 0,
    vmMinutes: map["vm_minutes"] || 0,
  };
}

async function totalsByTenant(tenantId, period) {
  const rows = await query(
    "SELECT ue.kind, SUM(ue.amount) AS amount FROM usage_events ue JOIN users u ON u.id = ue.user_id WHERE u.tenant_id = ? AND ue.period = ? GROUP BY ue.kind",
    [tenantId, period]
  );
  return shape(rows, period);
}

async function totalsByTenantRange(tenantId, from, to) {
  const rows = await query(
    "SELECT ue.kind, SUM(ue.amount) AS amount FROM usage_events ue JOIN users u ON u.id = ue.user_id WHERE u.tenant_id = ? AND ue.period >= ? AND ue.period <= ? GROUP BY ue.kind",
    [tenantId, from, to]
  );
  return shape(rows, `${from}..${to}`);
}

async function totalsByUserRange(userId, from, to) {
  const rows = await query(
    "SELECT kind, SUM(amount) AS amount FROM usage_events WHERE user_id = ? AND period >= ? AND period <= ? GROUP BY kind",
    [userId, from, to]
  );
  return shape(rows, `${from}..${to}`);
}

async function seriesByTenant(tenantId, from, to) {
  return query(
    "SELECT ue.period, ue.kind, SUM(ue.amount) AS amount FROM usage_events ue JOIN users u ON u.id = ue.user_id WHERE u.tenant_id = ? AND ue.period >= ? AND ue.period <= ? GROUP BY ue.period, ue.kind ORDER BY ue.period ASC",
    [tenantId, from, to]
  );
}

async function seriesByUser(userId, from, to) {
  return query(
    "SELECT period, kind, SUM(amount) AS amount FROM usage_events WHERE user_id = ? AND period >= ? AND period <= ? GROUP BY period, kind ORDER BY period ASC",
    [userId, from, to]
  );
}

module.exports = {
  totalsByTenant,
  totalsByTenantRange,
  totalsByUserRange,
  seriesByTenant,
  seriesByUser,
};
