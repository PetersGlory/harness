const tenantModel = require("../../models/tenantModel");
const userModel = require("../../models/userModel");
const sessionModel = require("../../models/sessionModel");
const taskModel = require("../../models/taskModel");
const groupModel = require("../../models/groupModel");
const modeModel = require("../../models/modeModel");
const deviceModel = require("../../models/deviceModel");
const policyModel = require("../../models/policyModel");
const usageReadModel = require("../../models/usageReadModel");
const auditReadModel = require("../../models/auditReadModel");
const auditChain = require("../../services/auditChain");
const dshEngine = require("../../services/dshEngine");
const usageModel = require("../../models/usageModel");
const { sendCsv } = require("../../utils/csv");

function numberParam(value, fallback, max) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return Math.min(parsed, max);
}

function dateRange(req) {
  const today = usageModel.todayUtc();
  const from = /^\d{4}-\d{2}-\d{2}$/.test(req.query.from || "") ? req.query.from : today;
  const to = /^\d{4}-\d{2}-\d{2}$/.test(req.query.to || "") ? req.query.to : today;
  return { from, to };
}

function parseMeta(raw) {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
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

function mapSession(row) {
  return {
    id: row.id,
    userId: row.user_id,
    kind: row.kind,
    deviceId: row.device_id,
    ip: row.ip,
    userAgent: row.user_agent,
    createdAt: row.created_at,
    lastSeen: row.last_seen,
    revokedAt: row.revoked_at,
  };
}

function mapTask(row) {
  return {
    id: row.id,
    userId: row.user_id,
    conversationId: row.conversation_id,
    status: row.status,
    title: row.title,
    detail: row.detail,
    mode: row.mode,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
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
    memberCount: row.member_count === undefined ? undefined : Number(row.member_count),
    createdAt: row.created_at,
  };
}

function mapDevice(row) {
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    platform: row.platform,
    deviceKey: row.device_key,
    state: row.state,
    email: row.email,
    displayName: row.display_name,
    lastSeen: row.last_seen,
    revokedAt: row.revoked_at,
    createdAt: row.created_at,
  };
}

function mapAudit(row) {
  return {
    id: Number(row.id),
    tenantId: row.tenant_id,
    actorId: row.actor_id,
    action: row.action,
    target: row.target,
    at: row.at,
    meta: parseMeta(row.meta_json),
  };
}

function route(handler) {
  return async (req, res) => {
    try {
      await handler(req, res);
    } catch (err) {
      console.error("admin read failed", err.message);
      res.status(500).json({ error: "Internal error" });
    }
  };
}

const listTenants = route(async (req, res) => {
  const rows = await tenantModel.list({ tenantId: req.auth.tenantId, role: req.auth.role });
  res.json(
    rows.map((row) => ({
      id: row.id,
      name: row.name,
      status: row.status,
      createdAt: row.created_at,
    }))
  );
});

const integrationDsh = route(async (req, res) => {
  const tenant = await tenantModel.get(req.params.tenantId);
  if (!tenant) {
    res.json({
      tenantId: req.params.tenantId,
      provider: "dsh",
      configured: false,
      status: "tenant_not_found",
    });
    return;
  }
  res.json({
    tenantId: tenant.id,
    provider: "dsh",
    ...dshEngine.getStatus(tenant.id),
  });
});

const listUsers = route(async (req, res) => {
  const limit = numberParam(req.query.limit, 100, 500);
  const offset = numberParam(req.query.offset, 0, 100000);
  const rows = await userModel.listByTenant(req.params.tenantId, {
    limit,
    offset,
    search: req.query.search,
  });
  res.json(rows.map(mapUser));
});

const getUser = route(async (req, res) => {
  const { tenantId, userId } = req.params;
  const user = await userModel.get(tenantId, userId);
  if (!user) return res.status(404).json({ error: "User not found" });
  const [sessions, devices, tasks] = await Promise.all([
    sessionModel.listByUser(userId),
    deviceModel.listByUser(userId),
    taskModel.listByUser(userId),
  ]);
  res.json({
    user: mapUser(user),
    sessions: sessions.map(mapSession),
    devices: devices.map(mapDevice),
    tasks: tasks.map(mapTask),
  });
});

const listSessions = route(async (req, res) => {
  const limit = numberParam(req.query.limit, 100, 500);
  const rows = await sessionModel.listByTenant(
    req.params.tenantId,
    limit,
    req.query.userId || undefined
  );
  res.json(rows.map(mapSession));
});

