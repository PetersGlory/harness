const toolRegistry = require("./toolRegistry");

const DEFAULT_POLICY = {
  allow: ["system.info", "file.read", "file.write", "system.notify"],
  approval: ["file.read", "file.write"],
  deny: [],
  legacy: false,
};

function normalize(document) {
  if (!document || typeof document !== "object") return DEFAULT_POLICY;
  const tools = document.tools;
  if (Array.isArray(tools)) {
    return { allow: tools, approval: [], deny: [], legacy: true };
  }
  if (tools && typeof tools === "object") {
    return {
      allow: Array.isArray(tools.allow) ? tools.allow : [],
      approval: Array.isArray(tools.approval) ? tools.approval : [],
      deny: Array.isArray(tools.deny) ? tools.deny : [],
      legacy: false,
    };
  }
  return DEFAULT_POLICY;
}

function evaluate(policy, tool) {
  const meta = toolRegistry.get(tool);
  if (!meta) {
    return { allowed: false, requiresApproval: false, reason: "unknown_tool" };
  }

  const rules = policy ? normalize(policy.document) : DEFAULT_POLICY;
  const denied = rules.deny.includes("*") || rules.deny.includes(tool);
  if (denied) {
    return { allowed: false, requiresApproval: false, reason: "denied_by_policy", risk: meta.risk };
  }

  const allowAll = rules.allow.includes("*");
  const listed = allowAll || rules.allow.includes(tool) || rules.approval.includes(tool);
  if (!listed) {
    return { allowed: false, requiresApproval: false, reason: "denied_by_policy", risk: meta.risk };
  }

  let requiresApproval =
    rules.approval.includes("*") || rules.approval.includes(tool);
  if (rules.legacy && meta.risk !== "low") requiresApproval = true;

  return {
    allowed: true,
    requiresApproval,
    risk: meta.risk,
    policyVersion: policy ? policy.version : null,
  };
}

module.exports = { DEFAULT_POLICY, normalize, evaluate };
