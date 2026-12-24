const crypto = require("crypto");
const { query, withTransaction } = require("../utils/db");

const EMPTY_SHA256 = crypto.createHash("sha256").update("").digest("hex");
const MANIFEST_FILE = "documents/manifest.json";

function charLength(value) {
  return Array.from(String(value)).length;
}

async function get(userId, tenantId, file) {
  const rows = await query(
    "SELECT file, content, sha256, version FROM memory_files WHERE user_id = ? AND tenant_id = ? AND file = ? LIMIT 1",
    [userId, tenantId, file]
  );
  if (!rows[0]) return null;
  return {
    file: rows[0].file,
    content: rows[0].content,
    sha256: rows[0].sha256,
    version: Number(rows[0].version),
  };
}

async function getByRequestId(userId, tenantId, requestId) {
  const rows = await query(
    "SELECT file, sha256, version FROM memory_save_requests WHERE user_id = ? AND tenant_id = ? AND request_id = ? LIMIT 1",
    [userId, tenantId, requestId]
  );
  return rows[0] || null;
}

function saveIfSha(options) {
  return withRetry(() => saveIfShaOnce(options));
}

async function withRetry(fn) {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (err.code !== "ER_LOCK_DEADLOCK" || attempt === 2) throw err;
    }
  }
  throw lastError;
}

function saveIfShaOnce({
  userId,
  tenantId,
  file,
  content,
  baseSha256,
  sha256,
  requestId,
  maxFileBytes,
  maxTotalBytes,
  maxFileChars,
  maxTotalChars,
  maxDocumentCount,
  manifestMaxBytes,
}) {
  return withTransaction(async (conn) => {
    await conn.query("SELECT id FROM users WHERE id = ? FOR UPDATE", [userId]);

    if (requestId) {
      const [prior] = await conn.query(
        "SELECT file, sha256, version FROM memory_save_requests WHERE user_id = ? AND tenant_id = ? AND request_id = ? LIMIT 1",
        [userId, tenantId, requestId]
      );
      if (prior[0]) {
        return {
          duplicate: true,
          file: prior[0].file,
          sha256: prior[0].sha256,
          version: Number(prior[0].version),
        };
      }
    }

    const [rows] = await conn.query(
      "SELECT content, sha256, version FROM memory_files WHERE user_id = ? AND tenant_id = ? AND file = ? FOR UPDATE",
      [userId, tenantId, file]
    );
    const row = rows[0];
    const base = typeof baseSha256 === "string" ? baseSha256 : "";
    if (!row) {
      if (base !== "" && base !== EMPTY_SHA256) {
        return { conflict: true, sha256: EMPTY_SHA256, version: 0 };
      }
    } else if (!base || base !== row.sha256) {
      return { conflict: true, sha256: row.sha256, version: Number(row.version) };
    }

    const nextBytes = Buffer.byteLength(content, "utf8");
    const nextChars = charLength(content);
    const existingBytes = row ? Buffer.byteLength(row.content, "utf8") : 0;
    const existingChars = row ? charLength(row.content) : 0;

    if (nextBytes > maxFileBytes || nextChars > maxFileChars) {
      return { conflict: false, error: "quota_exceeded" };
    }

    if (file === MANIFEST_FILE && nextBytes > manifestMaxBytes) {
      return { conflict: false, error: "quota_exceeded" };
    }

    const [totals] = await conn.query(
      "SELECT COALESCE(SUM(CHAR_LENGTH(content)), 0) AS total FROM memory_files WHERE user_id = ? AND tenant_id = ?",
      [userId, tenantId]
    );
    const totalChars = Number(totals[0].total) - existingChars + nextChars;
    if (totalChars > maxTotalChars) {
      return { conflict: false, error: "quota_exceeded" };
    }

    const isDocument =
      file.startsWith("documents/") && file !== MANIFEST_FILE;
    if (isDocument && !row && Number.isFinite(maxDocumentCount)) {
      const [counts] = await conn.query(
        "SELECT COUNT(*) AS n FROM memory_files WHERE user_id = ? AND tenant_id = ? AND file LIKE 'documents/%' AND file <> ?",
        [userId, tenantId, MANIFEST_FILE]
      );
      if (Number(counts[0].n) >= maxDocumentCount) {
        return { conflict: false, error: "quota_exceeded" };
      }
    }

    const [totalBytesRows] = await conn.query(
      "SELECT COALESCE(SUM(LENGTH(content)), 0) AS total FROM memory_files WHERE user_id = ? AND tenant_id = ?",
      [userId, tenantId]
    );
    const totalBytes = Number(totalBytesRows[0].total) - existingBytes + nextBytes;
    if (totalBytes > maxTotalBytes) {
      return { conflict: false, error: "quota_exceeded" };
    }

    let nextVersion;
    if (row) {
      nextVersion = Number(row.version) + 1;
      await conn.query(
        "UPDATE memory_files SET content = ?, sha256 = ?, version = ? WHERE user_id = ? AND tenant_id = ? AND file = ?",
        [content, sha256, nextVersion, userId, tenantId, file]
      );
    } else {
      nextVersion = 1;
      await conn.query(
        "INSERT INTO memory_files (user_id, tenant_id, file, content, sha256, version) VALUES (?, ?, ?, ?, ?, ?)",
        [userId, tenantId, file, content, sha256, 1]
      );
    }

    if (requestId) {
      await conn.query(
        "INSERT INTO memory_save_requests (user_id, tenant_id, request_id, file, sha256, version) VALUES (?, ?, ?, ?, ?, ?)",
        [userId, tenantId, requestId, file, sha256, nextVersion]
      );
    }

    return { conflict: false, version: nextVersion };
  });
}

module.exports = { EMPTY_SHA256, MANIFEST_FILE, get, getByRequestId, saveIfSha };
