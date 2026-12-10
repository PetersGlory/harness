const { query } = require("../utils/db");

function parseTriggers(raw) {
  try {
    const parsed = JSON.parse(raw || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function listByTenant(tenantId) {
  const rows = await query(
    "SELECT id, name, description, triggers_json FROM modes WHERE tenant_id = ? ORDER BY created_at ASC",
    [tenantId]
  );
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    description: row.description || "",
    triggers: parseTriggers(row.triggers_json),
  }));
}

module.exports = { listByTenant };
