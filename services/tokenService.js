const authModel = require("../models/authModel");
const sessionModel = require("../models/sessionModel");
const { signAccess, accessTtl } = require("../utils/jwt");
const { randomToken, hashToken, uuid } = require("../utils/security");

async function issueTokenPair(user, kind, rotatedFrom, context = {}) {
  const accessToken = signAccess({
    sub: user.id,
    tenantId: user.tenant_id,
    email: user.email,
    kind,
  });

  const refreshToken = randomToken();
  const refreshId = uuid();
  const refreshTtlDays = Number(process.env.REFRESH_TTL_DAYS || 30);
  const expiresAt = new Date(Date.now() + refreshTtlDays * 24 * 60 * 60 * 1000);

  await authModel.createRefreshToken({
    id: refreshId,
    userId: user.id,
    kind,
    tokenHash: hashToken(refreshToken),
    expiresAt,
    rotatedFrom,
  });

  await sessionModel.create({
    id: uuid(),
    userId: user.id,
    kind,
    deviceId: context.deviceId || null,
    refreshId,
    ip: context.ip || null,
    userAgent: context.userAgent || null,
  });

  return {
    accessToken,
    refreshToken,
    expiresInSec: accessTtl,
    tenantId: user.tenant_id,
    userId: user.id,
    email: user.email,
  };
}

module.exports = { issueTokenPair };
