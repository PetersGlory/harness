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
  await withTransaction(async (conn) => {
    await conn.query(
      "INSERT INTO groups (id, tenant_id, name, host_user_id, member_policy) VALUES (?, ?, ?, ?, ?)",
      [id, tenantId, name, hostUserId || null, memberPolicy || "invite"]
    );
    if (hostUserId) {
      await conn.query(
        "INSERT INTO group_members (group_id, user_id, role) SELECT ?, ?, 'host' WHERE EXISTS (SELECT 1 FROM users WHERE id = ? AND tenant_id = ?)",
        [id, hostUserId, hostUserId, tenantId]
      );
    }
  });
  return id;
}

async function updateSettings(groupId, { name, agentMuted, memberPolicy }, tenantId = null) {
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
  let where = "id = ?";
  if (tenantId) {
    where += " AND tenant_id = ?";
    params.push(tenantId);
  }
  await query(`UPDATE groups SET ${sets.join(", ")} WHERE ${where}`, params);
}

async function listMembers(tenantId, groupId) {
  return query(
    "SELECT gm.group_id, gm.user_id, gm.role, u.email, u.display_name FROM group_members gm JOIN groups g ON g.id = gm.group_id AND g.tenant_id = ? JOIN users u ON u.id = gm.user_id AND u.tenant_id = g.tenant_id WHERE gm.group_id = ? ORDER BY gm.created_at ASC",
    [tenantId, groupId]
  );
}

async function getMember(groupId, userId, tenantId = null) {
  if (tenantId) {
    const rows = await query(
      "SELECT gm.* FROM group_members gm JOIN groups g ON g.id = gm.group_id AND g.tenant_id = ? WHERE gm.group_id = ? AND gm.user_id = ? LIMIT 1",
      [tenantId, groupId, userId]
    );
    return rows[0] || null;
  }
  const rows = await query(
    "SELECT gm.* FROM group_members gm JOIN groups g ON g.id = gm.group_id JOIN users u ON u.id = gm.user_id AND u.tenant_id = g.tenant_id WHERE gm.group_id = ? AND gm.user_id = ? LIMIT 1",
    [groupId, userId]
  );
  return rows[0] || null;
}

