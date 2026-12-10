const { query } = require("../utils/db");

function todayUtc() {
  return new Date().toISOString().slice(0, 10);
}

async function increment(userId, kind, amount, period = todayUtc()) {
  await query(
    "INSERT INTO usage_events (user_id, kind, amount, period) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE amount = amount + VALUES(amount)",
    [userId, kind, Number(amount) || 0, period]
  );
}

async function totals(userId, period = todayUtc()) {
  const rows = await query(
    "SELECT kind, amount FROM usage_events WHERE user_id = ? AND period = ?",
    [userId, period]
  );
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

async function series(userId, from, to, stepDays = 1) {
  return query(
    "SELECT period, kind, SUM(amount) AS amount FROM usage_events WHERE user_id = ? AND period >= ? AND period <= ? GROUP BY period, kind ORDER BY period ASC",
    [userId, from, to]
  );
}

module.exports = { increment, totals, series, todayUtc };
