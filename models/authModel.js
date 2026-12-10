const { query, withTransaction } = require("../utils/db");

async function findUserByEmail(email) {
  const rows = await query("SELECT * FROM users WHERE email = ? LIMIT 1", [email]);
  return rows[0] || null;
}

async function findUserById(id) {
  const rows = await query("SELECT * FROM users WHERE id = ? LIMIT 1", [id]);
  return rows[0] || null;
}

async function updateUserPassword(userId, passwordHash) {
  await query("UPDATE users SET password_hash = ? WHERE id = ?", [
    passwordHash,
    userId,
  ]);
}

async function createAuthCode({
  id,
  userId,
  kind,
  codeHash,
  redirectUri,
  expiresAt,
  codeChallenge,
  codeChallengeMethod,
}) {
  await query(
    "INSERT INTO auth_codes (id, user_id, kind, code_hash, redirect_uri, expires_at, code_challenge, code_challenge_method) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    [
      id,
      userId,
      kind,
      codeHash,
      redirectUri,
      expiresAt,
      codeChallenge || null,
      codeChallengeMethod || null,
    ]
  );
}

async function findAuthCode(codeHash) {
  const rows = await query(
    "SELECT * FROM auth_codes WHERE code_hash = ? AND used_at IS NULL AND expires_at > NOW() LIMIT 1",
    [codeHash]
  );
  return rows[0] || null;
}

function consumeAuthCode(codeHash) {
  return withTransaction(async (conn) => {
    const [rows] = await conn.query(
      "SELECT * FROM auth_codes WHERE code_hash = ? AND used_at IS NULL AND expires_at > NOW() FOR UPDATE",
      [codeHash]
    );
    const row = rows[0];
    if (!row) return null;
    await conn.query("UPDATE auth_codes SET used_at = NOW() WHERE id = ?", [row.id]);
    return row;
  });
}

async function createRefreshToken({ id, userId, kind, tokenHash, expiresAt, rotatedFrom }) {
  await query(
    "INSERT INTO refresh_tokens (id, user_id, kind, token_hash, expires_at, rotated_from) VALUES (?, ?, ?, ?, ?, ?)",
    [id, userId, kind, tokenHash, expiresAt, rotatedFrom || null]
  );
}

function consumeRefreshToken(tokenHash, kind) {
  return withTransaction(async (conn) => {
    const [rows] = await conn.query(
      "SELECT * FROM refresh_tokens WHERE token_hash = ? AND kind = ? AND revoked_at IS NULL AND expires_at > NOW() FOR UPDATE",
      [tokenHash, kind]
    );
    const row = rows[0];
    if (!row) return null;
    await conn.query("UPDATE refresh_tokens SET revoked_at = NOW() WHERE id = ?", [row.id]);
    return row;
  });
}

async function revokeRefreshByHash(tokenHash, kind) {
  await query(
    "UPDATE refresh_tokens SET revoked_at = NOW() WHERE token_hash = ? AND kind = ? AND revoked_at IS NULL",
    [tokenHash, kind]
  );
}

async function revokeAllUserRefresh(userId) {
  await query(
    "UPDATE refresh_tokens SET revoked_at = NOW() WHERE user_id = ? AND revoked_at IS NULL",
    [userId]
  );
}

async function createPasswordReset({ id, userId, tokenHash, expiresAt }) {
  await query(
    "INSERT INTO password_resets (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)",
    [id, userId, tokenHash, expiresAt]
  );
}

function consumePasswordReset(tokenHash) {
  return withTransaction(async (conn) => {
    const [rows] = await conn.query(
      "SELECT * FROM password_resets WHERE token_hash = ? AND used_at IS NULL AND expires_at > NOW() FOR UPDATE",
      [tokenHash]
    );
    const row = rows[0];
    if (!row) return null;
    await conn.query("UPDATE password_resets SET used_at = NOW() WHERE id = ?", [row.id]);
    return row;
  });
}

async function createSupportHandoff({ id, tokenHash, targetUserId, actorUserId, expiresAt }) {
  await query(
    "INSERT INTO support_handoffs (id, token_hash, target_user_id, actor_user_id, expires_at) VALUES (?, ?, ?, ?, ?)",
    [id, tokenHash, targetUserId, actorUserId || null, expiresAt]
  );
}

function consumeSupportHandoff(tokenHash) {
  return withTransaction(async (conn) => {
    const [rows] = await conn.query(
      "SELECT * FROM support_handoffs WHERE token_hash = ? AND used_at IS NULL AND expires_at > NOW() FOR UPDATE",
      [tokenHash]
    );
    const row = rows[0];
    if (!row) return null;
    await conn.query("UPDATE support_handoffs SET used_at = NOW() WHERE id = ?", [row.id]);
    return row;
  });
}

module.exports = {
  findUserByEmail,
  findUserById,
  updateUserPassword,
  createAuthCode,
  findAuthCode,
  consumeAuthCode,
  createRefreshToken,
  consumeRefreshToken,
  revokeRefreshByHash,
  revokeAllUserRefresh,
  createPasswordReset,
  consumePasswordReset,
  createSupportHandoff,
  consumeSupportHandoff,
};
