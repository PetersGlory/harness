require("dotenv").config();

const { query, pool } = require("../utils/db");
const { hashPassword, uuid } = require("../utils/security");

async function ensureTenant(name) {
  const rows = await query("SELECT * FROM tenants WHERE name = ? LIMIT 1", [name]);
  if (rows[0]) return rows[0];
  const id = uuid();
  await query("INSERT INTO tenants (id, name) VALUES (?, ?)", [id, name]);
  return { id, name };
}

async function ensureUser({ tenantId, email, password, displayName, role }) {
  const rows = await query(
    "SELECT * FROM users WHERE tenant_id = ? AND email = ? LIMIT 1",
    [tenantId, email]
  );
  if (rows[0]) return rows[0];
  const id = uuid();
  const passwordHash = await hashPassword(password);
  await query(
    "INSERT INTO users (id, tenant_id, email, password_hash, display_name, role) VALUES (?, ?, ?, ?, ?, ?)",
    [id, tenantId, email, passwordHash, displayName, role]
  );
  return { id, tenant_id: tenantId, email, display_name: displayName, role };
}

async function ensureMode(tenantId, name, description, triggers, instructions, enabled = true) {
  const rows = await query(
    "SELECT * FROM modes WHERE tenant_id = ? AND name = ? LIMIT 1",
    [tenantId, name]
  );
  if (rows[0]) return rows[0];
  const id = uuid();
  await query(
    "INSERT INTO modes (id, tenant_id, name, description, triggers_json, instructions, enabled) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [id, tenantId, name, description, JSON.stringify(triggers || []), instructions || "", enabled ? 1 : 0]
  );
  return { id, name };
}

async function ensurePolicy(tenantId) {
  const rows = await query(
    "SELECT * FROM policies WHERE tenant_id = ? ORDER BY version ASC LIMIT 1",
    [tenantId]
  );
  if (rows[0]) return rows[0];
  const id = uuid();
  await query(
    "INSERT INTO policies (id, tenant_id, version, document_json, status) VALUES (?, ?, 1, ?, 'draft')",
    [id, tenantId, JSON.stringify({})]
  );
  return { id, version: 1 };
}

async function run() {
  const tenant = await ensureTenant(process.env.SEED_TENANT_NAME || "Default Tenant");

  const admin = await ensureUser({
    tenantId: tenant.id,
    email: process.env.SEED_ADMIN_EMAIL || "admin@example.com",
    password: process.env.SEED_ADMIN_PASSWORD || "ChangeMe123!",
    displayName: "Administrator",
    role: "admin",
  });

  const user = await ensureUser({
    tenantId: tenant.id,
    email: process.env.SEED_USER_EMAIL || "user@example.com",
    password: process.env.SEED_USER_PASSWORD || "ChangeMe123!",
    displayName: "Demo User",
    role: "member",
  });

  await ensureMode(
    tenant.id,
    "Summarise",
    "Condense long content into key points",
    ["summarize", "summarise", "summary"],
    "Focus on the most important facts, decisions, and action items. Keep the summary concise and structured."
  );
  await ensureMode(
    tenant.id,
    "Document Review",
    "Review documents for risks and open questions",
    ["review", "analyse", "analyze", "document"],
    "Read the supplied material carefully, call out risks and gaps, and list concrete questions or next steps."
  );
  await ensureMode(
    tenant.id,
    "Plan",
    "Turn a goal into a clear, ordered plan",
    ["plan", "steps", "roadmap"],
    "Break the request into clear, ordered steps with dependencies and a practical first action."
  );
  const policy = await ensurePolicy(tenant.id);

  console.log("seeded tenant", tenant.id);
  console.log("seeded admin", admin.email);
  console.log("seeded user", user.email);
  console.log("seeded default policy", policy.id);
  await pool.end();
}

run().catch((err) => {
  console.error("seed failed:", err.message);
  process.exit(1);
});
