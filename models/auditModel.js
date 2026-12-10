const auditChain = require("../services/auditChain");

async function log({ tenantId, actorId, action, target, meta }) {
  await auditChain.append({ tenantId, actorId, action, target, meta });
}

module.exports = { log };
