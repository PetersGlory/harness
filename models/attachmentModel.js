const { query } = require("../utils/db");

async function findByRef(userId, ref) {
  const rows = await query(
    "SELECT id, user_id, message_id, ref, name, mime, size, created_at FROM attachments WHERE user_id = ? AND ref = ? LIMIT 1",
    [userId, ref]
  );
  return rows[0] || null;
}

async function stage({ id, userId, ref, name, mime, size, data }) {
  await query(
    "INSERT INTO attachments (id, user_id, ref, name, mime, size, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [id, userId, ref, name, mime, size, data]
  );
  return id;
}

async function linkToMessage(userId, ref, messageId) {
  const rows = await query(
    "SELECT id FROM attachments WHERE user_id = ? AND ref = ? AND message_id IS NULL LIMIT 1",
    [userId, ref]
  );
  if (!rows[0]) return null;
  await query("UPDATE attachments SET message_id = ? WHERE id = ?", [messageId, rows[0].id]);
  return rows[0].id;
}

async function listByMessageIds(messageIds, userId = null) {
  if (!Array.isArray(messageIds) || !messageIds.length) return [];
  const params = [...messageIds];
  let sql =
    "SELECT id, user_id, message_id, ref, name, mime, size, data FROM attachments WHERE message_id IN (?)";
  if (userId) {
    sql += " AND user_id = ?";
    params.push(userId);
  }
  sql += " ORDER BY created_at ASC, id ASC";
  return query(sql, params);
}

async function linkMany(userId, attachments, messageId) {
  if (!Array.isArray(attachments) || !attachments.length) return 0;
  let linked = 0;
  for (const item of attachments) {
    const ref = typeof item === "string" ? item : item?.ref || item?.id;
    if (typeof ref !== "string" || !ref || ref.length > 128) continue;
    const id = await linkToMessage(userId, ref, messageId);
    if (id) linked += 1;
  }
  return linked;
}

module.exports = { findByRef, stage, linkToMessage, linkMany, listByMessageIds };
