const userModel = require("../../models/userModel");
const sessionModel = require("../../models/sessionModel");
const authModel = require("../../models/authModel");
const groupModel = require("../../models/groupModel");
const deviceModel = require("../../models/deviceModel");
const modeModel = require("../../models/modeModel");
const policyModel = require("../../models/policyModel");
const enrollmentModel = require("../../models/enrollmentModel");
const { query } = require("../../utils/db");
const { audit } = require("../../utils/audit");
const { uuid, randomToken, hashToken, hashPassword } = require("../../utils/security");
const { isNonEmptyString } = require("../../utils/validate");

const ROLES = new Set(["owner", "admin", "member"]);
const STATUSES = new Set(["active", "suspended"]);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PASSWORD_MIN = 12;
const SUPPORT_HANDOFF_TTL_MS = 5 * 60 * 1000;

function validatePassword(password) {
  if (typeof password !== "string" || password.length < PASSWORD_MIN) {
    return `password must be at least ${PASSWORD_MIN} characters`;
  }
  return null;
}

function mapUser(row) {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    email: row.email,
    displayName: row.display_name,
    status: row.status,
    role: row.role,
    createdAt: row.created_at,
  };
}

function mapGroup(row) {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    name: row.name,
    hostUserId: row.host_user_id,
    agentMuted: Boolean(row.agent_muted),
    memberPolicy: row.member_policy,
    createdAt: row.created_at,
  };
}

function route(handler) {
  return async (req, res) => {
    try {
      await handler(req, res);
    } catch (err) {
      console.error("admin write failed", err.message);
      res.status(500).json({ error: "Internal error" });
    }
  };
}

const listPolicies = route(async (req, res) => {
  res.json(await policyModel.listByTenant(req.params.tenantId));
});

const getPolicy = route(async (req, res) => {
  const policy = await policyModel.get(req.params.tenantId, req.params.policyId);
  if (!policy) return res.status(404).json({ error: "Policy not found" });
  return res.json(policy);
});

const createPolicy = route(async (req, res) => {
  const document = req.body?.document;
  if (document !== undefined && (typeof document !== "object" || Array.isArray(document))) {
    return res.status(400).json({ error: "document must be an object" });
  }
  const policy = await policyModel.createDraft({
    id: uuid(),
    tenantId: req.params.tenantId,
    document: document || {},
    createdBy: req.auth.sub,
  });
  await audit({
    tenantId: req.params.tenantId,
    actorId: req.auth.sub,
    action: "policy.create",
    target: policy.id,
    meta: { version: policy.version },
  });
  return res.status(201).json(policy);
});

const publishPolicy = route(async (req, res) => {
  const existing = await policyModel.get(req.params.tenantId, req.params.policyId);
  if (!existing) return res.status(404).json({ error: "Policy not found" });
  if (existing.status === "published") {
    return res.status(409).json({ error: "Policy already published" });
  }
  const policy = await policyModel.publish(req.params.policyId, req.params.tenantId);
  await audit({
    tenantId: req.params.tenantId,
    actorId: req.auth.sub,
    action: "policy.publish",
    target: req.params.policyId,
    meta: { version: policy.version },
  });
  return res.json(policy);
});

const listEnrollment = route(async (req, res) => {
  const rows = await enrollmentModel.listByTenant(req.params.tenantId);
  res.json(
    rows.map((row) => ({
      id: row.id,
      createdBy: row.created_by,
      expiresAt: row.expires_at,
      usedAt: row.used_at,
      createdAt: row.created_at,
    }))
  );
});

const createEnrollment = route(async (req, res) => {
  const days = Number(req.body?.expiresInDays);
  const expiresAt = Number.isFinite(days) && days > 0
    ? new Date(Date.now() + days * 24 * 60 * 60 * 1000)
    : null;
  const token = randomToken();
  const id = uuid();
  await enrollmentModel.create({
    id,
    tenantId: req.params.tenantId,
    tokenHash: hashToken(token),
    createdBy: req.auth.sub,
    expiresAt,
  });
  await audit({
    tenantId: req.params.tenantId,
    actorId: req.auth.sub,
    action: "enrollment.create",
    target: id,
    meta: { expiresAt },
  });
  return res.status(201).json({ id, token, expiresAt });
});

