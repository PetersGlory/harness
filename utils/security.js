const crypto = require("crypto");
const bcrypt = require("bcryptjs");

const PEPPER = process.env.REFRESH_TOKEN_PEPPER || "dev-pepper-change-me";
const BCRYPT_ROUNDS = Number(process.env.BCRYPT_ROUNDS || 10);

function hashPassword(plain) {
  return bcrypt.hash(plain, BCRYPT_ROUNDS);
}

function verifyPassword(plain, hash) {
  return bcrypt.compare(plain, hash);
}

function randomToken() {
  return crypto.randomBytes(32).toString("base64url");
}

function randomCode() {
  return crypto.randomBytes(24).toString("hex");
}

function hashToken(token) {
  return crypto.createHmac("sha256", PEPPER).update(String(token)).digest("hex");
}

function uuid() {
  return crypto.randomUUID();
}

module.exports = {
  hashPassword,
  verifyPassword,
  randomToken,
  randomCode,
  hashToken,
  uuid,
};
