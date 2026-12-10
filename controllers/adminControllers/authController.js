const authModel = require("../../models/authModel");
const sessionModel = require("../../models/sessionModel");
const { issueTokenPair } = require("../../services/tokenService");
const { verifyPassword, hashToken } = require("../../utils/security");
const { signAccess, verifyAccess, accessTtl } = require("../../utils/jwt");
const { isNonEmptyString } = require("../../utils/validate");
const { audit } = require("../../utils/audit");

const ADMIN_ROLES = new Set(["admin", "owner"]);

async function login(req, res) {
  try {
    const { email, password } = req.body || {};
    if (!isNonEmptyString(email) || !isNonEmptyString(password)) {
      return res.status(400).json({ error: "email and password are required" });
    }

    const user = await authModel.findUserByEmail(email);
    const valid =
      user &&
      user.status === "active" &&
      ADMIN_ROLES.has(user.role) &&
      (await verifyPassword(password, user.password_hash));

    if (!valid) {
      await audit({ action: "admin.login.failed", target: email });
      return res.status(401).json({ error: "Invalid credentials" });
    }

    const pair = await issueTokenPair(user, "admin", null, sessionModel.requestContext(req));
    await audit({
      tenantId: user.tenant_id,
      actorId: user.id,
      action: "admin.login",
      target: user.email,
    });
    return res.json(pair);
  } catch (err) {
    console.error("admin login failed", err);
    return res.status(500).json({ error: "Internal error" });
  }
}

async function refresh(req, res) {
  try {
    const { refreshToken } = req.body || {};
    if (!isNonEmptyString(refreshToken)) {
      return res.status(400).json({ error: "refreshToken is required" });
    }

    const row = await authModel.consumeRefreshToken(hashToken(refreshToken), "admin");
    if (!row) {
      return res.status(401).json({ error: "Invalid refresh token" });
    }

    const user = await authModel.findUserById(row.user_id);
    if (!user || user.status !== "active" || !ADMIN_ROLES.has(user.role)) {
      return res.status(401).json({ error: "Account is not permitted" });
    }

    await sessionModel.revokeByRefreshId(row.id);
    return res.json(
      await issueTokenPair(user, "admin", row.id, sessionModel.requestContext(req))
    );
  } catch (err) {
    console.error("admin refresh failed", err);
    return res.status(500).json({ error: "Internal error" });
  }
}

async function logout(req, res) {
  try {
    const { refreshToken } = req.body || {};
    if (isNonEmptyString(refreshToken)) {
      const tokenHash = hashToken(refreshToken);
      await authModel.revokeRefreshByHash(tokenHash, "admin");
      await sessionModel.revokeByRefreshHash(tokenHash, "admin");
    }
    return res.json({ ok: true });
  } catch (err) {
    console.error("admin logout failed", err);
    return res.status(500).json({ error: "Internal error" });
  }
}

async function stepUp(req, res) {
  try {
    const header = req.headers.authorization || "";
    const accessToken = header.startsWith("Bearer ") ? header.slice(7) : "";
    if (!accessToken) {
      return res.status(401).json({ error: "Bearer token required" });
    }

    let claims;
    try {
      claims = verifyAccess(accessToken);
    } catch {
      return res.status(401).json({ error: "Invalid access token" });
    }
    if (claims.kind !== "admin") {
      return res.status(403).json({ error: "Admin token required" });
    }

    const { password } = req.body || {};
    if (!isNonEmptyString(password)) {
      return res.status(400).json({ error: "password is required" });
    }

    const user = await authModel.findUserById(claims.sub);
    if (!user || !(await verifyPassword(password, user.password_hash))) {
      await audit({
        tenantId: claims.tenantId,
        actorId: claims.sub,
        action: "admin.step_up.failed",
        target: claims.email,
      });
      return res.status(401).json({ error: "Invalid credentials" });
    }

    const renewed = signAccess({
      sub: user.id,
      tenantId: user.tenant_id,
      email: user.email,
      kind: "admin",
      authTime: claims.authTime,
      stepUpAt: Math.floor(Date.now() / 1000),
    });
    await audit({
      tenantId: user.tenant_id,
      actorId: user.id,
      action: "admin.step_up",
      target: user.email,
    });
    return res.json({ ok: true, accessToken: renewed, expiresInSec: accessTtl });
  } catch (err) {
    console.error("admin step-up failed", err);
    return res.status(500).json({ error: "Internal error" });
  }
}

module.exports = { login, refresh, logout, stepUp };
