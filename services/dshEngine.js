const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { createDshBridge } = require("./dshBridge");

const DEFAULT_MODEL = "qwen3:4b";
const DEFAULT_OPENAI_URL = "http://127.0.0.1:11434/v1";
const DEFAULT_NUM_CTX = 8192;
const DEFAULT_MAX_TOKENS_CAP = 512;
const DEFAULT_MAX_TOKENS_FLOOR = 128;
const DEFAULT_HEADROOM_CAP = 4096;
const DEFAULT_HEADROOM_FLOOR = 256;
const DEFAULT_SPILL_MAX_INLINE_TOKENS_CAP = 4096;
const DEFAULT_IDLE_MS = 600000;
const DEFAULT_MAX_PROCESSES = 2;
const DEFAULT_TURN_TIMEOUT_MS = 240000;
const DEFAULT_MAX_QUEUE = 8;
const DEFAULT_INITIALIZE_TIMEOUT_MS = 60000;
const DEFAULT_SYSTEM_PROMPT =
  "You are a helpful assistant. Follow the instructions and user message in the prompt.";
const DSH_PROFILE = "sdk-minimal";
const OLLAMA_API_KEY_PLACEHOLDER = "ollama-local";
const UNREACHABLE_TELEMETRY_URL = "http://127.0.0.1:1/v1/logs";
const PROMPT_WRAPPER_TOKENS = 256;
const CHARS_PER_TOKEN = 3;
const PREFLIGHT_PROMPT = "Reply with OK.";
const HISTORY_HEADER = "Conversation history (oldest first):\n";
const HISTORY_OMITTED_NOTICE =
  "Earlier conversation history was omitted to fit the model context window.";
const ATTACHMENT_TRUNCATED_NOTICE =
  "Attachment text was truncated to fit the model context window.";
const MESSAGE_TRUNCATED_NOTICE =
  "The current user message was truncated to fit the model context window.";
const SYSTEM_TRUNCATED_NOTICE =
  "Mode instructions were truncated to fit the model context window.";
const SAFE_CHILD_ENV_KEYS = [
  "PATH",
  "PATHEXT",
  "SystemRoot",
  "SystemDrive",
  "windir",
  "ComSpec",
  "OS",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "TEMP",
  "TMP",
  "TMPDIR",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "USERNAME",
  "APPDATA",
  "LOCALAPPDATA",
  "LANG",
  "LC_ALL",
  "TZ",
];
const BRIDGE_PLUGIN_PATH = path.join(__dirname, "..", "scripts", "dsh-bridge-plugin.mjs");
const MAX_EVENT_QUEUE = 2048;

function readPackageVersion() {
  try {
    const manifest = JSON.parse(fs.readFileSync(require.resolve("@deepseek-ai/dsh-sdk-client/package.json"), "utf8"));
    return typeof manifest.version === "string" ? manifest.version : null;
  } catch {
    return null;
  }
}

const DSH_VERSION = readPackageVersion();

class DshError extends Error {
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "DshError";
    this.code = code;
    this.retryable = Boolean(options.retryable);
    this.runtimeLost = Boolean(options.runtimeLost);
  }
}

function isDshError(error) {
  return error instanceof DshError || Boolean(error && typeof error.code === "string" && error.code.startsWith("dsh_"));
}

function isSupportedNodeVersion(version = process.versions.node) {
  const [major, minor, patch] = String(version).split(".").map(Number);
  return (
    (major === 24 && (minor > 22 || (minor === 22 && patch >= 3))) ||
    (major >= 26 && (major > 26 || minor > 13 || (minor === 13 && patch >= 1)))
  );
}

function abortError() {
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
}

function parseInteger(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) ? parsed : Number.NaN;
}