async function listForUser(tenantId, userId) {
  return query(
    "SELECT g.*, (SELECT COUNT(*) FROM group_members gm WHERE gm.group_id = g.id) AS member_count FROM groups g JOIN group_members gm2 ON gm2.group_id = g.id JOIN users u ON u.id = gm2.user_id AND u.tenant_id = g.tenant_id WHERE g.tenant_id = ? AND gm2.user_id = ? ORDER BY g.created_at DESC",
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

async function addMember(groupId, tenantId, userId, role) {
  await query(
    "INSERT INTO group_members (group_id, user_id, role) SELECT ?, u.id, ? FROM users u JOIN groups g ON g.id = ? AND g.tenant_id = ? WHERE u.id = ? AND u.tenant_id = g.tenant_id ON DUPLICATE KEY UPDATE role = VALUES(role)",
    [groupId, role || "member", groupId, tenantId, userId]
  );
}

async function removeMember(groupId, tenantId, userId) {
  await query(
    "DELETE gm FROM group_members gm JOIN groups g ON g.id = gm.group_id AND g.tenant_id = ? WHERE gm.group_id = ? AND gm.user_id = ?",
    [tenantId, groupId, userId]
  );
}

async function setRole(groupId, tenantId, userId, role) {
  await query(
    "UPDATE group_members gm JOIN groups g ON g.id = gm.group_id AND g.tenant_id = ? SET gm.role = ? WHERE gm.group_id = ? AND gm.user_id = ?",
    [tenantId, role, groupId, userId]
  );
}

async function appendMessage({ id, tenantId, groupId, senderId, role, text, clientMsgId }) {
  await query(
    "INSERT INTO group_messages (id, tenant_id, group_id, sender_id, role, text, client_msg_id) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [id, tenantId, groupId, senderId || null, role || "user", text || "", clientMsgId || null]
  );
  return id;
}

async function appendUserMessageWithAttachments({
  id,
  tenantId,
  groupId,
  senderId,
  text,
  clientMsgId,
  attachmentRefs,
}) {
  return withTransaction(async (conn) => {
    if (clientMsgId) {
      const [existing] = await conn.query(
        "SELECT id FROM group_messages WHERE tenant_id = ? AND group_id = ? AND client_msg_id = ? LIMIT 1",
        [tenantId, groupId, clientMsgId]
      );
      if (existing[0]) return { duplicate: true };
    }

    const refs = Array.isArray(attachmentRefs) ? attachmentRefs : [];
    const uniqueRefs = [...new Set(refs)];
    let attachmentRows = [];
    if (refs.length) {
      const [rows] = await conn.query(
        "SELECT id, tenant_id, user_id, message_id, group_message_id, ref, name, mime, size, sha256 FROM attachments WHERE tenant_id = ? AND user_id = ? AND ref IN (?) FOR UPDATE",
        [tenantId, senderId, uniqueRefs]
      );
      if (rows.length !== uniqueRefs.length) {
        return { error: "attachment_not_found" };
      }
      if (rows.some((row) => row.message_id || row.group_message_id)) {
        return { error: "attachment_in_use" };
      }
      attachmentRows = rows;
    }

    await conn.query(
      "INSERT INTO group_messages (id, tenant_id, group_id, sender_id, role, text, client_msg_id) VALUES (?, ?, ?, ?, 'user', ?, ?)",
      [id, tenantId, groupId, senderId, text, clientMsgId || null]
    );

    if (attachmentRows.length) {
      const byRef = new Map(attachmentRows.map((row) => [row.ref, row]));
      for (let index = 0; index < uniqueRefs.length; index += 1) {
        const row = byRef.get(uniqueRefs[index]);
        const [update] = await conn.query(
          "UPDATE attachments SET group_message_id = ?, message_id = NULL, sort_order = ? WHERE tenant_id = ? AND id = ? AND message_id IS NULL AND group_message_id IS NULL",
          [id, index, tenantId, row.id]
        );
        if (Number(update.affectedRows) !== 1) {
          const err = new Error("Attachment link conflict");
          err.code = "ATTACHMENT_CONFLICT";
          throw err;
        }
      }
    }

    const byRef = new Map(attachmentRows.map((row) => [row.ref, row]));
    return {
      duplicate: false,
      attachments: refs.map((ref) => byRef.get(ref)).filter(Boolean),
    };
  });
}

async function findMessageByClientId(tenantId, groupId, clientMsgId) {
  const rows = await query(
    "SELECT * FROM group_messages WHERE tenant_id = ? AND group_id = ? AND client_msg_id = ? LIMIT 1",
    [tenantId, groupId, clientMsgId]
  );
  return rows[0] || null;
}

async function listMessages(tenantId, groupId, limit = 100) {
  return query(
    "SELECT gm.*, u.email AS sender_name FROM group_messages gm LEFT JOIN users u ON u.id = gm.sender_id AND u.tenant_id = gm.tenant_id WHERE gm.tenant_id = ? AND gm.group_id = ? ORDER BY gm.created_at ASC, gm.id ASC LIMIT ?",
    [tenantId, groupId, Number(limit)]
  );
}

async function listRecentMessages(tenantId, groupId, limit = 500) {
  const rows = await query(
    "SELECT gm.*, u.email AS sender_name FROM group_messages gm LEFT JOIN users u ON u.id = gm.sender_id AND u.tenant_id = gm.tenant_id WHERE gm.tenant_id = ? AND gm.group_id = ? ORDER BY gm.created_at DESC, gm.id DESC LIMIT ?",
    [tenantId, groupId, Number(limit)]
  );
  return rows.reverse();
}

async function updateMessageText(tenantId, id, text) {
  await query("UPDATE group_messages SET text = ? WHERE id = ? AND tenant_id = ?", [
    text,
    id,
    tenantId,
  ]);
}

async function listAttachmentsForGroup(tenantId, groupId) {
  return query(
    "SELECT a.id, a.group_message_id AS message_id, a.ref, a.name, a.mime, a.size, a.sha256 FROM attachments a JOIN group_messages gm ON gm.id = a.group_message_id AND gm.tenant_id = a.tenant_id WHERE a.tenant_id = ? AND gm.group_id = ? ORDER BY COALESCE(a.sort_order, 2147483647) ASC, a.created_at ASC, a.id ASC",
    [tenantId, groupId]
  );
}

async function countMembers(tenantId, groupId) {
  const rows = await query(
    "SELECT COUNT(*) AS n FROM group_members gm JOIN groups g ON g.id = gm.group_id AND g.tenant_id = ? WHERE gm.group_id = ?",
    [tenantId, groupId]
  );
  return Number(rows[0]?.n || 0);
}

module.exports = {
  listByTenant,
  get,
  create,
  updateSettings,
  listMembers,
  countMembers,
  getMember,
  listForUser,
  findByEmailInGroup,
  addMember,
  removeMember,
  setRole,
  appendMessage,
  appendUserMessageWithAttachments,
  findMessageByClientId,
  listMessages,
  listRecentMessages,
  updateMessageText,
  listAttachmentsForGroup,
};
