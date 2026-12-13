const { query } = require("../utils/db");
const { uuid } = require("../utils/security");

function toEpoch(value) {
  if (!value) return Date.now();
  if (value instanceof Date) return value.getTime();
  const numeric = Number(value);
  if (Number.isFinite(numeric)) return numeric;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Date.now();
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
      [conversationId, userId, title || "New conversation"]
    );
    return { id: conversationId, user_id: userId };
  }

  const id = uuid();
  await query("INSERT INTO conversations (id, user_id, title) VALUES (?, ?, ?)", [
    id,
    userId,
    title || "New conversation",
  ]);
  return { id, user_id: userId };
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
  const rows = await query("SELECT created_at FROM messages WHERE id = ? LIMIT 1", [id]);
  const createdAt = rows[0] ? toEpoch(rows[0].created_at) : Date.now();
  return { id, createdAt };
}

async function updateMessageText(id, text) {
  await query("UPDATE messages SET text = ? WHERE id = ?", [text, id]);
}

async function listMessages(conversationId, userId, limit = 500) {
  const rows = await query(
    "SELECT m.id, m.conversation_id, m.role, m.text, m.sender_id, m.created_at " +
      "FROM messages m JOIN conversations c ON c.id = m.conversation_id " +
      "WHERE m.conversation_id = ? AND c.user_id = ? ORDER BY m.created_at ASC, m.id ASC LIMIT ?",
    [conversationId, userId, Number(limit)]
  );
  return rows.map((row) => ({
    id: row.id,
    conversationId: row.conversation_id,
    role: row.role,
    text: row.text,
    senderId: row.sender_id || null,
    ts: toEpoch(row.created_at),
  }));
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
  ensureConversation,
  findMessageByClientId,
  addMessage,
  updateMessageText,
  listMessages,
  appendEvent,
  eventsAfter,
  touchDevice,
};
