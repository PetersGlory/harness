const jwt = require("jsonwebtoken");

const SECRET = process.env.ACCESS_TOKEN_SECRET || "dev-access-secret-change-me";
const TTL = Number(process.env.ACCESS_TTL_SEC || 900);

function signAccess(claims) {
  const now = Math.floor(Date.now() / 1000);
  return jwt.sign(
    {
      ...claims,
      authTime: claims.authTime || now,
      stepUpAt: claims.stepUpAt || null,
    },
    SECRET,
    { expiresIn: TTL }
  );
}

function verifyAccess(token) {
  return jwt.verify(token, SECRET);
}

function isStepUpFresh(claims, maxAgeSec = 300) {
  if (!claims || !claims.stepUpAt) return false;
  const now = Math.floor(Date.now() / 1000);
  return now - Number(claims.stepUpAt) <= maxAgeSec;
}

module.exports = { signAccess, verifyAccess, accessTtl: TTL, isStepUpFresh };
