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

function lockedSettings(document) {
  const locked = new Set();
  if (!document || typeof document !== "object") return locked;
  const candidates = [
    document.settingsLockedFields,
    document.lockedSettings,
    document.lockedFields,
    document.lockedSettingsFields,
    document.settingsLocked,
    document.settings?.lockedFields,
    document.settings?.lockedSettings,
    document.settings?.locked,
    document.settings?.locks,
    document.locks?.settings,
  ];
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) {
      for (const field of candidate) {
        if (typeof field === "string" && field) locked.add(field);
      }
    } else if (candidate && typeof candidate === "object") {
      for (const [field, value] of Object.entries(candidate)) {
        if (field === "fields" || field === "lockedFields") {
          if (Array.isArray(value)) {
            for (const name of value) {
              if (typeof name === "string" && name) locked.add(name);
            }
          }
          continue;
        }
        if (value) locked.add(field);
      }
    }
  }
  return locked;
}

module.exports = { DEFAULT_POLICY, normalize, evaluate, lockedSettings };
