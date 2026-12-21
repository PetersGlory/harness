const { query, withTransaction } = require("../utils/db");

async function listByTenant(tenantId) {
  const rows = await query(
    "SELECT g.*, (SELECT COUNT(*) FROM group_members gm WHERE gm.group_id = g.id) AS member_count FROM groups g WHERE g.tenant_id = ? ORDER BY g.created_at DESC",
    [tenantId]
  );
  return rows;
}

async function get(tenantId, groupId) {
  const rows = await query("SELECT * FROM groups WHERE id = ? AND tenant_id = ? LIMIT 1", [
    groupId,
    tenantId,
  ]);
  return rows[0] || null;
}

async function create({ id, tenantId, name, hostUserId, memberPolicy }) {
  await query(
    "INSERT INTO groups (id, tenant_id, name, host_user_id, member_policy) VALUES (?, ?, ?, ?, ?)",
    [id, tenantId, name, hostUserId || null, memberPolicy || "invite"]
  );
  if (hostUserId) {
    await query("INSERT INTO group_members (group_id, user_id, role) VALUES (?, ?, 'host')", [
      id,
      hostUserId,
    ]);
  }
  return id;
}

async function updateSettings(groupId, { name, agentMuted, memberPolicy }) {
  const sets = [];
  const params = [];
  if (name !== undefined) {
    sets.push("name = ?");
    params.push(name);
  }
  if (agentMuted !== undefined) {
    sets.push("agent_muted = ?");
    params.push(agentMuted ? 1 : 0);
  }
  if (memberPolicy !== undefined) {
    sets.push("member_policy = ?");
    params.push(memberPolicy);
  }
  if (!sets.length) return;
  params.push(groupId);
  await query(`UPDATE groups SET ${sets.join(", ")} WHERE id = ?`, params);
}

async function listMembers(groupId) {
  return query(
    "SELECT gm.group_id, gm.user_id, gm.role, u.email, u.display_name FROM group_members gm JOIN users u ON u.id = gm.user_id WHERE gm.group_id = ? ORDER BY gm.created_at ASC",
    [groupId]
  );
}

async function getMember(groupId, userId) {
  const rows = await query(
    "SELECT * FROM group_members WHERE group_id = ? AND user_id = ? LIMIT 1",
    [groupId, userId]
  );
  return rows[0] || null;
}

async function listForUser(tenantId, userId) {
  return query(
    "SELECT g.*, (SELECT COUNT(*) FROM group_members gm WHERE gm.group_id = g.id) AS member_count FROM groups g JOIN group_members gm2 ON gm2.group_id = g.id WHERE g.tenant_id = ? AND gm2.user_id = ? ORDER BY g.created_at DESC",
    [tenantId, userId]
  );
}

async function findByEmailInGroup(groupId, email) {
  const rows = await query(
    "SELECT u.id, u.email, u.display_name FROM users u JOIN groups g ON g.tenant_id = u.tenant_id WHERE g.id = ? AND u.email = ? LIMIT 1",
    [groupId, email]
  );
  return rows[0] || null;
}

async function addMember(groupId, userId, role) {
  await query(
    "INSERT INTO group_members (group_id, user_id, role) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE role = VALUES(role)",
    [groupId, userId, role || "member"]
  );
}

async function removeMember(groupId, userId) {
  await query("DELETE FROM group_members WHERE group_id = ? AND user_id = ?", [groupId, userId]);
}

async function setRole(groupId, userId, role) {
  await query("UPDATE group_members SET role = ? WHERE group_id = ? AND user_id = ?", [
    role,
    groupId,
    userId,
  ]);
}

async function appendMessage({ id, groupId, senderId, role, text, clientMsgId }) {
  await query(
    "INSERT INTO group_messages (id, group_id, sender_id, role, text, client_msg_id) VALUES (?, ?, ?, ?, ?, ?)",
    [id, groupId, senderId || null, role || "user", text, clientMsgId || null]
  );
  return id;
}

async function findMessageByClientId(groupId, clientMsgId) {
  const rows = await query(
    "SELECT * FROM group_messages WHERE group_id = ? AND client_msg_id = ? LIMIT 1",
    [groupId, clientMsgId]
  );
  return rows[0] || null;
}

async function listMessages(groupId, limit = 100) {
  return query(
    "SELECT gm.*, u.display_name AS sender_name FROM group_messages gm LEFT JOIN users u ON u.id = gm.sender_id WHERE gm.group_id = ? ORDER BY gm.created_at ASC, gm.id ASC LIMIT ?",
    [groupId, Number(limit)]
  );
}

async function updateMessageText(id, text) {
  await query("UPDATE group_messages SET text = ? WHERE id = ?", [text, id]);
}

async function listAttachmentsForGroup(groupId) {
  return query(
    "SELECT a.id, a.message_id, a.name, a.mime, a.size FROM attachments a JOIN group_messages gm ON gm.id = a.message_id WHERE gm.group_id = ?",
    [groupId]
  );
}

module.exports = {
  listByTenant,
  get,
  create,
  updateSettings,
  listMembers,
  getMember,
  listForUser,
  findByEmailInGroup,
  addMember,
  removeMember,
  setRole,
  appendMessage,
  findMessageByClientId,
  listMessages,
  updateMessageText,
  listAttachmentsForGroup,
};
