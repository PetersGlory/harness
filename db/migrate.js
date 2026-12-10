require("dotenv").config();

const fs = require("fs");
const path = require("path");
const { pool } = require("../utils/db");

async function migrate({ closePool = true } = {}) {
  const dir = path.join(__dirname, "migrations");
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort();

  await pool.query(
    "CREATE TABLE IF NOT EXISTS schema_migrations (name VARCHAR(255) PRIMARY KEY, applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)"
  );

  for (const file of files) {
    const [applied] = await pool.query(
      "SELECT 1 FROM schema_migrations WHERE name = ?",
      [file]
    );
    if (applied.length) continue;

    const sql = fs.readFileSync(path.join(dir, file), "utf8");
    const statements = sql
      .split(/;\s*(?:\r?\n|$)/)
      .map((s) => s.trim())
      .filter(Boolean);

    for (const statement of statements) {
      await pool.query(statement);
    }

    await pool.query("INSERT INTO schema_migrations (name) VALUES (?)", [file]);
    console.log(`applied ${file}`);
  }

  if (closePool) await pool.end();
}

if (require.main === module) {
  migrate().catch((err) => {
    console.error("migration failed:", err.message);
    process.exit(1);
  });
}

module.exports = { migrate };