const revokeEnrollment = route(async (req, res) => {
  const rows = await enrollmentModel.listByTenant(req.params.tenantId);
  const target = rows.find((row) => row.id === req.params.enrollmentId);
  if (!target) return res.status(404).json({ error: "Enrollment token not found" });
  await enrollmentModel.revoke(req.params.enrollmentId, req.params.tenantId);
  await audit({
    tenantId: req.params.tenantId,
    actorId: req.auth.sub,
    action: "enrollment.revoke",
    target: req.params.enrollmentId,
  });
  return res.json({ ok: true });
});

const updateUser = route(async (req, res) => {
  const { tenantId, userId } = req.params;
  const user = await userModel.get(tenantId, userId);
  if (!user) return res.status(404).json({ error: "User not found" });

  const { displayName, status, role } = req.body || {};
  if (status !== undefined && !STATUSES.has(status)) {
    return res.status(400).json({ error: "status must be active or suspended" });
  }
  if (role !== undefined && !ROLES.has(role)) {
    return res.status(400).json({ error: "role must be owner, admin or member" });
  }
  if (displayName !== undefined && displayName !== null && typeof displayName !== "string") {
    return res.status(400).json({ error: "displayName must be a string" });
  }

  await userModel.updateAdmin(tenantId, userId, { displayName, status, role });
  if (status && status !== "active") {
    await sessionModel.revokeAllForUser(userId);
    await authModel.revokeAllUserRefresh(userId);
  }
  await audit({
    tenantId,
    actorId: req.auth.sub,
    action: "user.update",
    target: userId,
    meta: { status, role, displayName },
  });
  const updated = await userModel.get(tenantId, userId);
  return res.json(mapUser(updated));
});

const createGroup = route(async (req, res) => {
  const { name, hostUserId, memberPolicy } = req.body || {};
  if (!isNonEmptyString(name)) {
    return res.status(400).json({ error: "name is required" });
  }
  if (hostUserId) {
    const host = await userModel.get(req.params.tenantId, hostUserId);
    if (!host) return res.status(400).json({ error: "hostUserId is not in this tenant" });
  }
  const id = uuid();
  await groupModel.create({
    id,
    tenantId: req.params.tenantId,
    name: name.trim(),
    hostUserId: hostUserId || null,
    memberPolicy,
  });
  await audit({
    tenantId: req.params.tenantId,
    actorId: req.auth.sub,
    action: "group.create",
    target: id,
    meta: { name: name.trim() },
  });
  const group = await groupModel.get(req.params.tenantId, id);
  return res.status(201).json(mapGroup(group));
});

const updateGroup = route(async (req, res) => {
  const { tenantId, groupId } = req.params;
  const group = await groupModel.get(tenantId, groupId);
  if (!group) return res.status(404).json({ error: "Group not found" });

  const { name, agentMuted, memberPolicy } = req.body || {};
  if (name !== undefined && !isNonEmptyString(name)) {
    return res.status(400).json({ error: "name must be a non-empty string" });
  }
  await groupModel.updateSettings(groupId, { name, agentMuted, memberPolicy }, tenantId);
  await audit({
    tenantId,
    actorId: req.auth.sub,
    action: "group.update",
    target: groupId,
    meta: { name, agentMuted, memberPolicy },
  });
  const updated = await groupModel.get(tenantId, groupId);
  return res.json(mapGroup(updated));
});

const revokeDevice = route(async (req, res) => {
  const rows = await deviceModel.listByTenant(req.params.tenantId);
  const target = rows.find((row) => row.id === req.params.deviceId);
  if (!target) return res.status(404).json({ error: "Device not found" });
  await deviceModel.revoke(req.params.deviceId, req.params.tenantId);
  await audit({
    tenantId: req.params.tenantId,
    actorId: req.auth.sub,
    action: "device.revoke",
    target: req.params.deviceId,
    meta: { userId: target.user_id },
  });
  return res.json({ ok: true });
});

