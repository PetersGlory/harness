const { query, withTransaction } = require("../utils/db");

function rowShape(row) {
  const shaped = {
    id: row.id,
    tenantId: row.tenant_id,
    userId: row.user_id,
    messageId: row.message_id || null,
    groupMessageId: row.group_message_id || null,
    ref: row.ref || null,
    name: row.name,
    mime: row.mime || null,
    size: Number(row.size || 0),
    sha256: row.sha256 || null,
  };
  if (row.data !== undefined) shaped.data = row.data;
  return shaped;
}

async function findByRef(userId, tenantId, ref) {
  const rows = await query(
    "SELECT id, tenant_id, user_id, message_id, group_message_id, ref, name, mime, size, sha256, created_at FROM attachments WHERE tenant_id = ? AND user_id = ? AND ref = ? LIMIT 1",
    [tenantId, userId, ref]
  );
  return rows[0] ? rowShape(rows[0]) : null;
}

async function stage({ id, userId, tenantId, ref, name, mime, size, data, sha256 }) {
  await query(
    "INSERT INTO attachments (id, tenant_id, user_id, ref, name, mime, size, sha256, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [id, tenantId, userId, ref, name, mime, size, sha256, data]
  );
  return id;
}

async function linkToMessage(userId, tenantId, ref, messageId) {
  return withTransaction(async (conn) => {
    const [rows] = await conn.query(
      "SELECT id FROM attachments WHERE tenant_id = ? AND user_id = ? AND ref = ? AND message_id IS NULL AND group_message_id IS NULL LIMIT 1 FOR UPDATE",
      [tenantId, userId, ref]
    );
    if (!rows[0]) return null;
    await conn.query(
      "UPDATE attachments SET message_id = ? WHERE id = ? AND tenant_id = ? AND message_id IS NULL AND group_message_id IS NULL",
      [messageId, rows[0].id, tenantId]
    );
    return rows[0].id;
  });
}

async function listByMessageIds(messageIds, userId = null, tenantId = null) {
  if (!Array.isArray(messageIds) || !messageIds.length) return [];
  const params = [...messageIds];
  let sql =
    "SELECT id, tenant_id, user_id, message_id, group_message_id, ref, name, mime, size, sha256, data FROM attachments WHERE message_id IN (?)";
  if (userId) {
    sql += " AND user_id = ?";
    params.push(userId);
  }
  if (tenantId) {
    sql += " AND tenant_id = ?";
    params.push(tenantId);
  }
  sql += " ORDER BY COALESCE(sort_order, 2147483647) ASC, created_at ASC, id ASC";
  const rows = await query(sql, params);
  return rows.map(rowShape);
}

async function listByGroupMessageIds(messageIds, tenantId) {
  if (!Array.isArray(messageIds) || !messageIds.length) return [];
  const rows = await query(
    "SELECT id, tenant_id, user_id, message_id, group_message_id, ref, name, mime, size, sha256, data FROM attachments WHERE tenant_id = ? AND group_message_id IN (?) ORDER BY COALESCE(sort_order, 2147483647) ASC, created_at ASC, id ASC",
    [tenantId, messageIds]
  );
  return rows.map(rowShape);
}

async function linkMany(userId, tenantId, attachments, messageId) {
  if (!Array.isArray(attachments) || !attachments.length) return 0;
  let linked = 0;
  for (const item of attachments) {
    const ref = typeof item === "string" ? item : item?.ref;
    if (typeof ref !== "string" || !ref || ref.length > 128) continue;
    const id = await linkToMessage(userId, tenantId, ref, messageId);
    if (id) linked += 1;
  }
  return linked;
}

async function linkManyToGroup({ tenantId, userId, refs, groupMessageId }) {
  if (!Array.isArray(refs) || !refs.length) return { ok: true, rows: [] };
  return withTransaction(async (conn) => {
    const unique = [...new Set(refs)];
    const [rows] = await conn.query(
      "SELECT id, tenant_id, user_id, message_id, group_message_id, ref, name, mime, size, sha256 FROM attachments WHERE tenant_id = ? AND user_id = ? AND ref IN (?) FOR UPDATE",
      [tenantId, userId, unique]
    );
    if (rows.length !== unique.length) {
      return { ok: false, detail: "attachment_not_found" };
    }
    if (rows.some((row) => row.message_id || row.group_message_id)) {
      return { ok: false, detail: "attachment_in_use" };
    }
    const byRef = new Map(rows.map((row) => [row.ref, row]));
    for (let index = 0; index < unique.length; index += 1) {
      const row = byRef.get(unique[index]);
      const [update] = await conn.query(
        "UPDATE attachments SET group_message_id = ?, sort_order = ? WHERE id = ? AND tenant_id = ? AND message_id IS NULL AND group_message_id IS NULL",
        [groupMessageId, index, row.id, tenantId]
      );
      if (Number(update.affectedRows) !== 1) {
        return { ok: false, detail: "attachment_in_use" };
      }
    }
    return {
      ok: true,
      rows: unique.map((ref) => rowShape(byRef.get(ref))),
    };
  });
}

async function findDownloadable(tenantId, userId, ref) {
  const rows = await query(
    "SELECT a.id, a.tenant_id, a.user_id, a.message_id, a.group_message_id, a.ref, a.name, a.mime, a.size, a.sha256, a.data " +
      "FROM attachments a " +
      "LEFT JOIN group_messages gm ON gm.id = a.group_message_id AND gm.tenant_id = a.tenant_id " +
      "LEFT JOIN groups g ON g.id = gm.group_id AND g.tenant_id = a.tenant_id " +
      "LEFT JOIN group_members mem ON mem.group_id = g.id AND mem.user_id = ? " +
      "WHERE a.tenant_id = ? AND a.ref = ? AND (a.user_id = ? OR mem.user_id IS NOT NULL) " +
      "ORDER BY (a.user_id = ?) DESC, a.created_at DESC LIMIT 1",
    [userId, tenantId, ref, userId, userId]
  );
  if (!rows[0]) return null;
  return { ...rowShape(rows[0]), data: rows[0].data };
}

async function deleteExpiredStaged(ttlMs) {
  const seconds = Math.max(1, Math.floor(Number(ttlMs) / 1000));
  const result = await query(
    "DELETE FROM attachments WHERE message_id IS NULL AND group_message_id IS NULL AND created_at < DATE_SUB(NOW(), INTERVAL ? SECOND)",
    [seconds]
  );
  return Number(result.affectedRows || 0);
}

module.exports = {
  findByRef,
  stage,
  linkToMessage,
  linkMany,
  linkManyToGroup,
  listByMessageIds,
  listByGroupMessageIds,
  findDownloadable,
  deleteExpiredStaged,
};