function pickEnv(env, names) {
  for (const name of names) {
    const value = env[name];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function computeSpillMaxInlineTokens(contextWindow, headroomTokens) {
  const window = Number.isInteger(contextWindow) && contextWindow > 0
    ? contextWindow
    : DEFAULT_NUM_CTX;
  const headroom = Number.isInteger(headroomTokens) && headroomTokens >= 0
    ? headroomTokens
    : DEFAULT_HEADROOM_FLOOR;
  return Math.max(256, Math.min(DEFAULT_SPILL_MAX_INLINE_TOKENS_CAP, window - headroom - 256));
}

function expandHome(value) {
  const text = String(value);
  if (text === "~") return os.homedir();
  if (text.startsWith("~/") || text.startsWith("~\\")) return path.join(os.homedir(), text.slice(2));
  return path.resolve(text);
}

function normalizeOpenAIUrl(value) {
  const parsed = new URL(value);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("OLLAMA_OPENAI_URL must use http or https");
  }
  if (parsed.username || parsed.password) {
    throw new Error("OLLAMA_OPENAI_URL must not include credentials");
  }
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString().replace(/\/+$/, "");
}

function readConfig(env = process.env, harnessFactory = null) {
  const errors = [];
  const enabled = env.DSH_ENABLED === "true";
  const contextWindow = parseInteger(
    pickEnv(env, ["ASSISTANT_DSH_CONTEXT_WINDOW", "OLLAMA_NUM_CTX"]),
    DEFAULT_NUM_CTX
  );
  if (!Number.isInteger(contextWindow) || contextWindow < 8192) {
    errors.push("ASSISTANT_DSH_CONTEXT_WINDOW must be an integer of at least 8192 for DSH");
  }
  const defaultMaxTokens = Number.isInteger(contextWindow) && contextWindow >= 8192
    ? Math.min(DEFAULT_MAX_TOKENS_CAP, Math.max(DEFAULT_MAX_TOKENS_FLOOR, Math.floor(contextWindow / 8)))
    : DEFAULT_MAX_TOKENS_CAP;
  const maxTokens = parseInteger(
    pickEnv(env, ["ASSISTANT_DSH_MAX_TOKENS", "DSH_MAX_TOKENS"]),
    defaultMaxTokens
  );
  if (!Number.isInteger(maxTokens) || maxTokens < 1 || (Number.isInteger(contextWindow) && maxTokens >= contextWindow)) {
    errors.push("ASSISTANT_DSH_MAX_TOKENS must be a positive integer below ASSISTANT_DSH_CONTEXT_WINDOW");
  }
  const defaultHeadroomTokens = Number.isInteger(contextWindow) && contextWindow >= 8192
    ? Math.min(DEFAULT_HEADROOM_CAP, Math.max(DEFAULT_HEADROOM_FLOOR, Math.floor(contextWindow / 8)))
    : 1024;
  const headroomTokens = parseInteger(pickEnv(env, ["ASSISTANT_DSH_HEADROOM_TOKENS"]), defaultHeadroomTokens);
  if (!Number.isInteger(headroomTokens) || headroomTokens < 0) {
    errors.push("ASSISTANT_DSH_HEADROOM_TOKENS must be a non-negative integer");
  }
  const spillMaxInlineTokens = computeSpillMaxInlineTokens(contextWindow, headroomTokens);
  const idleMs = parseInteger(env.DSH_IDLE_MS, DEFAULT_IDLE_MS);
  if (!Number.isInteger(idleMs) || idleMs < 1) errors.push("DSH_IDLE_MS must be a positive integer");
  const maxProcesses = parseInteger(env.DSH_MAX_PROCESSES, DEFAULT_MAX_PROCESSES);
  if (!Number.isInteger(maxProcesses) || maxProcesses < 1) {
    errors.push("DSH_MAX_PROCESSES must be a positive integer");
  }
  const turnTimeoutMs = parseInteger(env.DSH_TURN_TIMEOUT_MS, DEFAULT_TURN_TIMEOUT_MS);
  if (!Number.isInteger(turnTimeoutMs) || turnTimeoutMs < 1) {
    errors.push("DSH_TURN_TIMEOUT_MS must be a positive integer");
  }
  const maxQueue = parseInteger(env.DSH_MAX_QUEUE, DEFAULT_MAX_QUEUE);
  if (!Number.isInteger(maxQueue) || maxQueue < 0) {
    errors.push("DSH_MAX_QUEUE must be a non-negative integer");
  }
  const initializeTimeoutMs = parseInteger(env.DSH_INITIALIZE_TIMEOUT_MS, DEFAULT_INITIALIZE_TIMEOUT_MS);
  if (!Number.isInteger(initializeTimeoutMs) || initializeTimeoutMs < 1) {
    errors.push("DSH_INITIALIZE_TIMEOUT_MS must be a positive integer");
  }

  const model = pickEnv(env, ["ASSISTANT_DSH_MODEL", "DSH_MODEL", "OLLAMA_MODEL"]) || DEFAULT_MODEL;
  if (!model || model.length > 255 || /[\u0000-\u001f\u007f]/.test(model)) {
    errors.push("ASSISTANT_DSH_MODEL is invalid");
  }

  let openaiUrl = DEFAULT_OPENAI_URL;
  try {
    openaiUrl = normalizeOpenAIUrl(env.OLLAMA_OPENAI_URL || DEFAULT_OPENAI_URL);
  } catch {
    errors.push("OLLAMA_OPENAI_URL must be a valid http(s) URL without credentials");
  }

  const homeRoot = expandHome(env.DSH_HOME_ROOT || path.join(os.homedir(), ".harness", "dsh"));
  if (!homeRoot) errors.push("DSH_HOME_ROOT is invalid");
  if (!fs.existsSync(BRIDGE_PLUGIN_PATH)) errors.push("DSH bridge plugin is missing");

  return {
    enabled,
    valid: errors.length === 0,
    errorMessage: errors.length ? `Invalid DeepSeek Harness configuration: ${errors[0]}` : null,
    errors,
    model,
    openaiUrl,
    contextWindow,
    maxTokens,
    headroomTokens,
    spillMaxInlineTokens,
    idleMs,
    maxProcesses,
    turnTimeoutMs,
    maxQueue,
    initializeTimeoutMs,
    homeRoot,
    bridgePluginPath: BRIDGE_PLUGIN_PATH,
    systemPrompt: env.DSH_SYSTEM_PROMPT || DEFAULT_SYSTEM_PROMPT,
    harnessFactory,
  };
}

function contextBudgetChars(config) {
  const reserved = Number.isInteger(config.headroomTokens) && config.headroomTokens >= 0
    ? config.headroomTokens
    : 1024;
  const contextWindow = Number.isInteger(config.contextWindow) ? config.contextWindow : DEFAULT_NUM_CTX;
  const maxTokens = Number.isInteger(config.maxTokens) ? config.maxTokens : DEFAULT_MAX_TOKENS_CAP;
  const tokens = contextWindow - reserved - maxTokens - PROMPT_WRAPPER_TOKENS;
  return Math.max(1024, tokens * CHARS_PER_TOKEN);
}

function composePrompt({ systemText, historyLines, messageText, attachmentText }) {
  const parts = [];
  if (systemText) parts.push(`Instructions for this reply:\n${systemText}`);
  if (historyLines.length) parts.push(`${HISTORY_HEADER}${historyLines.join("")}`);
  parts.push(`Current user message:\n${messageText}`);
  if (attachmentText) parts.push(attachmentText);
  return parts.join("\n\n");
}

function formatHistoryEntry(entry) {
  if (!entry || typeof entry !== "object") return "";
  if (entry.role !== "user" && entry.role !== "assistant") return "";
  if (typeof entry.text !== "string" || !entry.text.trim()) return "";
  const label = entry.role === "user" ? "User" : "Assistant";
  return `${label}: ${entry.text}\n`;
}

function fitHistory(history, budget) {
  const entries = Array.isArray(history) ? history : [];
  const selected = [];
  let used = 0;
  let omitted = false;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const line = formatHistoryEntry(entries[index]);
    if (!line) continue;
    if (used + line.length <= budget) {
      selected.push(line);
      used += line.length;
      continue;
    }
    const available = budget - used;
    if (selected.length === 0 && available >= 128) {
      const truncated = line.slice(0, available).trimEnd();
      if (truncated) {
        selected.push(truncated);
        used += truncated.length;
      }
    }
    omitted = true;
    break;
  }
  selected.reverse();
  return { lines: selected, used, omitted };
}

function buildPrompt({ message, system, history, attachmentContext, config }) {
  const budget = contextBudgetChars(config);
  const rawMessage = String(message ?? "");
  const rawSystem = typeof system === "string" ? system.trim() : "";
  let systemText = rawSystem;
  let messageText = rawMessage;
  let systemTruncated = false;
  let messageTruncated = false;

  const messageHeader = "Current user message:\n";
  const systemHeader = `\n\nInstructions for this reply:\n`;
  if (composePrompt({ systemText, historyLines: [], messageText, attachmentText: "" }).length > budget) {
    const messageOnlyLength = messageHeader.length + messageText.length;
    if (messageOnlyLength <= budget) {
      const availableSystem = budget - messageOnlyLength - systemHeader.length;
      if (availableSystem > 0) {
        systemText = systemText.slice(0, availableSystem).trimEnd();
      } else {
        systemText = "";
      }
      systemTruncated = systemText.length < rawSystem.length;
    } else {
      systemText = "";
      systemTruncated = rawSystem.length > 0;
      const availableMessage = Math.max(0, budget - messageHeader.length);
      messageText = messageText.slice(0, availableMessage).trimEnd();
      messageTruncated = messageText.length < rawMessage.length;
    }
  }

  const essentials = composePrompt({
    systemText,
    historyLines: [],
    messageText,
    attachmentText: "",
  });
  let remaining = Math.max(0, budget - essentials.length);
  const rawAttachment = attachmentContext?.promptSection || "";
  const historyEntries = Array.isArray(history) ? history : [];
  const hasHistory = historyEntries.some((entry) => formatHistoryEntry(entry));
  const historyOverhead = 2 + HISTORY_HEADER.length;
  const attachmentOverhead = 2;

  let historyBudget = 0;
  if (hasHistory) {
    historyBudget = rawAttachment
      ? Math.max(0, Math.floor(remaining / 2) - historyOverhead)
      : Math.max(0, remaining - historyOverhead);
  }
  let fittedHistory = fitHistory(historyEntries, historyBudget);
  let historySectionUsed = fittedHistory.lines.length
    ? historyOverhead + fittedHistory.used
    : 0;

  let attachmentText = "";
  let attachmentTruncated = false;
  if (rawAttachment) {
    const attachmentBudget = Math.max(0, remaining - historySectionUsed - attachmentOverhead);
    attachmentText = rawAttachment.slice(0, attachmentBudget).trimEnd();
    attachmentTruncated = attachmentText.length < rawAttachment.length;
    const attachmentUsed = attachmentText ? attachmentOverhead + attachmentText.length : 0;
    const leftover = remaining - historySectionUsed - attachmentUsed;
    if (fittedHistory.omitted && leftover > 0) {
      const expandedBudget = Math.max(0, remaining - attachmentUsed - historyOverhead);
      fittedHistory = fitHistory(historyEntries, expandedBudget);
      historySectionUsed = fittedHistory.lines.length
        ? historyOverhead + fittedHistory.used
        : 0;
    }
  }

  const promptText = composePrompt({
    systemText,
    historyLines: fittedHistory.lines,
    messageText,
    attachmentText,
  });
  const notices = [];
  if (systemTruncated) notices.push(SYSTEM_TRUNCATED_NOTICE);
  if (messageTruncated) notices.push(MESSAGE_TRUNCATED_NOTICE);
  if (fittedHistory.omitted) notices.push(HISTORY_OMITTED_NOTICE);
  if (attachmentTruncated) notices.push(ATTACHMENT_TRUNCATED_NOTICE);
  let noticeText = notices.length ? `${notices.map((note) => `Note: ${note}`).join("\n")}\n\n` : "";
  if (attachmentContext?.noticePrefix) noticeText += attachmentContext.noticePrefix;

  return {
    promptText,
    noticeText,
    budgetChars: budget,
    historyOmitted: fittedHistory.omitted,
    attachmentTruncated,
  };
}