const listTasks = route(async (req, res) => {
  const limit = numberParam(req.query.limit, 200, 500);
  const rows = await taskModel.listByTenant(req.params.tenantId, {
    limit,
    status: req.query.status || undefined,
    userId: req.query.userId || undefined,
  });
  res.json(rows.map(mapTask));
});

const listGroups = route(async (req, res) => {
  const rows = await groupModel.listByTenant(req.params.tenantId);
  res.json(rows.map(mapGroup));
});

const listModes = route(async (req, res) => {
  res.json(await modeModel.listByTenant(req.params.tenantId));
});

const modeUsage = route(async (req, res) => {
  const modes = await modeModel.listByTenant(req.params.tenantId);
  const usage = await modeModel.usageByTenant(req.params.tenantId);
  const shaped = modes.map((mode) => ({ ...mode, usage: usage[mode.id] || 0 }));
  const total = shaped.reduce((sum, mode) => sum + mode.usage, 0);
  res.json({ total, modes: shaped });
});

const listDevices = route(async (req, res) => {
  const limit = numberParam(req.query.limit, 200, 500);
  const rows = await deviceModel.listByTenant(
    req.params.tenantId,
    limit,
    req.query.userId || undefined
  );
  res.json(rows.map(mapDevice));
});

const effectivePolicy = route(async (req, res) => {
  const policy = await policyModel.effective(req.params.tenantId, req.query.subject || null);
  res.json({ subject: req.query.subject || null, policy });
});

const listAudit = route(async (req, res) => {
  const limit = numberParam(req.query.limit, 100, 500);
  const after = numberParam(req.query.after, 0, Number.MAX_SAFE_INTEGER);
  const rows = await auditReadModel.list({
    tenantId: req.params.tenantId,
    after,
    limit,
    action: req.query.action,
  });
  if (rows.length === limit) {
    res.setHeader("X-Next-Cursor", String(rows[rows.length - 1].id));
  }
  res.json(rows.map(mapAudit));
});

const verifyAudit = route(async (req, res) => {
  res.json(await auditChain.verifyTenant(req.params.tenantId));
});

const usageSummary = route(async (req, res) => {
  const { from, to } = dateRange(req);
  const { userId } = req.query;
  if (userId) {
    const user = await userModel.get(req.params.tenantId, userId);
    if (!user) return res.status(404).json({ error: "User not found" });
    return res.json(await usageReadModel.totalsByUserRange(userId, from, to));
  }
  return res.json(await usageReadModel.totalsByTenantRange(req.params.tenantId, from, to));
});

const usageSeries = route(async (req, res) => {
  const { from, to } = dateRange(req);
  const { userId } = req.query;
  const rows = userId
    ? await usageReadModel.seriesByUser(userId, from, to)
    : await usageReadModel.seriesByTenant(req.params.tenantId, from, to);
  res.json({
    from,
    to,
    points: rows.map((row) => ({
      period: row.period,
      kind: row.kind,
      amount: Number(row.amount),
    })),
  });
});

const exportUsers = route(async (req, res) => {
  const rows = await userModel.listByTenant(req.params.tenantId, { limit: 500, offset: 0 });
  sendCsv(res, "users.csv", [
    { label: "ID", key: "id" },
    { label: "Email", key: "email" },
    { label: "Display Name", key: "display_name" },
    { label: "Status", key: "status" },
    { label: "Role", key: "role" },
    { label: "Created At", key: "created_at" },
  ], rows);
});

const exportAudit = route(async (req, res) => {
  const limit = numberParam(req.query.limit, 5000, 10000);
  const rows = await auditReadModel.list({
    tenantId: req.params.tenantId,
    after: 0,
    limit,
    action: req.query.action,
  });
  sendCsv(res, "audit.csv", [
    { label: "ID", key: "id" },
    { label: "At", key: "at" },
    { label: "Actor", key: "actor_id" },
    { label: "Action", key: "action" },
    { label: "Target", key: "target" },
    { label: "Meta", key: "meta_json" },
  ], rows);
});

const exportUsage = route(async (req, res) => {
  const { from, to } = dateRange(req);
  const rows = await usageReadModel.seriesByTenant(req.params.tenantId, from, to);
  sendCsv(res, "usage.csv", [
    { label: "Period", key: "period" },
    { label: "Kind", key: "kind" },
    { label: "Amount", key: "amount" },
  ], rows);
});

module.exports = {
  listTenants,
  integrationDsh,
  listUsers,
  getUser,
  listSessions,
  listTasks,
  listGroups,
  listModes,
  modeUsage,
  listDevices,
  effectivePolicy,
  listAudit,
  verifyAudit,
  usageSummary,
  usageSeries,
  exportUsers,
  exportAudit,
  exportUsage,
};
