const { query, withTransaction } = require("../utils/db");

const DEFAULT_SETTINGS = Object.freeze({
  agentName: "Assistant",
  tone: "balanced",
  avatar: "default",
  voice: "system",
  language: "en",
  theme: "system",
  username: "",
  photo: null,
});

function parseDoc(raw) {
  try {
    const parsed = JSON.parse(raw || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function withDefaults(doc) {
  return { ...DEFAULT_SETTINGS, ...(doc || {}) };
}

async function get(userId, tenantId) {
  await query(
    "INSERT IGNORE INTO settings (user_id, tenant_id, doc_json, version) VALUES (?, ?, ?, 0)",
    [userId, tenantId, JSON.stringify(DEFAULT_SETTINGS)]
  );
  const rows = await query(
    "SELECT doc_json, version FROM settings WHERE user_id = ? AND tenant_id = ? LIMIT 1",
    [userId, tenantId]
  );
  if (!rows[0]) return { doc: { ...DEFAULT_SETTINGS }, version: 0 };
  return { doc: withDefaults(parseDoc(rows[0].doc_json)), version: Number(rows[0].version) };
}

function updateIfVersion(userId, tenantId, baseVersion, patch) {
  return withTransaction(async (conn) => {
    const [rows] = await conn.query(
      "SELECT doc_json, version FROM settings WHERE user_id = ? AND tenant_id = ? FOR UPDATE",
      [userId, tenantId]
    );
    const row = rows[0];
    const currentVersion = row ? Number(row.version) : 0;
    const currentDoc = row ? withDefaults(parseDoc(row.doc_json)) : { ...DEFAULT_SETTINGS };

    if (Number(baseVersion) !== currentVersion) {
      return { conflict: true, doc: currentDoc, version: currentVersion };
    }

    const nextDoc = { ...currentDoc };
    for (const [key, value] of Object.entries(patch || {})) {
      if (value === undefined) continue;
      if (value === null) delete nextDoc[key];
      else nextDoc[key] = value;
    }
    const mergedDoc = withDefaults(nextDoc);

    const nextVersion = currentVersion + 1;
    if (row) {
      await conn.query(
        "UPDATE settings SET doc_json = ?, version = ? WHERE user_id = ? AND tenant_id = ?",
        [JSON.stringify(mergedDoc), nextVersion, userId, tenantId]
      );
    } else {
      await conn.query(
        "INSERT INTO settings (user_id, tenant_id, doc_json, version) VALUES (?, ?, ?, ?)",
        [userId, tenantId, JSON.stringify(mergedDoc), nextVersion]
      );
    }

    return { conflict: false, doc: mergedDoc, version: nextVersion };
  });
}

module.exports = { get, updateIfVersion, DEFAULT_SETTINGS, withDefaults };