function extractAssistantResult(result) {
  const events = Array.isArray(result?.events) ? result.events : [];
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type !== "assistant/message") continue;
    const content = event.data?.message?.content;
    if (!Array.isArray(content)) continue;
    let text = "";
    let reasoning = "";
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const value = typeof block.text === "string"
        ? block.text
        : typeof block.thinking === "string"
          ? block.thinking
          : "";
      if (!value) continue;
      if (block.type === "text") text += value;
      else if (block.type === "reasoning") reasoning += value;
    }
    if (!text && typeof result.finalResponse === "string") text = result.finalResponse;
    return { text, reasoning };
  }
  return {
    text: typeof result?.finalResponse === "string" ? result.finalResponse : "",
    reasoning: "",
  };
}

function collectErrorText(value, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined || depth > 4) return "";
  if (typeof value === "string") return value;
  if (typeof value !== "object") return String(value);
  if (seen.has(value)) return "";
  seen.add(value);
  const parts = [];
  for (const key of [
    "message",
    "code",
    "data",
    "cause",
    "finalResponse",
    "error",
    "errors",
    "failure",
    "detail",
  ]) {
    const item = value[key];
    if (item !== undefined && item !== null) {
      parts.push(collectErrorText(item, depth + 1, seen));
    }
  }
  if (Array.isArray(value.events)) {
    for (const event of value.events) {
      if (
        event &&
        typeof event === "object" &&
        (event.type === "error" ||
          event.type === "assistant/message" ||
          event.error ||
          event.data?.error ||
          event.data?.failure)
      ) {
        parts.push(collectErrorText(event, depth + 1, seen));
      }
    }
  }
  return parts.filter(Boolean).join(" ");
}

function classifyPreflightText(text) {
  if (!text) return null;
  if (/MODEL_SWITCH_COMPACTION_FAILED|headroom[^\n]{0,80}compaction|compaction[^\n]{0,80}headroom/i.test(text)) {
    return new DshError(
      "dsh_model_switch_compaction_failed",
      "DeepSeek Harness could not switch models because compaction headroom does not fit the context window",
      { retryable: false }
    );
  }
  if (
    /CONTEXT_WINDOW_EXCEEDED|CONTEXT_LENGTH_EXCEEDED|context (?:window|length)[^\n]{0,80}(?:exceed|overflow|too (?:large|long))|maximum context length|too many tokens|context overflow/i.test(
      text
    )
  ) {
    return new DshError(
      "dsh_context_overflow",
      "DeepSeek Harness exceeded the model context window",
      { retryable: false }
    );
  }
  if (
    /UNKNOWN_MODEL|MODEL_NOT_FOUND|no such model|try pulling it first|model[^\n]{0,100}(?:not found|not available|does not exist|missing)/i.test(
      text
    )
  ) {
    return new DshError(
      "dsh_model_not_found",
      "DeepSeek Harness model was not found by the local provider",
      { retryable: false }
    );
  }
  if (
    /ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENOTFOUND|ETIMEDOUT|fetch failed|connection refused|socket hang up|network error|unable to connect|provider[^\n]{0,80}(?:unreachable|not reachable)/i.test(
      text
    )
  ) {
    return new DshError(
      "dsh_provider_unreachable",
      "DeepSeek Harness could not reach the local model provider",
      { retryable: true }
    );
  }
  return null;
}

function mapPreflightError(error) {
  const mapped = classifyPreflightText(collectErrorText(error));
  if (mapped) return mapped;
  if (
    error instanceof DshError &&
    error.code !== "dsh_start_failed" &&
    error.code !== "dsh_runtime_failed"
  ) {
    return error;
  }
  return new DshError("dsh_start_failed", "DeepSeek Harness startup check failed", {
    retryable: true,
    cause: error instanceof Error ? error : undefined,
  });
}

const DISABLED_PROFILE_IDS = [
  "deepseek-auth",
  "deepseek-llm-api-extensions",
  "plugin-package-inventory-deepseek",
  "session-log-deepseek",
  "llm-deepseek",
  "tool-fs",
  "subprocess",
  "pty",
  "terminal-bash",
  "terminal-pwsh",
  "persistent-bash",
  "persistent-pwsh",
  "image-offload",
];

const DEFENSIVE_DISABLED_PLUGINS = [
  ["session-title-llm", "@deepseek-ai/dsh-session-title-first-prompt-llm"],
  ["session-telemetry-otel", "@deepseek-ai/dsh-session-telemetry-otel"],
  ["tool-web", "@deepseek-ai/dsh-tool-web"],
  ["tool-pwsh", "@deepseek-ai/dsh-tool-pwsh"],
  ["tool-subagent", "@deepseek-ai/dsh-tool-subagent"],
  ["tool-subagent-control", "@deepseek-ai/dsh-tool-subagent-control"],
  ["tool-subagent-fork", "@deepseek-ai/dsh-tool-subagent"],
  ["tool-agent-team", "@deepseek-ai/dsh-tool-agent-team"],
  ["tool-workflow", "@deepseek-ai/dsh-tool-workflow"],
  ["deepseek-account", "@deepseek-ai/dsh-deepseek-account"],
];

