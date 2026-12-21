const { query } = require("../utils/db");

async function create({ id, userId, conversationId, status, title, detail, mode }) {
  await query(
    "INSERT INTO tasks (id, user_id, conversation_id, status, title, detail, mode) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [
      id,
      userId,
      conversationId || null,
      status || "planning",
      (title || "").slice(0, 255),
      detail || null,
      mode || "act",
    ]
  );
  return id;
}

async function get(id) {
  const rows = await query("SELECT * FROM tasks WHERE id = ? LIMIT 1", [id]);
  return rows[0] || null;
}

async function updateStatus(id, status, detail) {
  await query("UPDATE tasks SET status = ?, detail = COALESCE(?, detail) WHERE id = ?", [
    status,
    detail === undefined ? null : detail,
    id,
  ]);
}

async function listByUser(userId, limit = 100) {
  return query(
    "SELECT * FROM tasks WHERE user_id = ? ORDER BY created_at DESC LIMIT ?",
    [userId, Number(limit)]
  );
}

async function listByTenant(tenantId, { limit = 200, status, userId } = {}) {
  const clauses = ["u.tenant_id = ?"];
  const params = [tenantId];
  if (status) {
    clauses.push("t.status = ?");
    params.push(status);
  }
  if (userId) {
    clauses.push("t.user_id = ?");
    params.push(userId);
  }
  params.push(Number(limit));
  return query(
    `SELECT t.* FROM tasks t JOIN users u ON u.id = t.user_id WHERE ${clauses.join(
      " AND "
    )} ORDER BY t.created_at DESC LIMIT ?`,
    params
  );
}

module.exports = { create, get, updateStatus, listByUser, listByTenant };
