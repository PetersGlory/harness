const { query, withTransaction } = require("../utils/db");

function parseDoc(raw) {
  try {
    const parsed = JSON.parse(raw || "{}");
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

async function get(userId) {
  const rows = await query(
    "SELECT doc_json, version FROM settings WHERE user_id = ? LIMIT 1",
    [userId]
  );
  if (!rows[0]) return { doc: {}, version: 0 };
  return { doc: parseDoc(rows[0].doc_json), version: Number(rows[0].version) };
}

function updateIfVersion(userId, baseVersion, patch) {
  return withTransaction(async (conn) => {
    const [rows] = await conn.query(
      "SELECT doc_json, version FROM settings WHERE user_id = ? FOR UPDATE",
      [userId]
    );
    const row = rows[0];
    const currentVersion = row ? Number(row.version) : 0;
    const currentDoc = row ? parseDoc(row.doc_json) : {};

    if (Number(baseVersion) !== currentVersion) {
      return { conflict: true, doc: currentDoc, version: currentVersion };
    }

    const nextDoc = { ...currentDoc };
    for (const [key, value] of Object.entries(patch || {})) {
      if (value === undefined) continue;
      if (value === null) delete nextDoc[key];
      else nextDoc[key] = value;
    }

    const nextVersion = currentVersion + 1;
    if (row) {
      await conn.query(
        "UPDATE settings SET doc_json = ?, version = ? WHERE user_id = ?",
        [JSON.stringify(nextDoc), nextVersion, userId]
      );
    } else {
      await conn.query(
        "INSERT INTO settings (user_id, doc_json, version) VALUES (?, ?, ?)",
        [userId, JSON.stringify(nextDoc), nextVersion]
      );
    }

    return { conflict: false, doc: nextDoc, version: nextVersion };
  });
}

module.exports = { get, updateIfVersion };
