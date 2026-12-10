const crypto = require("crypto");
const { query, withTransaction } = require("../utils/db");

const GENESIS = "0".repeat(64);

function atSeconds(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  const time = date.getTime();
  return Number.isNaN(time) ? null : Math.floor(time / 1000);
}

function canonical(row) {
  return JSON.stringify([
    row.tenant_id ?? null,
    row.actor_id ?? null,
    row.action ?? null,
    row.target ?? null,
    row.at_seconds !== undefined ? row.at_seconds : atSeconds(row.at),
    row.meta_json ?? null,
  ]);
}

function hashOf(prevHash, row) {
  return crypto
    .createHash("sha256")
    .update(String(prevHash) + canonical(row))
    .digest("hex");
}

function append({ tenantId, actorId, action, target, meta }) {
  return withTransaction(async (conn) => {
    const at = new Date();
    const metaJson = meta ? JSON.stringify(meta) : null;
    const tenant = tenantId || null;

    const [prevRows] = await conn.query(
      "SELECT id, hash FROM audit_log WHERE tenant_id <=> ? ORDER BY id DESC LIMIT 1 FOR UPDATE",
      [tenant]
    );
    const prevHash = (prevRows[0] && prevRows[0].hash) || GENESIS;

    const row = {
      tenant_id: tenant,
      actor_id: actorId || null,
      action,
      target: target || null,
      at,
      meta_json: metaJson,
    };
    const hash = hashOf(prevHash, row);

    const [result] = await conn.query(
      "INSERT INTO audit_log (tenant_id, actor_id, action, target, at, meta_json, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [row.tenant_id, row.actor_id, row.action, row.target, at, metaJson, prevHash, hash]
    );
    return Number(result.insertId);
  });
}

async function verifyTenant(tenantId) {
  const tenant = tenantId || null;
  const rows = await query(
    "SELECT id, tenant_id, actor_id, action, target, at, meta_json, prev_hash, hash FROM audit_log WHERE tenant_id <=> ? ORDER BY id ASC",
    [tenant]
  );

  let prev = GENESIS;
  let checked = 0;
  let skipped = 0;

  for (const row of rows) {
    if (!row.hash) {
      skipped += 1;
      continue;
    }
    if (row.prev_hash !== prev) {
      return { ok: false, checked, skipped, brokenAt: Number(row.id), reason: "prev_mismatch" };
    }
    const expected = hashOf(prev, row);
    if (expected !== row.hash) {
      return { ok: false, checked, skipped, brokenAt: Number(row.id), reason: "hash_mismatch" };
    }
    prev = row.hash;
    checked += 1;
  }

  return { ok: true, checked, skipped, head: prev };
}

module.exports = { GENESIS, append, verifyTenant };