async function addGroupsForUser(tenantId, userId, groups) {
  if (!Array.isArray(groups) || !groups.length) return null;
  for (const groupId of groups) {
    if (!isNonEmptyString(groupId)) return "groups must be an array of group ids";
    const group = await groupModel.get(tenantId, groupId);
    if (!group) return `group not found: ${groupId}`;
  }
  for (const groupId of groups) {
    await groupModel.addMember(groupId, tenantId, userId, "member");
  }
  return null;
}

async function createUserRecord(tenantId, body) {
  const email =
    typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
  if (!EMAIL_RE.test(email)) {
    return { error: "email is invalid", status: 400 };
  }
  if (body.role !== undefined && !ROLES.has(body.role)) {
    return { error: "role must be owner, admin or member", status: 400 };
  }
  if (
    body.displayName !== undefined &&
    body.displayName !== null &&
    typeof body.displayName !== "string"
  ) {
    return { error: "displayName must be a string", status: 400 };
  }
  if (body.password !== undefined) {
    const passwordError = validatePassword(body.password);
    if (passwordError) return { error: passwordError, status: 400 };
  }
  if (await userModel.findByEmail(tenantId, email)) {
    return { error: "User already exists", status: 409 };
  }

  const id = uuid();
  const passwordHash = body.password
    ? await hashPassword(body.password)
    : await hashPassword(randomToken());
  await userModel.create({
    id,
    tenantId,
    email,
    passwordHash,
    displayName: body.displayName,
    role: body.role,
  });

  const groupError = await addGroupsForUser(tenantId, id, body.groups);
  if (groupError) {
    await query("DELETE FROM users WHERE id = ? AND tenant_id = ?", [id, tenantId]);
    return { error: groupError, status: 400 };
  }
  return { id };
}

const createUser = route(async (req, res) => {
  const result = await createUserRecord(req.params.tenantId, req.body || {});
  if (result.error) return res.status(result.status).json({ error: result.error });
  await audit({
    tenantId: req.params.tenantId,
    actorId: req.auth.sub,
    action: "user.create",
    target: result.id,
    meta: { email: req.body?.email, role: req.body?.role },
  });
  const user = await userModel.get(req.params.tenantId, result.id);
  return res.status(201).json(mapUser(user));
});

const importUsers = route(async (req, res) => {
  const list = req.body?.users;
  if (!Array.isArray(list) || !list.length) {
    return res.status(400).json({ error: "users must be a non-empty array" });
  }
  if (list.length > 500) {
    return res.status(400).json({ error: "at most 500 users per import" });
  }

  const created = [];
  const errors = [];
  for (const entry of list) {
    const result = await createUserRecord(req.params.tenantId, entry || {});
    if (result.error) {
      errors.push({ email: entry?.email || null, error: result.error });
      continue;
    }
    created.push({ id: result.id, email: String(entry.email).trim().toLowerCase() });
  }

  await audit({
    tenantId: req.params.tenantId,
    actorId: req.auth.sub,
    action: "user.import",
    target: null,
    meta: { created: created.length, errors: errors.length },
  });
  return res.status(201).json({ created, errors });
});

const setUserPassword = route(async (req, res) => {
  const { tenantId, userId } = req.params;
  const user = await userModel.get(tenantId, userId);
  if (!user) return res.status(404).json({ error: "User not found" });

  const passwordError = validatePassword(req.body?.password);
  if (passwordError) return res.status(400).json({ error: passwordError });

  await userModel.updatePassword(tenantId, userId, await hashPassword(req.body.password));
  await sessionModel.revokeAllForUser(userId);
  await authModel.revokeAllUserRefresh(userId);
  await audit({
    tenantId,
    actorId: req.auth.sub,
    action: "user.password",
    target: userId,
  });
  return res.json({ ok: true });
});

