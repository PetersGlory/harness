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

  console.log("seeded tenant", tenant.id);
  console.log("seeded admin", admin.email);
  console.log("seeded user", user.email);
  await pool.end();
}

run().catch((err) => {
  console.error("seed failed:", err.message);
  process.exit(1);
});
