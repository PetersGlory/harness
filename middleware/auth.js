const { verifyAccess } = require("../utils/jwt");
const authModel = require("../models/authModel");

const ADMIN_ROLES = new Set(["admin", "owner"]);

async function requireAdmin(req, res, next) {
  try {
    const header = req.headers.authorization || "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    if (!token) {
      return res.status(401).json({ error: "Bearer token required" });
    }

    let claims;
    try {
      claims = verifyAccess(token);
    } catch {
      return res.status(401).json({ error: "Invalid access token" });
    }
    if (claims.kind !== "admin") {
      return res.status(403).json({ error: "Admin token required" });
    }

    const user = await authModel.findUserById(claims.sub);
    if (!user || user.status !== "active" || !ADMIN_ROLES.has(user.role)) {
      return res.status(403).json({ error: "Admin access required" });
    }

    req.auth = { ...claims, role: user.role };
    return next();
  } catch (err) {
    console.error("admin auth failed", err.message);
    return res.status(500).json({ error: "Internal error" });
  }
}

function tenantScope(req, res, next) {
  const tenantId = req.params.tenantId;
  if (!tenantId) return next();
  if (req.auth.tenantId !== tenantId && req.auth.role !== "owner") {
    return res.status(403).json({ error: "Tenant access denied" });
  }
  return next();
}

module.exports = { requireAdmin, tenantScope, ADMIN_ROLES };
