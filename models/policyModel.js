const { query, withTransaction } = require("../utils/db");

function parseDoc(raw) {
  try {
    const parsed = JSON.parse(raw || "{}");
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function shape(row) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    version: Number(row.version),
    document: parseDoc(row.document_json),
    status: row.status,
    publishedAt: row.published_at,
    createdAt: row.created_at,
  };
}

async function listByTenant(tenantId) {
  const rows = await query(
    "SELECT * FROM policies WHERE tenant_id = ? ORDER BY version DESC",
    [tenantId]
  );
  return rows.map(shape);
}

async function get(tenantId, id) {
  const rows = await query("SELECT * FROM policies WHERE id = ? AND tenant_id = ? LIMIT 1", [
    id,
    tenantId,
  ]);
  return shape(rows[0]);
}

function createDraft({ id, tenantId, document, createdBy }) {
  return withTransaction(async (conn) => {
    const [rows] = await conn.query(
      "SELECT version FROM policies WHERE tenant_id = ? ORDER BY version DESC LIMIT 1 FOR UPDATE",
      [tenantId]
    );
    const version = (rows[0] ? Number(rows[0].version) : 0) + 1;
    await conn.query(
      "INSERT INTO policies (id, tenant_id, version, document_json, status, created_by) VALUES (?, ?, ?, ?, 'draft', ?)",
      [id, tenantId, version, JSON.stringify(document || {}), createdBy || null]
    );
    return { id, version, status: "draft", document: document || {} };
  });
}

async function publish(id, tenantId) {
  await query(
    "UPDATE policies SET status = 'published', published_at = NOW() WHERE id = ? AND tenant_id = ? AND status = 'draft'",
    [id, tenantId]
  );
  return get(tenantId, id);
}

async function effective(tenantId) {
  const rows = await query(
    "SELECT * FROM policies WHERE tenant_id = ? AND status = 'published' ORDER BY version DESC LIMIT 1",
    [tenantId]
  );
  return shape(rows[0]);
}

module.exports = { listByTenant, get, createDraft, publish, effective };
