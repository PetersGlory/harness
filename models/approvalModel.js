const { query } = require("../utils/db");

async function create({
  id,
  taskId,
  tool,
  summary,
  risk,
  params,
  requiresLocalConfirm,
  expiresAt,
}) {
  await query(
    "INSERT INTO approvals (id, task_id, tool, summary, risk, params_json, requires_local_confirm, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    [
      id,
      taskId,
      tool,
      summary || null,
      risk || "medium",
      JSON.stringify(params || {}),
      requiresLocalConfirm ? 1 : 0,
      expiresAt,
    ]
  );
  return id;
}

async function get(id) {
  const rows = await query("SELECT * FROM approvals WHERE id = ? LIMIT 1", [id]);
  return rows[0] || null;
}

async function decide(id, decision, decidedAt = Date.now()) {
  await query("UPDATE approvals SET decision = ?, decided_at = ? WHERE id = ? AND decision IS NULL", [
    decision,
    decidedAt,
    id,
  ]);
}

async function listByTask(taskId) {
  return query("SELECT * FROM approvals WHERE task_id = ? ORDER BY created_at ASC", [taskId]);
}

module.exports = { create, get, decide, listByTask };