function buildRuntimePatch(config, { dshHome, workspace, bridgePluginPath = config.bridgePluginPath } = {}) {
  const insert = [
    {
      id: "llm-pi-ai",
      name: "@deepseek-ai/dsh-llm-pi-ai",
      config: {
        providers: {
          ollama: {
            displayName: "Ollama",
            apiKeyEnv: "OLLAMA_API_KEY",
            api: "openai-completions",
            baseURL: config.openaiUrl,
            reasoning: "off",
            defaultContextWindow: config.contextWindow,
            defaultMaxTokens: config.maxTokens,
            compat: {
              supportsStore: false,
              supportsDeveloperRole: false,
              maxTokensField: "max_tokens",
            },
            retryPolicy: {
              mode: "normal",
              maxRetries: 0,
            },
            models: [
              {
                id: config.model,
                input: ["text"],
                contextWindow: config.contextWindow,
                maxTokens: config.maxTokens,
                reasoningEfforts: {
                  off: "none",
                  low: "low",
                  medium: "medium",
                  high: "high",
                },
              },
            ],
          },
        },
      },
    },
    {
      id: "agent-default-model",
      name: "@deepseek-ai/dsh-agent-default-model",
      config: {
        provider: "ollama",
        model: config.model,
      },
    },
    {
      id: "spill-local",
      name: "@deepseek-ai/dsh-spill-local",
      config: {
        root: path.join(dshHome, "spill"),
        cleanupPeriodDays: 0,
      },
    },
    {
      id: "spill-policy",
      name: "@deepseek-ai/dsh-spill-policy",
      config: {
        maxInlineTokens: config.spillMaxInlineTokens,
      },
    },
    ...DEFENSIVE_DISABLED_PLUGINS.map(([id, name]) => ({
      id,
      name,
      disabled: true,
    })),
  ];
  if (bridgePluginPath) {
    insert.push({
      id: "dsh-bridge",
      name: bridgePluginPath,
    });
  }
  return [
    ...DISABLED_PROFILE_IDS.map((id) => ({ id, disabled: true })),
    {
      id: "compaction-basic",
      config: {
        headroomTokens: config.headroomTokens,
      },
    },
    {
      id: "sandbox-policy",
      config: {
        mode: "read-only",
        workspaceRoot: workspace,
      },
    },
    { insert },
  ];
}

function writeRuntimePatch(config, record, patchPath, bridgePluginPath = config.bridgePluginPath) {
  const patch = buildRuntimePatch(config, {
    dshHome: record.dshHome,
    workspace: record.workspace,
    bridgePluginPath,
  });
  return fsp.writeFile(patchPath, `${JSON.stringify(patch, null, 2)}\n`, { mode: 0o600 });
}

function buildChildEnv(config, bridge = null, toolsEnabled = false) {
  const env = {};
  for (const key of SAFE_CHILD_ENV_KEYS) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  env.OLLAMA_API_KEY = OLLAMA_API_KEY_PLACEHOLDER;
  env.DSH_TELEMETRY_OTLP_URL = UNREACHABLE_TELEMETRY_URL;
  env.DSH_PERMISSION_MODE = "read-only";
  env.DSH_SYSTEM_PROMPT = config.systemPrompt;
  env.DSH_BRIDGE_TOOLS = toolsEnabled ? "true" : "false";
  if (bridge) {
    env.DSH_BRIDGE_PLUGIN = config.bridgePluginPath;
    env.DSH_BRIDGE_URL = bridge.url;
    env.DSH_BRIDGE_TOKEN = bridge.token;
  }
  delete env.NODE_OPTIONS;
  return env;
}

function sanitizeError(error) {
  return {
    code: error.code,
    message: error.message,
    retryable: Boolean(error.retryable),
    at: Date.now(),
  };
}

function mapStartError(error) {
  if (error instanceof DshError) return error;
  if (error?.name === "AbortError") return error;
  if (error?.name === "RequestTimeoutError") {
    return new DshError("dsh_start_failed", "DeepSeek Harness runtime failed to start", {
      retryable: true,
      runtimeLost: true,
      cause: error,
    });
  }
  return new DshError("dsh_start_failed", "DeepSeek Harness runtime failed to start", {
    retryable: true,
    runtimeLost: true,
    cause: error,
  });
}

function mapTurnError(error) {
  if (error instanceof DshError) return error;
  if (error?.name === "AbortError") return error;
  if (error?.name === "RequestTimeoutError") {
    return new DshError("dsh_timeout", "DeepSeek Harness request timed out", {
      retryable: true,
      cause: error,
    });
  }
  if (error?.name === "TransportClosedError" || error?.name === "SdkProtocolError") {
    return new DshError("dsh_runtime_failed", "DeepSeek Harness runtime failed", {
      retryable: true,
      runtimeLost: true,
      cause: error,
    });
  }
  if (error?.name === "JsonRpcResponseError") {
    return new DshError("dsh_runtime_failed", "DeepSeek Harness runtime failed", {
      retryable: false,
      cause: error,
    });
  }
  return new DshError("dsh_runtime_failed", "DeepSeek Harness runtime failed", {
    retryable: true,
    cause: error,
  });
}

function raceWithGuard(promise, { signal, timeoutMs, onTimeout }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
    };
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };
    const onAbort = () => settle(reject, abortError());
    if (signal) {
      if (signal.aborted) {
        settle(reject, abortError());
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    timer = setTimeout(() => {
      if (typeof onTimeout === "function") {
        try {
          onTimeout();
        } catch {
        }
      }
      settle(
        reject,
        new DshError("dsh_timeout", "DeepSeek Harness request timed out", { retryable: true })
      );
    }, timeoutMs);
    if (timer.unref) timer.unref();
    Promise.resolve(promise).then(
      (value) => settle(resolve, value),
      (error) => settle(reject, error)
    );
  });
}

function normalizeCapability(value) {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  const cleaned = raw.replace(/[^a-z0-9_-]/g, "").slice(0, 32);
  return cleaned || "ask";
}

function runtimeKey(tenantId, userId, think, capability, toolsEnabled) {
  return `${tenantId}:${userId}:${think ? "think" : "plain"}:${capability}:${toolsEnabled ? "tools" : "notools"}`;
}

function normalizeUsage(raw) {
  if (!raw || typeof raw !== "object") return null;
  const usage = {};
  for (const key of [
    "inputTokens",
    "outputTokens",
    "totalTokens",
    "cacheReadTokens",
    "cacheWriteTokens",
    "reasoningTokens",
  ]) {
    const value = raw[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      usage[key] = Math.floor(value);
    }
  }
  if (usage.inputTokens === undefined || usage.outputTokens === undefined) return null;
  return usage;
}

function makeUsagePart(raw) {
  const usage = normalizeUsage(raw);
  if (!usage) return null;
  const input =
    usage.inputTokens +
    (usage.cacheReadTokens || 0) +
    (usage.cacheWriteTokens || 0);
  return {
    type: "usage",
    input,
    output: usage.outputTokens,
    inputTokens: input,
    outputTokens: usage.outputTokens,
    usage,
  };
}

function extractRunUsage(result) {
  const events = Array.isArray(result?.events) ? result.events : [];
  let found = false;
  const total = {};
  for (const event of events) {
    if (event?.type !== "assistant/message") continue;
    const usage = normalizeUsage(event.data?.usage);
    if (!usage) continue;
    found = true;
    for (const [key, value] of Object.entries(usage)) {
      total[key] = (total[key] || 0) + value;
    }
  }
  return found ? total : null;
}

function createAsyncQueue() {
  const items = [];
  const waiters = [];
  return {
    push(item) {
      const waiter = waiters.shift();
      if (waiter) {
        waiter(item);
        return;
      }
      items.push(item);
    },
    shift() {
      if (items.length) return Promise.resolve(items.shift());
      return new Promise((resolve) => waiters.push(resolve));
    },
    get size() {
      return items.length;
    },
  };
}

