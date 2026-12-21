const { query } = require("../utils/db");

function parseTriggers(raw) {
  try {
    const parsed = JSON.parse(raw || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function shape(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    description: row.description || "",
    triggers: parseTriggers(row.triggers_json),
  };
}

async function listByTenant(tenantId) {
  const rows = await query(
    "SELECT id, name, description, triggers_json FROM modes WHERE tenant_id = ? ORDER BY created_at ASC",
    [tenantId]
  );
  return rows.map(shape);
}

async function get(tenantId, modeId) {
  const rows = await query(
    "SELECT id, name, description, triggers_json FROM modes WHERE id = ? AND tenant_id = ? LIMIT 1",
    [modeId, tenantId]
  );
  return shape(rows[0]);
}

async function create({ id, tenantId, name, description, triggers }) {
  await query(
    "INSERT INTO modes (id, tenant_id, name, description, triggers_json) VALUES (?, ?, ?, ?, ?)",
    [id, tenantId, name, description || "", JSON.stringify(triggers || [])]
  );
  return get(tenantId, id);
}

async function update(tenantId, modeId, { name, description, triggers }) {
  const sets = [];
  const params = [];
  if (name !== undefined) {
    sets.push("name = ?");
    params.push(name);
  }
  if (description !== undefined) {
    sets.push("description = ?");
    params.push(description || "");
  }
  if (triggers !== undefined) {
    sets.push("triggers_json = ?");
    params.push(JSON.stringify(triggers || []));
  }
  if (!sets.length) return get(tenantId, modeId);
  params.push(modeId, tenantId);
  await query(`UPDATE modes SET ${sets.join(", ")} WHERE id = ? AND tenant_id = ?`, params);
  return get(tenantId, modeId);
}

async function remove(tenantId, modeId) {
  const result = await query("DELETE FROM modes WHERE id = ? AND tenant_id = ?", [
    modeId,
    tenantId,
  ]);
  return result.affectedRows > 0;
}

async function usageByTenant(tenantId) {
  const rows = await query(
    "SELECT ue.kind, SUM(ue.amount) AS amount FROM usage_events ue JOIN users u ON u.id = ue.user_id WHERE u.tenant_id = ? AND ue.kind LIKE 'mode:%' GROUP BY ue.kind",
    [tenantId]
  );
  const map = {};
  for (const row of rows) {
    map[String(row.kind).slice("mode:".length)] = Number(row.amount);
  }
  return map;
}

module.exports = { listByTenant, get, create, update, remove, usageByTenant };
