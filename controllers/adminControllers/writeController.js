const userModel = require("../../models/userModel");
const sessionModel = require("../../models/sessionModel");
const authModel = require("../../models/authModel");
const groupModel = require("../../models/groupModel");
const deviceModel = require("../../models/deviceModel");
const policyModel = require("../../models/policyModel");
const enrollmentModel = require("../../models/enrollmentModel");
const { audit } = require("../../utils/audit");
const { uuid, randomToken, hashToken } = require("../../utils/security");
const { isNonEmptyString } = require("../../utils/validate");

const ROLES = new Set(["owner", "admin", "member"]);
const STATUSES = new Set(["active", "suspended"]);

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
  await groupModel.updateSettings(groupId, { name, agentMuted, memberPolicy });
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

module.exports = {
  listPolicies,
  getPolicy,
  createPolicy,
  publishPolicy,
  listEnrollment,
  createEnrollment,
  revokeEnrollment,
  updateUser,
  createGroup,
  updateGroup,
  revokeDevice,
};
