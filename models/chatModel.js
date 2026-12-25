const { query, withTransaction } = require("../utils/db");
const { uuid } = require("../utils/security");

function toEpoch(value) {
  if (!value) return Date.now();
  if (value instanceof Date) return value.getTime();
  const numeric = Number(value);
  if (Number.isFinite(numeric)) return numeric;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Date.now();
}

function deriveTitle(input) {
  const text = typeof input === "string" ? input : "";
  const line = text.split(/\r?\n/)[0].replace(/\s+/g, " ").trim();
  if (!line) return "New chat";
  return line.slice(0, 60);
}

async function ensureConversation(userId, conversationId, title) {
  if (conversationId) {
    const rows = await query("SELECT * FROM conversations WHERE id = ? LIMIT 1", [
      conversationId,
    ]);
    if (rows[0]) {
      if (rows[0].user_id !== userId) {
        const err = new Error("Conversation belongs to another user");
        err.code = "FORBIDDEN";
        throw err;
      }
      return rows[0];
    }
    await query(
      "INSERT INTO conversations (id, user_id, title) VALUES (?, ?, ?)",
      [conversationId, userId, deriveTitle(title)]
    );
    return { id: conversationId, user_id: userId, title: deriveTitle(title) };
  }

  const id = uuid();
  const derived = deriveTitle(title);
  await query("INSERT INTO conversations (id, user_id, title) VALUES (?, ?, ?)", [
    id,
    userId,
    derived,
  ]);
  return { id, user_id: userId, title: derived };
}

async function getConversation(userId, conversationId) {
  const rows = await query(
    "SELECT * FROM conversations WHERE id = ? AND user_id = ? LIMIT 1",
    [conversationId, userId]
  );
  return rows[0] || null;
}

async function listConversations(userId, { limit = 100 } = {}) {
  const capped = Math.min(Math.max(Number(limit) || 100, 1), 100);
  const rows = await query(
    "SELECT c.id, c.title, c.created_at, c.updated_at, " +
      "(SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count, " +
      "(SELECT m.text FROM messages m WHERE m.conversation_id = c.id ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS last_preview " +
      "FROM conversations c WHERE c.user_id = ? ORDER BY c.updated_at DESC, c.id DESC LIMIT ?",
    [userId, capped]
  );
  return rows.map((row) => ({
    conversationId: row.id,
    title: row.title,
    createdAt: toEpoch(row.created_at),
    updatedAt: toEpoch(row.updated_at),
    messageCount: Number(row.message_count),
    lastMessagePreview: row.last_preview
      ? String(row.last_preview).replace(/\s+/g, " ").slice(0, 120)
      : null,
  }));
}

async function deleteConversation(userId, conversationId) {
  return withTransaction(async (conn) => {
    const [rows] = await conn.query(
      "SELECT id FROM conversations WHERE id = ? AND user_id = ? FOR UPDATE",
      [conversationId, userId]
    );
    if (!rows[0]) return false;
    await conn.query(
      "DELETE a FROM attachments a JOIN messages m ON m.id = a.message_id WHERE m.conversation_id = ?",
      [conversationId]
    );
    await conn.query("DELETE FROM conversations WHERE id = ? AND user_id = ?", [
      conversationId,
      userId,
    ]);
    return true;
  });
}

async function touchConversation(conversationId) {
  await query("UPDATE conversations SET updated_at = NOW() WHERE id = ?", [conversationId]);
}

async function findMessageByClientId(conversationId, clientMsgId) {
  const rows = await query(
    "SELECT * FROM messages WHERE conversation_id = ? AND client_msg_id = ? LIMIT 1",
    [conversationId, clientMsgId]
  );
  return rows[0] || null;
}