const supportLogin = route(async (req, res) => {
  const { tenantId, userId } = req.params;
  const user = await userModel.get(tenantId, userId);
  if (!user) return res.status(404).json({ error: "User not found" });

  const handoffToken = randomToken();
  const expiresAt = new Date(Date.now() + SUPPORT_HANDOFF_TTL_MS);
  await authModel.createSupportHandoff({
    id: uuid(),
    tokenHash: hashToken(handoffToken),
    targetUserId: userId,
    actorUserId: req.auth.sub,
    expiresAt,
  });

  const gateway = isNonEmptyString(req.body?.gateway)
    ? req.body.gateway
    : process.env.DESKTOP_GATEWAY_URL;
  const params = new URLSearchParams({ handoffToken });
  if (isNonEmptyString(gateway)) params.set("gateway", gateway);
  const launchUrl = `com.companion.desktop://support?${params.toString()}`;

  await audit({
    tenantId,
    actorId: req.auth.sub,
    action: "support.login.issue",
    target: user.email,
    meta: { expiresAt },
  });
  return res.json({ handoffToken, launchUrl, expiresAt });
});

function validateModeInput({ name, description, triggers, instructions, enabled }) {
  if (!isNonEmptyString(name)) return "name is required";
  if (name.length > 255) return "name is too long";
  if (description !== undefined && typeof description !== "string") {
    return "description must be a string";
  }
  if (
    triggers !== undefined &&
    (!Array.isArray(triggers) || triggers.some((item) => typeof item !== "string"))
  ) {
    return "triggers must be an array of strings";
  }
  if (instructions !== undefined && typeof instructions !== "string") {
    return "instructions must be a string";
  }
  if (typeof instructions === "string" && instructions.length > 20000) {
    return "instructions are too long";
  }
  if (enabled !== undefined && typeof enabled !== "boolean") {
    return "enabled must be a boolean";
  }
  return null;
}

const createMode = route(async (req, res) => {
  const { name, description, triggers, instructions, enabled } = req.body || {};
  const error = validateModeInput({ name, description, triggers, instructions, enabled });
  if (error) return res.status(400).json({ error });
  const mode = await modeModel.create({
    id: uuid(),
    tenantId: req.params.tenantId,
    name: name.trim(),
    description,
    triggers: triggers || [],
    instructions: instructions || "",
    enabled: enabled === undefined ? true : enabled,
  });
  await audit({
    tenantId: req.params.tenantId,
    actorId: req.auth.sub,
    action: "mode.create",
    target: mode.id,
    meta: { name: mode.name },
  });
  return res.status(201).json(mode);
});

const updateMode = route(async (req, res) => {
  const { tenantId, modeId } = req.params;
  const existing = await modeModel.get(tenantId, modeId);
  if (!existing) return res.status(404).json({ error: "Mode not found" });
  const { name, description, triggers, instructions, enabled } = req.body || {};
  const error = validateModeInput({
    name: name === undefined ? existing.name : name,
    description,
    triggers,
    instructions,
    enabled,
  });
  if (error) return res.status(400).json({ error });
  const mode = await modeModel.update(tenantId, modeId, {
    name: name === undefined ? undefined : name.trim(),
    description,
    triggers,
    instructions,
    enabled,
  });
  await audit({
    tenantId,
    actorId: req.auth.sub,
    action: "mode.update",
    target: modeId,
  });
  return res.json(mode);
});

const deleteMode = route(async (req, res) => {
  const { tenantId, modeId } = req.params;
  const existing = await modeModel.get(tenantId, modeId);
  if (!existing) return res.status(404).json({ error: "Mode not found" });
  await modeModel.remove(tenantId, modeId);
  await audit({
    tenantId,
    actorId: req.auth.sub,
    action: "mode.delete",
    target: modeId,
  });
  return res.json({ ok: true });
});

module.exports = {
  listPolicies,
  getPolicy,
  createPolicy,
  publishPolicy,
  listEnrollment,
  createEnrollment,
  revokeEnrollment,
  updateUser,
  createUser,
  importUsers,
  setUserPassword,
  supportLogin,
  createGroup,
  updateGroup,
  revokeDevice,
  createMode,
  updateMode,
  deleteMode,
};