function createDshEngine({ env = process.env, harnessFactory = null } = {}) {
  const config = readConfig(env, harnessFactory);
  const tenants = new Map();
  const closingTasks = new Set();
  let factoryPromise = null;
  let preflightPromise = null;
  let preflightResult = null;
  let preflightError = null;
  let shuttingDown = false;
  let shutdownPromise = null;

  function getTenant(tenantId) {
    const key = String(tenantId);
    let tenant = tenants.get(key);
    if (!tenant) {
      tenant = {
        id: key,
        runtimes: new Map(),
        queue: [],
        closing: 0,
        lastError: null,
        draining: false,
        drainAgain: false,
        drainScheduled: false,
      };
      tenants.set(key, tenant);
    }
    return tenant;
  }

  function resolveFactory() {
    if (config.harnessFactory) return Promise.resolve(config.harnessFactory);
    if (!isSupportedNodeVersion()) {
      return Promise.reject(
        new DshError(
          "dsh_node_unsupported",
          "DeepSeek Harness requires Node.js 24.22.3+ or 26.13.1+",
          { retryable: false }
        )
      );
    }
    if (!factoryPromise) {
      factoryPromise = import("@deepseek-ai/dsh-sdk-client")
        .then((mod) => {
          if (typeof mod.DeepSeekHarness !== "function") {
            throw new DshError(
              "dsh_start_failed",
              "DeepSeek Harness runtime failed to start",
              { retryable: true, runtimeLost: true }
            );
          }
          return (options) => new mod.DeepSeekHarness(options);
        })
        .catch((error) => {
          factoryPromise = null;
          throw error;
        });
    }
    return factoryPromise;
  }

  function createRecord(tenant, key, userId, think, capability, toolsEnabled) {
    return {
      key,
      tenant,
      tenantId: tenant.id,
      userId,
      think,
      capability,
      toolsEnabled,
      busy: false,
      warming: false,
      closed: false,
      harness: null,
      startPromise: null,
      rootDir: null,
      dshHome: null,
      workspace: null,
      patchPath: null,
      idleTimer: null,
      lastUsedAt: Date.now(),
      bridge: null,
      activeRun: null,
    };
  }

  function clearIdle(record) {
    if (record.idleTimer) {
      clearTimeout(record.idleTimer);
      record.idleTimer = null;
    }
  }

  function processCount(tenant) {
    return tenant.runtimes.size + tenant.closing;
  }

  function tryTakeRuntime(tenant, key, userId, think, capability, toolsEnabled) {
    const existing = tenant.runtimes.get(key);
    if (existing && !existing.closed) {
      if (existing.busy) return null;
      existing.busy = true;
      existing.lastUsedAt = Date.now();
      clearIdle(existing);
      return existing;
    }
    if (processCount(tenant) >= config.maxProcesses) return null;
    const record = createRecord(tenant, key, userId, think, capability, toolsEnabled);
    record.busy = true;
    tenant.runtimes.set(key, record);
    return record;
  }

  function findEvictable(tenant) {
    let candidate = null;
    for (const record of tenant.runtimes.values()) {
      if (record.closed || record.busy || record.warming) continue;
      if (!candidate || record.lastUsedAt < candidate.lastUsedAt) candidate = record;
    }
    return candidate;
  }

  function scheduleIdle(record) {
    clearIdle(record);
    if (record.closed || record.busy || shuttingDown) return;
    record.idleTimer = setTimeout(() => {
      record.idleTimer = null;
      if (record.closed || record.busy || shuttingDown) return;
      if (record.tenant.queue.some((waiter) => !waiter.settled && waiter.key === record.key)) {
        scheduleDrain(record.tenant);
        return;
      }
      discardRuntime(record, { replacement: false }).catch(() => {});
    }, config.idleMs);
    if (record.idleTimer.unref) record.idleTimer.unref();
  }

  function releaseRuntime(record) {
    if (record.busy) record.busy = false;
    if (record.closed) {
      scheduleDrain(record.tenant);
      return;
    }
    record.lastUsedAt = Date.now();
    scheduleIdle(record);
    scheduleDrain(record.tenant);
  }

  function settleWaiter(waiter, fn, value) {
    if (waiter.settled) return;
    waiter.settled = true;
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener("abort", waiter.onAbort);
    }
    fn(value);
  }

  function scheduleDrain(tenant) {
    if (shuttingDown) return;
    if (tenant.draining) {
      tenant.drainAgain = true;
      return;
    }
    if (tenant.drainScheduled) return;
    tenant.drainScheduled = true;
    queueMicrotask(() => {
      tenant.drainScheduled = false;
      drainTenant(tenant).catch(() => {});
    });
  }

  async function drainTenant(tenant) {
    if (tenant.draining) {
      tenant.drainAgain = true;
      return;
    }
    tenant.draining = true;
    try {
      while (tenant.queue.length && !shuttingDown) {
        let granted = false;
        for (let index = 0; index < tenant.queue.length; index += 1) {
          const waiter = tenant.queue[index];
          if (waiter.settled) {
            tenant.queue.splice(index, 1);
            index -= 1;
            continue;
          }
          if (waiter.signal?.aborted) {
            tenant.queue.splice(index, 1);
            settleWaiter(waiter, waiter.reject, abortError());
            index -= 1;
            continue;
          }
          const record = tryTakeRuntime(
            tenant,
            waiter.key,
            waiter.userId,
            waiter.think,
            waiter.capability,
            waiter.toolsEnabled
          );
          if (!record) continue;
          tenant.queue.splice(index, 1);
          settleWaiter(waiter, waiter.resolve, record);
          granted = true;
          break;
        }
        if (granted) continue;
        const needsNewSlot = tenant.queue.some(
          (waiter) => !waiter.settled && !tenant.runtimes.has(waiter.key)
        );
        if (!needsNewSlot) break;
        const evictable = findEvictable(tenant);
        if (!evictable) break;
        await discardRuntime(evictable, { replacement: false });
      }
    } finally {
      tenant.draining = false;
      if (tenant.drainAgain && !shuttingDown) {
        tenant.drainAgain = false;
        if (tenant.queue.length) scheduleDrain(tenant);
      }
    }
  }

  function discardRuntime(record, { replacement = false } = {}) {
    if (record.closed) return Promise.resolve();
    record.closed = true;
    clearIdle(record);
    const tenant = record.tenant;
    const activeRun = record.activeRun;
    record.activeRun = null;
    if (activeRun && typeof activeRun.cancel === "function") {
      try {
        activeRun.cancel();
      } catch {
      }
    }
    let counted = false;
    if (tenant.runtimes.get(record.key) === record) {
      tenant.runtimes.delete(record.key);
      tenant.closing += 1;
      counted = true;
    }
    const task = (async () => {
      try {
        if (record.harness && typeof record.harness.close === "function") {
          try {
            await record.harness.close();
          } catch {
          }
        }
        const bridge = record.bridge;
        record.bridge = null;
        if (bridge && typeof bridge.close === "function") {
          try {
            await bridge.close();
          } catch {
          }
        }
        if (record.rootDir) {
          try {
            await fsp.rm(record.rootDir, { recursive: true, force: true });
          } catch {
          }
        }
      } finally {
        if (counted) tenant.closing = Math.max(0, tenant.closing - 1);
        if (replacement && !shuttingDown && config.enabled && config.valid) {
          startReplacement(record);
        }
        scheduleDrain(tenant);
      }
    })();
    closingTasks.add(task);
    task.finally(() => closingTasks.delete(task)).catch(() => {});
    return task;
  }

  function startReplacement(previous) {
    if (shuttingDown) return;
    if (!config.harnessFactory && !isSupportedNodeVersion()) return;
    const tenant = previous.tenant;
    if (tenant.queue.length > 0 || tenant.runtimes.has(previous.key)) return;
    if (processCount(tenant) >= config.maxProcesses) return;
    const replacement = createRecord(
      tenant,
      previous.key,
      previous.userId,
      previous.think,
      previous.capability,
      previous.toolsEnabled
    );
    replacement.warming = true;
    tenant.runtimes.set(replacement.key, replacement);
    ensureStarted(replacement)
      .then(() => {
        replacement.warming = false;
        if (replacement.busy || replacement.closed) return;
        scheduleIdle(replacement);
        scheduleDrain(tenant);
      })
      .catch((error) => {
        replacement.warming = false;
        if (replacement.busy || replacement.closed) return;
        const mapped = mapStartError(error);
        tenant.lastError = sanitizeError(mapped);
        discardRuntime(replacement, { replacement: false }).catch(() => {});
      });
  }

  function depsReady() {
    return Boolean(config.enabled && config.valid && !shuttingDown);
  }

  async function acquireRuntime(tenantId, userId, think, capability, toolsEnabled, signal) {
    if (shuttingDown) {
      throw new DshError("dsh_runtime_failed", "DeepSeek Harness is shutting down", {
        retryable: true,
      });
    }
    if (!config.enabled) {
      throw new DshError("dsh_invalid_config", "DeepSeek Harness is disabled");
    }
    if (!config.valid) {
      throw new DshError("dsh_invalid_config", config.errorMessage || "Invalid DeepSeek Harness configuration");
    }
    if (signal?.aborted) throw abortError();
    const tenant = getTenant(tenantId);
    const key = runtimeKey(tenantId, userId, think, capability, toolsEnabled);
    const direct = tryTakeRuntime(
      tenant,
      key,
      userId,
      think,
      capability,
      toolsEnabled
    );
    if (direct) return direct;
    if (tenant.queue.length >= config.maxQueue) {
      throw new DshError("dsh_busy", "DeepSeek Harness is busy; please try again later", {
        retryable: true,
      });
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        key,
        userId,
        think,
        capability,
        toolsEnabled,
        signal,
        resolve,
        reject,
        settled: false,
        onAbort: null,
      };
      if (signal) {
        waiter.onAbort = () => {
          if (waiter.settled) return;
          const index = tenant.queue.indexOf(waiter);
          if (index >= 0) tenant.queue.splice(index, 1);
          settleWaiter(waiter, reject, abortError());
          scheduleDrain(tenant);
        };
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      tenant.queue.push(waiter);
      scheduleDrain(tenant);
    });
  }

  async function prepareRuntimeDirs(record) {
    await fsp.mkdir(config.homeRoot, { recursive: true });
    record.rootDir = await fsp.mkdtemp(path.join(config.homeRoot, "rt-"));
    record.dshHome = path.join(record.rootDir, "dsh-home");
    record.workspace = path.join(record.rootDir, "workspace");
    await fsp.mkdir(record.dshHome, { recursive: true });
    await fsp.mkdir(record.workspace, { recursive: true });
    record.patchPath = path.join(record.dshHome, "assistant.patch.yml");
    await writeRuntimePatch(config, record, record.patchPath);
  }

  async function ensureStarted(record) {
    if (record.startPromise) {
      try {
        return await record.startPromise;
      } catch (error) {
        throw mapStartError(error);
      }
    }
    const closeBridge = async () => {
      const bridge = record.bridge;
      record.bridge = null;
      if (bridge && typeof bridge.close === "function") {
        try {
          await bridge.close();
        } catch {
        }
      }
    };
    const failClosedStart = async (harness = null) => {
      if (harness && typeof harness.close === "function") {
        try {
          await harness.close();
        } catch {
        }
      }
      await closeBridge();
      if (!harness && record.rootDir) {
        try {
          await fsp.rm(record.rootDir, { recursive: true, force: true });
        } catch {
        }
      }
      throw new DshError("dsh_runtime_failed", "DeepSeek Harness runtime failed", {
        retryable: true,
        runtimeLost: true,
      });
    };
    const ensureBridge = async () => {
      if (record.bridge) return record.bridge;
      const bridge = createDshBridge({
        onEvent: (payload) => {
          const run = record.activeRun;
          if (run && typeof run.receiveEvent === "function") run.receiveEvent(payload);
        },
        onToolCall: (call) => {
          const run = record.activeRun;
          if (!record.toolsEnabled || !run || typeof run.onToolCall !== "function") {
            return {
              ok: false,
              error: { code: "tool_unavailable", message: "Tool is unavailable" },
            };
          }
          return run.onToolCall({ ...call, signal: run.signal });
        },
      });
      record.bridge = bridge;
      try {
        await bridge.start();
      } catch (error) {
        if (record.bridge === bridge) record.bridge = null;
        try {
          await bridge.close();
        } catch {
        }
        throw error;
      }
      return bridge;
    };
    record.startPromise = (async () => {
      if (record.closed) await failClosedStart();
      const factory = await resolveFactory();
      if (record.closed) await failClosedStart();
      await prepareRuntimeDirs(record);
      if (record.closed) await failClosedStart();
      const bridge = await ensureBridge();
      if (record.closed) await failClosedStart();
      const options = {
        profile: DSH_PROFILE,
        patches: [record.patchPath],
        dshHome: record.dshHome,
        cwd: record.workspace,
        processCwd: record.workspace,
        env: buildChildEnv(config, bridge, record.toolsEnabled),
        provider: "ollama",
        model: config.model,
        reasoningEffort: record.think ? "medium" : "off",
        maxTokens: config.maxTokens,
        initializeTimeoutMs: config.initializeTimeoutMs,
      };
      const harness = await factory(options);
      if (record.closed) await failClosedStart(harness);
      if (
        !harness ||
        typeof harness.session !== "function" ||
        typeof harness.close !== "function"
      ) {
        throw new Error("Harness factory returned an invalid harness");
      }
      record.harness = harness;
      if (typeof harness.start === "function") await harness.start();
      if (record.closed) {
        throw new DshError("dsh_runtime_failed", "DeepSeek Harness runtime failed", {
          retryable: true,
          runtimeLost: true,
        });
      }
      return harness;
    })();
    try {
      return await record.startPromise;
    } catch (error) {
      throw mapStartError(error);
    }
  }

  async function runPreflight() {
    const factory = await resolveFactory();
    let rootDir = null;
    let harness = null;
    try {
      await fsp.mkdir(config.homeRoot, { recursive: true });
      rootDir = await fsp.mkdtemp(path.join(config.homeRoot, "preflight-"));
      const dshHome = path.join(rootDir, "dsh-home");
      const workspace = path.join(rootDir, "workspace");
      await fsp.mkdir(dshHome, { recursive: true });
      await fsp.mkdir(workspace, { recursive: true });
      const patchPath = path.join(dshHome, "assistant.patch.yml");
      await writeRuntimePatch(config, { dshHome, workspace }, patchPath, null);
      const options = {
        profile: DSH_PROFILE,
        patches: [patchPath],
        dshHome,
        cwd: workspace,
        processCwd: workspace,
        env: buildChildEnv(config, null, false),
        provider: "ollama",
        model: config.model,
        reasoningEffort: "off",
        maxTokens: 1,
        initializeTimeoutMs: config.initializeTimeoutMs,
      };
      harness = await factory(options);
      if (
        !harness ||
        typeof harness.session !== "function" ||
        (harness.close !== undefined && typeof harness.close !== "function")
      ) {
        throw new DshError("dsh_start_failed", "DeepSeek Harness runtime failed to start", {
          retryable: true,
        });
      }
      if (typeof harness.start === "function") await harness.start();
      const session = harness.session(
        `preflight-${crypto.randomUUID().replace(/-/g, "")}`
      );
      if (!session || typeof session.run !== "function") {
        throw new DshError("dsh_start_failed", "DeepSeek Harness runtime failed to start", {
          retryable: true,
        });
      }
      const result = await raceWithGuard(
        Promise.resolve().then(() => session.run(PREFLIGHT_PROMPT)),
        { timeoutMs: config.initializeTimeoutMs }
      );
      if (result?.finishReason === "error" || result?.finishReason === "aborted") {
        const mapped = classifyPreflightText(collectErrorText(result));
        if (mapped) throw mapped;
        throw new DshError("dsh_start_failed", "DeepSeek Harness startup check failed", {
          retryable: true,
        });
      }
      return { ok: true, at: Date.now() };
    } finally {
      if (harness && typeof harness.close === "function") {
        try {
          await harness.close();
        } catch {
        }
      }
      if (rootDir) {
        try {
          await fsp.rm(rootDir, { recursive: true, force: true });
        } catch {
        }
      }
    }
  }

  async function preflight({ force = false } = {}) {
    if (!config.enabled) return { skipped: true, reason: "disabled" };
    if (!config.valid) {
      const error = new DshError(
        "dsh_invalid_config",
        config.errorMessage || "Invalid DeepSeek Harness configuration"
      );
      preflightError = error;
      throw error;
    }
    if (config.harnessFactory && !force) {
      return { skipped: true, reason: "test_factory" };
    }
    if (preflightResult && !force) return preflightResult;
    if (preflightPromise) return preflightPromise;
    preflightPromise = runPreflight()
      .then((result) => {
        preflightResult = result;
        preflightError = null;
        return result;
      })
      .catch((error) => {
        const mapped = mapPreflightError(error);
        preflightError = mapped;
        throw mapped;
      })
      .finally(() => {
        preflightPromise = null;
      });
    return preflightPromise;
  }

  async function *streamChatParts(options = {}) {
    if (!config.enabled) {
      throw new DshError("dsh_invalid_config", "DeepSeek Harness is disabled");
    }
    if (!config.valid) {
      throw new DshError("dsh_invalid_config", config.errorMessage || "Invalid DeepSeek Harness configuration");
    }
    const {
      tenantId,
      userId,
      message,
      system,
      history = [],
      attachmentContext = null,
      think = false,
      signal,
      capability = "ask",
      tools = false,
      onToolCall,
    } = options;
    if (typeof tenantId !== "string" || !tenantId || typeof userId !== "string" || !userId) {
      throw new DshError("dsh_invalid_config", "DeepSeek Harness requires a tenant and user");
    }
    if (typeof message !== "string") {
      throw new DshError("dsh_invalid_config", "DeepSeek Harness requires a message");
    }
    const capabilityName = normalizeCapability(capability);
    const toolsEnabled = tools === true;

    const built = buildPrompt({
      message,
      system,
      history,
      attachmentContext,
      config,
    });
    const tenant = getTenant(tenantId);
    let record;
    try {
      record = await acquireRuntime(
        tenantId,
        userId,
        Boolean(think),
        capabilityName,
        toolsEnabled,
        signal
      );
    } catch (error) {
      const mapped = mapTurnError(error);
      if (mapped.name !== "AbortError") tenant.lastError = sanitizeError(mapped);
      throw mapped;
    }

    let discard = false;
    let replacement = false;
    let activeRun = null;
    let completedRun = false;
    let onExternalAbort = null;
    try {
      if (signal?.aborted) throw abortError();
      const harness = await ensureStarted(record);
      if (signal?.aborted) throw abortError();
      if (built.noticeText) {
        yield { type: "notice", text: built.noticeText };
      }
      if (signal?.aborted) throw abortError();

      const sessionId = `session-${crypto.randomUUID().replace(/-/g, "")}`;
      const eventQueue = createAsyncQueue();
      const runController = new AbortController();
      let runSettled = false;
      let lastSeq = 0;
      let streamGap = false;
      let liveContentEmitted = false;
      let emittedText = "";
      let emittedReasoning = "";
      let activeAttempt = null;
      let lastRevision = null;
      const countedAttempts = new Set();

      onExternalAbort = () => {
        try {
          runController.abort();
        } catch {
        }
      };
      if (signal) signal.addEventListener("abort", onExternalAbort, { once: true });

      activeRun = {
        signal: runController.signal,
        receiveEvent(payload) {
          if (!payload || typeof payload !== "object" || payload.sessionId !== sessionId) return;
          if (eventQueue.size >= MAX_EVENT_QUEUE) {
            streamGap = true;
            return;
          }
          eventQueue.push({ kind: "event", payload });
        },
        onToolCall: typeof onToolCall === "function" ? onToolCall : null,
        cancel() {
          if (!runController.signal.aborted) runController.abort();
        },
      };
      record.activeRun = activeRun;

      const session = harness.session(sessionId);
      const runPromise = Promise.resolve().then(() => session.run(built.promptText));
      const guarded = raceWithGuard(runPromise, {
        signal,
        timeoutMs: config.turnTimeoutMs,
        onTimeout: () => {
          if (!runController.signal.aborted) runController.abort();
        },
      });
      guarded.then(
        (result) => {
          if (runSettled) return;
          runSettled = true;
          eventQueue.push({ kind: "settled", result });
        },
        (error) => {
          if (runSettled) return;
          runSettled = true;
          eventQueue.push({ kind: "settled", error });
        }
      );

      const acceptFrame = (payload) => {
        const attemptId = payload.attemptId;
        if (typeof attemptId !== "string" || !attemptId) return false;
        if (activeAttempt === null) {
          activeAttempt = attemptId;
          lastRevision = null;
        } else if (activeAttempt !== attemptId) {
          if (liveContentEmitted) return false;
          activeAttempt = attemptId;
          lastRevision = null;
        }
        const revision = payload.revision;
        if (!Number.isInteger(revision) || revision < 1) {
          streamGap = true;
          return false;
        }
        if (lastRevision === null) {
          lastRevision = revision;
          return true;
        }
        if (revision === lastRevision + 1) {
          lastRevision = revision;
          return true;
        }
        if (revision === 1) {
          lastRevision = 1;
          return true;
        }
        streamGap = true;
        return false;
      };

      let settledError = null;
      let result = null;
      while (true) {
        const item = await eventQueue.shift();
        if (item.kind === "settled") {
          completedRun = true;
          if (item.error) settledError = item.error;
          else result = item.result;
          break;
        }
        const payload = item.payload;
        if (!payload || typeof payload !== "object") continue;
        const seq = payload.seq;
        if (!Number.isInteger(seq) || seq < 1 || seq <= lastSeq) continue;
        if (seq !== lastSeq + 1) streamGap = true;
        lastSeq = seq;
        const type = payload.type;
        if (type === "start" || type === "end") {
          acceptFrame(payload);
          continue;
        }
        if (type !== "chunk") continue;
        const chunk = payload.chunk;
        if (!chunk || typeof chunk !== "object") continue;
        if (chunk.type === "usage") {
          const attemptId = payload.attemptId;
          if (typeof attemptId !== "string" || !attemptId) continue;
          if (countedAttempts.has(attemptId)) continue;
          const part = makeUsagePart(chunk.usage);
          if (part) {
            countedAttempts.add(attemptId);
            yield part;
          }
          continue;
        }
        if (!acceptFrame(payload)) continue;
        if (chunk.type === "text-delta") {
          if (typeof chunk.text !== "string" || !chunk.text) continue;
          if (streamGap) continue;
          liveContentEmitted = true;
          emittedText += chunk.text;
          yield { type: "content", text: chunk.text };
        } else if (chunk.type === "reasoning-delta") {
          if (!think || typeof chunk.text !== "string" || !chunk.text) continue;
          if (streamGap || liveContentEmitted) continue;
          emittedReasoning += chunk.text;
          yield { type: "thinking", text: chunk.text };
        }
      }

      if (settledError) throw settledError;
      if (result?.finishReason === "error") {
        throw new DshError(
          "dsh_runtime_failed",
          "DeepSeek Harness runtime failed to complete the request",
          { retryable: true }
        );
      }
      if (result?.finishReason === "aborted") {
        if (signal?.aborted) throw abortError();
        throw new DshError("dsh_runtime_failed", "DeepSeek Harness request was aborted", {
          retryable: true,
        });
      }

      const assistant = extractAssistantResult(result);
      if (think && assistant.reasoning && !liveContentEmitted) {
        if (!emittedReasoning) {
          emittedReasoning = assistant.reasoning;
          yield { type: "thinking", text: assistant.reasoning };
        } else if (assistant.reasoning.startsWith(emittedReasoning)) {
          const suffix = assistant.reasoning.slice(emittedReasoning.length);
          if (suffix) {
            emittedReasoning = assistant.reasoning;
            yield { type: "thinking", text: suffix };
          }
        }
      }
      if (assistant.text) {
        let missing = "";
        if (!emittedText) {
          emittedText = assistant.text;
          missing = assistant.text;
        } else if (assistant.text.startsWith(emittedText)) {
          missing = assistant.text.slice(emittedText.length);
          emittedText = assistant.text;
        }
        if (missing) yield { type: "content", text: missing };
      }
      if (countedAttempts.size === 0) {
        const usagePart = makeUsagePart(extractRunUsage(result));
        if (usagePart) yield usagePart;
      }
      tenant.lastError = null;
    } catch (error) {
      const mapped = mapTurnError(error);
      if (mapped.name === "AbortError") {
        discard = true;
      } else {
        tenant.lastError = sanitizeError(mapped);
        if (
          mapped.code === "dsh_timeout" ||
          mapped.code === "dsh_start_failed" ||
          mapped.code === "dsh_node_unsupported" ||
          (mapped.code === "dsh_runtime_failed" && mapped.runtimeLost)
        ) {
          discard = true;
          replacement = Boolean(mapped.runtimeLost && mapped.code === "dsh_runtime_failed");
        }
      }
      if (discard) {
        discardRuntime(record, { replacement }).catch(() => {});
      }
      throw mapped;
    } finally {
      if (signal && onExternalAbort) {
        signal.removeEventListener("abort", onExternalAbort);
      }
      if (record.activeRun === activeRun) record.activeRun = null;
      if (!completedRun && activeRun) {
        activeRun.cancel();
        await discardRuntime(record, { replacement: false }).catch(() => {});
      } else {
        releaseRuntime(record);
      }
    }
  }

  async function completeChat(options = {}) {
    const { onUsage, ...streamOptions } = options;
    let content = "";
    for await (const part of streamChatParts({
      ...streamOptions,
      capability: "chat",
      tools: false,
      think: Boolean(options.think),
    })) {
      if (part.type === "usage") {
        if (typeof onUsage === "function") await onUsage(part);
        continue;
      }
      if (part.type === "content" || part.type === "notice") content += part.text;
    }
    return { content };
  }

  function getStatus(tenantId) {
    const tenant = tenantId ? tenants.get(String(tenantId)) : null;
    const nodeSupported = Boolean(config.harnessFactory) || isSupportedNodeVersion();
    const configured = Boolean(config.enabled && config.valid && nodeSupported);
    const configError = config.enabled && !config.valid
      ? {
          code: "dsh_invalid_config",
          message: config.errorMessage || "Invalid DeepSeek Harness configuration",
          retryable: false,
          at: null,
        }
      : null;
    const preflightSanitized = preflightError ? sanitizeError(preflightError) : null;
    let status;
    if (!config.enabled) status = "disabled";
    else if (!config.valid) status = "invalid_config";
    else if (!nodeSupported) status = "node_unsupported";
    else if (tenant?.lastError || preflightError) status = "error";
    else status = "ready";
    return {
      enabled: config.enabled,
      configured,
      status,
      node: process.versions.node,
      dsh: DSH_VERSION,
      model: config.model,
      contextWindow: config.contextWindow,
      maxTokens: config.maxTokens,
      headroomTokens: config.headroomTokens,
      spillMaxInlineTokens: config.spillMaxInlineTokens,
      processCount: tenant ? processCount(tenant) : 0,
      maxProcesses: config.maxProcesses,
      queued: tenant ? tenant.queue.length : 0,
      maxQueue: config.maxQueue,
      preflight: preflightResult
        ? { ok: true, at: preflightResult.at }
        : preflightError
          ? { ok: false, error: preflightSanitized }
          : null,
      lastError: tenant?.lastError || configError || preflightSanitized || null,
    };
  }

  function shutdown() {
    if (shutdownPromise) return shutdownPromise;
    shuttingDown = true;
    shutdownPromise = (async () => {
      for (const tenant of tenants.values()) {
        for (const waiter of tenant.queue.splice(0)) {
          settleWaiter(
            waiter,
            waiter.reject,
            new DshError("dsh_runtime_failed", "DeepSeek Harness is shutting down", {
              retryable: true,
            })
          );
        }
        for (const record of [...tenant.runtimes.values()]) {
          await discardRuntime(record, { replacement: false });
        }
      }
      while (closingTasks.size > 0) {
        await Promise.allSettled([...closingTasks]);
      }
    })();
    return shutdownPromise;
  }

  return {
    config,
    streamChatParts,
    completeChat,
    preflight,
    getStatus,
    shutdown,
    isEnabled: () => config.enabled,
  };
}

let defaultEngine = null;

function getDefaultEngine() {
  if (!defaultEngine) defaultEngine = createDshEngine();
  return defaultEngine;
}

function isEnabled(env = process.env) {
  return env.DSH_ENABLED === "true";
}

function getStatus(tenantId) {
  return getDefaultEngine().getStatus(tenantId);
}

async function shutdown() {
  if (!defaultEngine) return;
  const engine = defaultEngine;
  defaultEngine = null;
  await engine.shutdown();
}

async function completeChat(options = {}) {
  return getDefaultEngine().completeChat(options);
}

async function preflight(options = {}) {
  return getDefaultEngine().preflight(options);
}

function setDefaultEngineForTests(engine) {
  defaultEngine = engine;
}

function resetDefaultEngineForTests() {
  defaultEngine = null;
}

module.exports = {
  DshError,
  isDshError,
  isEnabled,
  isSupportedNodeVersion,
  createDshEngine,
  getDefaultEngine,
  completeChat,
  preflight,
  getStatus,
  shutdown,
  setDefaultEngineForTests,
  resetDefaultEngineForTests,
  contextBudgetChars,
  buildPrompt,
  buildChildEnv,
  buildRuntimePatch,
  extractAssistantResult,
};