async function addMessage({ id, conversationId, role, text, senderId, clientMsgId }) {
  await query(
    "INSERT INTO messages (id, conversation_id, role, text, sender_id, client_msg_id) VALUES (?, ?, ?, ?, ?, ?)",
    [id, conversationId, role, text || "", senderId || null, clientMsgId || null]
  );
  await touchConversation(conversationId);
  const rows = await query("SELECT created_at FROM messages WHERE id = ? LIMIT 1", [id]);
  const createdAt = rows[0] ? toEpoch(rows[0].created_at) : Date.now();
  return { id, createdAt };
}

async function updateMessageText(id, text) {
  await query("UPDATE messages SET text = ? WHERE id = ?", [text, id]);
}

async function attachmentsByMessageIds(messageIds) {
  const map = new Map();
  if (!messageIds.length) return map;
  const rows = await query(
    "SELECT id, message_id, name, mime, size FROM attachments WHERE message_id IN (?)",
    [messageIds]
  );
  for (const row of rows) {
    if (!map.has(row.message_id)) map.set(row.message_id, []);
    map.get(row.message_id).push({
      id: row.id,
      name: row.name,
      mime: row.mime || null,
      size: Number(row.size || 0),
    });
  }
  return map;
}

async function hydrateMessages(rows) {
  const attachments = await attachmentsByMessageIds(rows.map((row) => row.id));
  return rows.map((row) => {
    const message = {
      id: row.id,
      conversationId: row.conversation_id,
      role: row.role,
      text: row.text,
      senderId: row.sender_id || null,
      ts: toEpoch(row.created_at),
    };
    if (row.client_msg_id) message.clientMsgId = row.client_msg_id;
    const files = attachments.get(row.id);
    if (files) message.attachments = files;
    return message;
  });
}

async function listMessages(conversationId, userId, limit = 500) {
  const rows = await query(
    "SELECT m.id, m.conversation_id, m.role, m.text, m.sender_id, m.client_msg_id, m.created_at " +
      "FROM messages m JOIN conversations c ON c.id = m.conversation_id " +
      "WHERE m.conversation_id = ? AND c.user_id = ? ORDER BY m.created_at ASC, m.id ASC LIMIT ?",
    [conversationId, userId, Number(limit)]
  );
  return hydrateMessages(rows);
}

async function listRecentMessages(conversationId, userId, limit = 500) {
  const rows = await query(
    "SELECT m.id, m.conversation_id, m.role, m.text, m.sender_id, m.client_msg_id, m.created_at " +
      "FROM messages m JOIN conversations c ON c.id = m.conversation_id " +
      "WHERE m.conversation_id = ? AND c.user_id = ? ORDER BY m.created_at DESC, m.id DESC LIMIT ?",
    [conversationId, userId, Number(limit)]
  );
  rows.reverse();
  return hydrateMessages(rows);
}

async function appendEvent({ userId, envelopeId, type, payload, ts }) {
  const result = await query(
    "INSERT INTO gateway_events (user_id, envelope_id, type, payload_json, ts) VALUES (?, ?, ?, ?, ?)",
    [userId, envelopeId, type, JSON.stringify(payload ?? {}), ts]
  );
  return result.insertId;
}

async function eventsAfter(userId, lastSeq, limit = 500) {
  return query(
    "SELECT id, envelope_id, type, payload_json, ts FROM gateway_events WHERE user_id = ? AND id > ? ORDER BY id ASC LIMIT ?",
    [userId, lastSeq, Number(limit)]
  );
}

async function touchDevice(userId, state, name, platform) {
  await query(
    "INSERT INTO devices (id, user_id, name, platform, state, last_seen) VALUES (?, ?, ?, ?, ?, NOW())",
    [uuid(), userId, name || null, platform || null, state || "awake"]
  );
}

module.exports = {
  deriveTitle,
  ensureConversation,
  getConversation,
  listConversations,
  deleteConversation,
  touchConversation,
  findMessageByClientId,
  addMessage,
  updateMessageText,
  listMessages,
  listRecentMessages,
  appendEvent,
  eventsAfter,
  touchDevice,
};
