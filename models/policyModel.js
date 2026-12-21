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

function deepMerge(base, override) {
  const result = { ...base };
  for (const [key, value] of Object.entries(override || {})) {
    if (
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      result[key] &&
      typeof result[key] === "object" &&
      !Array.isArray(result[key])
    ) {
      result[key] = deepMerge(result[key], value);
    } else {
      result[key] = value;
    }
  }
  return result;
}

function resolveDocument(document, subject) {
  const subjects = document.subjects;
  if (!subject || !subjects || typeof subjects !== "object" || Array.isArray(subjects)) {
    return document;
  }
  const { subjects: _ignored, ...base } = document;
  let merged = base;
  let current = subjects;
  for (let depth = 0; depth < 8; depth += 1) {
    if (!current || typeof current !== "object" || Array.isArray(current)) break;
    const layer = current[subject];
    if (!layer || typeof layer !== "object" || Array.isArray(layer)) break;
    const { subjects: nested, ...layerBase } = layer;
    merged = deepMerge(merged, layerBase);
    current = nested;
  }
  return merged;
}

async function effective(tenantId, subject = null) {
  const rows = await query(
    "SELECT * FROM policies WHERE tenant_id = ? AND status = 'published' ORDER BY version DESC LIMIT 1",
    [tenantId]
  );
  const policy = shape(rows[0]);
  if (!policy) return null;
  return { ...policy, document: resolveDocument(policy.document || {}, subject) };
}

module.exports = { listByTenant, get, createDraft, publish, effective, deepMerge };
