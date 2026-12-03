const authModel = require("../models/authModel");
const { signAccess, accessTtl } = require("../utils/jwt");
const { randomToken, hashToken, uuid } = require("../utils/security");

async function issueTokenPair(user, kind, rotatedFrom) {
  const accessToken = signAccess({
    sub: user.id,
    tenantId: user.tenant_id,
    email: user.email,
    kind,
  });

  const refreshToken = randomToken();
  const refreshTtlDays = Number(process.env.REFRESH_TTL_DAYS || 30);
  const expiresAt = new Date(Date.now() + refreshTtlDays * 24 * 60 * 60 * 1000);

  await authModel.createRefreshToken({
    id: uuid(),
    userId: user.id,
    kind,
    tokenHash: hashToken(refreshToken),
    expiresAt,
    rotatedFrom,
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
