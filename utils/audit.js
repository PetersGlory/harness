const auditModel = require("../models/auditModel");

async function audit({ tenantId, actorId, action, target, meta }) {
  try {
    await auditModel.log({ tenantId, actorId, action, target, meta });
  } catch (err) {
    console.error("audit log failed", err.message);
  }
}

module.exports = { audit };
