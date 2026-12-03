const jwt = require("jsonwebtoken");

const SECRET = process.env.ACCESS_TOKEN_SECRET || "dev-access-secret-change-me";
const TTL = Number(process.env.ACCESS_TTL_SEC || 900);

function signAccess(claims) {
  return jwt.sign({ ...claims, authTime: Math.floor(Date.now() / 1000) }, SECRET, {
    expiresIn: TTL,
  });
}

function verifyAccess(token) {
  return jwt.verify(token, SECRET);
}

module.exports = { signAccess, verifyAccess, accessTtl: TTL };
