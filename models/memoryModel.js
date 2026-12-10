const crypto = require("crypto");
const { query, withTransaction } = require("../utils/db");

const EMPTY_SHA256 = crypto.createHash("sha256").update("").digest("hex");

async function get(userId, file) {
  const rows = await query(
    "SELECT file, content, sha256, version FROM memory_files WHERE user_id = ? AND file = ? LIMIT 1",
    [userId, file]
  );
  if (!rows[0]) return null;
  return {
    file: rows[0].file,
    content: rows[0].content,
    sha256: rows[0].sha256,
    version: Number(rows[0].version),
  };
}

function saveIfSha({ userId, file, content, baseSha256, sha256, maxFileBytes, maxTotalBytes }) {
  return withTransaction(async (conn) => {
    const [rows] = await conn.query(
      "SELECT content, sha256, version FROM memory_files WHERE user_id = ? AND file = ? FOR UPDATE",
      [userId, file]
    );
    const row = rows[0];
    const currentSha = row ? row.sha256 : EMPTY_SHA256;

    if (String(baseSha256) !== currentSha) {
      return { conflict: true, sha256: currentSha, version: row ? Number(row.version) : 0 };
    }

    const [totals] = await conn.query(
      "SELECT COALESCE(SUM(LENGTH(content)), 0) AS total FROM memory_files WHERE user_id = ?",
      [userId]
    );
    const existingBytes = row ? Buffer.byteLength(row.content, "utf8") : 0;
    const totalBytes = Number(totals[0].total) - existingBytes + Buffer.byteLength(content, "utf8");

    if (Buffer.byteLength(content, "utf8") > maxFileBytes || totalBytes > maxTotalBytes) {
      return { tooLarge: true, totalBytes };
    }

    if (row) {
      const nextVersion = Number(row.version) + 1;
      await conn.query(
        "UPDATE memory_files SET content = ?, sha256 = ?, version = ? WHERE user_id = ? AND file = ?",
        [content, sha256, nextVersion, userId, file]
      );
      return { conflict: false, version: nextVersion };
    }

    await conn.query(
      "INSERT INTO memory_files (user_id, file, content, sha256, version) VALUES (?, ?, ?, ?, ?)",
      [userId, file, content, sha256, 1]
    );
    return { conflict: false, version: 1 };
  });
}

module.exports = { EMPTY_SHA256, get, saveIfSha };
