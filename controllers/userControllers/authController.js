const authModel = require("../../models/authModel");
const { issueTokenPair } = require("../../services/tokenService");
const { hashPassword, verifyPassword, randomCode, randomToken, hashToken, uuid } = require("../../utils/security");
const { isAllowedRedirect, isNonEmptyString } = require("../../utils/validate");
const { audit } = require("../../utils/audit");

const AUTH_CODE_TTL = Number(process.env.AUTH_CODE_TTL_SEC || 60);
const RESET_TTL_MIN = Number(process.env.PASSWORD_RESET_TTL_MIN || 30);
const MIN_PASSWORD = 12;

async function authorize(req, res) {
  try {
    const { email, password, redirectUri } = req.body || {};
    if (!isNonEmptyString(email) || !isNonEmptyString(password)) {
      return res.status(400).json({ error: "email and password are required" });
    }
    if (!isAllowedRedirect(redirectUri)) {
      return res.status(400).json({ error: "redirectUri is not allowed" });
    }

    const user = await authModel.findUserByEmail(email);
    const valid =
      user &&
      user.status === "active" &&
      (await verifyPassword(password, user.password_hash));

    if (!valid) {
      await audit({ action: "auth.authorize.failed", target: email });
      return res.status(401).json({ error: "Invalid credentials" });
    }

    const code = randomCode();
    await authModel.createAuthCode({
      id: uuid(),
      userId: user.id,
      kind: "desktop",
      codeHash: hashToken(code),
      redirectUri,
      expiresAt: new Date(Date.now() + AUTH_CODE_TTL * 1000),
    });

    await audit({
      tenantId: user.tenant_id,
      actorId: user.id,
      action: "auth.authorize",
      target: user.email,
      meta: { redirectUri },
    });

    return res.json({ code });
  } catch (err) {
    console.error("authorize failed", err);
    return res.status(500).json({ error: "Internal error" });
  }
}

async function token(req, res) {
  try {
    const { code } = req.body || {};
    if (!isNonEmptyString(code)) {
      return res.status(400).json({ error: "code is required" });
    }

    const authCode = await authModel.consumeAuthCode(hashToken(code));
    if (!authCode) {
      return res.status(401).json({ error: "Invalid or expired code" });
    }

    const user = await authModel.findUserById(authCode.user_id);
    if (!user || user.status !== "active") {
      return res.status(401).json({ error: "Account is not active" });
    }

    const pair = await issueTokenPair(user, "desktop");
    await audit({
      tenantId: user.tenant_id,
      actorId: user.id,
      action: "auth.token",
      target: user.email,
    });
    return res.json(pair);
  } catch (err) {
    console.error("token failed", err);
    return res.status(500).json({ error: "Internal error" });
  }
}

async function refresh(req, res) {
  try {
    const { refreshToken } = req.body || {};
    if (!isNonEmptyString(refreshToken)) {
      return res.status(400).json({ error: "refreshToken is required" });
    }

    const row = await authModel.consumeRefreshToken(hashToken(refreshToken), "desktop");
    if (!row) {
      return res.status(401).json({ error: "Invalid refresh token" });
    }

    const user = await authModel.findUserById(row.user_id);
    if (!user || user.status !== "active") {
      return res.status(401).json({ error: "Account is not active" });
    }

    return res.json(await issueTokenPair(user, "desktop", row.id));
  } catch (err) {
    console.error("refresh failed", err);
    return res.status(500).json({ error: "Internal error" });
  }
}

async function logout(req, res) {
  try {
    const { refreshToken } = req.body || {};
    if (isNonEmptyString(refreshToken)) {
      await authModel.revokeRefreshByHash(hashToken(refreshToken), "desktop");
    }
    return res.json({ ok: true });
  } catch (err) {
    console.error("logout failed", err);
    return res.status(500).json({ error: "Internal error" });
  }
}

async function forgotPassword(req, res) {
  try {
    const { email } = req.body || {};
    if (isNonEmptyString(email)) {
      const user = await authModel.findUserByEmail(email);
      if (user) {
        const token = randomToken();
        await authModel.createPasswordReset({
          id: uuid(),
          userId: user.id,
          tokenHash: hashToken(token),
          expiresAt: new Date(Date.now() + RESET_TTL_MIN * 60 * 1000),
        });
        await audit({
          tenantId: user.tenant_id,
          actorId: user.id,
          action: "auth.forgot_password",
          target: user.email,
        });
        if (process.env.NODE_ENV !== "production") {
          console.log(`password reset token for ${user.email}: ${token}`);
        }
      }
    }
    return res.status(202).json({ ok: true });
  } catch (err) {
    console.error("forgotPassword failed", err);
    return res.status(202).json({ ok: true });
  }
}

async function resetPassword(req, res) {
  try {
    const { token, password } = req.body || {};
    if (!isNonEmptyString(token) || !isNonEmptyString(password)) {
      return res.status(400).json({ error: "token and password are required" });
    }
    if (password.length < MIN_PASSWORD) {
      return res
        .status(400)
        .json({ error: `password must be at least ${MIN_PASSWORD} characters` });
    }

    const row = await authModel.consumePasswordReset(hashToken(token));
    if (!row) {
      return res.status(400).json({ error: "Invalid or expired token" });
    }

    await authModel.updateUserPassword(row.user_id, await hashPassword(password));
    await authModel.revokeAllUserRefresh(row.user_id);
    await audit({
      actorId: row.user_id,
      action: "auth.reset_password",
      target: row.user_id,
    });
    return res.json({ ok: true });
  } catch (err) {
    console.error("resetPassword failed", err);
    return res.status(500).json({ error: "Internal error" });
  }
}

async function supportExchange(req, res) {
  try {
    const { handoffToken } = req.body || {};
    if (!isNonEmptyString(handoffToken)) {
      return res.status(400).json({ error: "handoffToken is required" });
    }

    const row = await authModel.consumeSupportHandoff(hashToken(handoffToken));
    if (!row) {
      return res.status(401).json({ error: "Invalid handoff token" });
    }

    const user = await authModel.findUserById(row.target_user_id);
    if (!user || user.status !== "active") {
      return res.status(401).json({ error: "Account is not active" });
    }

    const pair = await issueTokenPair(user, "desktop");
    await audit({
      tenantId: user.tenant_id,
      actorId: row.actor_user_id,
      action: "support.exchange",
      target: user.email,
    });
    return res.json(pair);
  } catch (err) {
    console.error("supportExchange failed", err);
    return res.status(500).json({ error: "Internal error" });
  }
}

module.exports = {
  authorize,
  token,
  refresh,
  logout,
  forgotPassword,
  resetPassword,
  supportExchange,
};
