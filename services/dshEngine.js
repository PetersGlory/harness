const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const DEFAULT_MODEL = "qwen3:8b";
const DEFAULT_OPENAI_URL = "http://127.0.0.1:11434/v1";
const DEFAULT_NUM_CTX = 8192;
const DEFAULT_MAX_TOKENS_CAP = 512;
const DEFAULT_MAX_TOKENS_FLOOR = 128;
const DEFAULT_IDLE_MS = 600000;
const DEFAULT_MAX_PROCESSES = 2;
const DEFAULT_TURN_TIMEOUT_MS = 240000;
const DEFAULT_MAX_QUEUE = 8;
const DEFAULT_INITIALIZE_TIMEOUT_MS = 60000;
const DEFAULT_SYSTEM_PROMPT =
  "You are a helpful assistant. Follow the instructions and user message in the prompt.";
const PI_AI_SAFETY_TOKENS = 4096;
const PROMPT_WRAPPER_TOKENS = 256;
const CHARS_PER_TOKEN = 3;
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
const PATCH_PATH = path.join(__dirname, "..", "scripts", "dsh-locked.patch.yml");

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
  const contextWindow = parseInteger(env.OLLAMA_NUM_CTX, DEFAULT_NUM_CTX);
  if (!Number.isInteger(contextWindow) || contextWindow < 8192) {
    errors.push("OLLAMA_NUM_CTX must be an integer of at least 8192 for DSH");
  }
  const defaultMaxTokens = Number.isInteger(contextWindow) && contextWindow >= 8192
    ? Math.min(DEFAULT_MAX_TOKENS_CAP, Math.max(DEFAULT_MAX_TOKENS_FLOOR, Math.floor(contextWindow / 8)))
    : DEFAULT_MAX_TOKENS_CAP;
  const maxTokens = parseInteger(env.DSH_MAX_TOKENS, defaultMaxTokens);
  if (!Number.isInteger(maxTokens) || maxTokens < 1 || (Number.isInteger(contextWindow) && maxTokens >= contextWindow)) {
    errors.push("DSH_MAX_TOKENS must be a positive integer below OLLAMA_NUM_CTX");
  }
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

  const model = typeof env.DSH_MODEL === "string" && env.DSH_MODEL.trim()
    ? env.DSH_MODEL.trim()
    : typeof env.OLLAMA_MODEL === "string" && env.OLLAMA_MODEL.trim()
      ? env.OLLAMA_MODEL.trim()
      : DEFAULT_MODEL;
  if (!model || model.length > 255 || /[\u0000-\u001f\u007f]/.test(model)) {
    errors.push("DSH_MODEL is invalid");
  }

  let openaiUrl = DEFAULT_OPENAI_URL;
  try {
    openaiUrl = normalizeOpenAIUrl(env.OLLAMA_OPENAI_URL || DEFAULT_OPENAI_URL);
  } catch {
    errors.push("OLLAMA_OPENAI_URL must be a valid http(s) URL without credentials");
  }

  const homeRoot = expandHome(env.DSH_HOME_ROOT || path.join(os.homedir(), ".harness", "dsh"));
  if (!homeRoot) errors.push("DSH_HOME_ROOT is invalid");
  if (!fs.existsSync(PATCH_PATH)) errors.push("DSH locked profile patch is missing");

  return {
    enabled,
    valid: errors.length === 0,
    errorMessage: errors.length ? `Invalid DeepSeek Harness configuration: ${errors[0]}` : null,
    errors,
    model,
    openaiUrl,
    contextWindow,
    maxTokens,
    idleMs,
    maxProcesses,
    turnTimeoutMs,
    maxQueue,
    initializeTimeoutMs,
    homeRoot,
    patchPath: PATCH_PATH,
    systemPrompt: env.DSH_SYSTEM_PROMPT || DEFAULT_SYSTEM_PROMPT,
    harnessFactory,
  };
}

function contextBudgetChars(config) {
  const tokens = config.contextWindow - PI_AI_SAFETY_TOKENS - config.maxTokens - PROMPT_WRAPPER_TOKENS;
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

function buildChildEnv(config) {
  const env = {};
  for (const key of SAFE_CHILD_ENV_KEYS) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  env.DSH_OLLAMA_API_KEY = "ollama-local";
  env.OLLAMA_OPENAI_URL = config.openaiUrl;
  env.DSH_MODEL = config.model;
  env.OLLAMA_NUM_CTX = String(config.contextWindow);
  env.DSH_SYSTEM_PROMPT = config.systemPrompt;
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

function raceWithGuard(promise, { signal, timeoutMs }) {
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

function runtimeKey(tenantId, userId, think) {
  return `${tenantId}:${userId}:${think ? "think" : "plain"}`;
}

function createDshEngine({ env = process.env, harnessFactory = null } = {}) {
  const config = readConfig(env, harnessFactory);
  const tenants = new Map();
  const closingTasks = new Set();
  let factoryPromise = null;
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

  function createRecord(tenant, key, userId, think) {
    return {
      key,
      tenant,
      tenantId: tenant.id,
      userId,
      think,
      busy: false,
      warming: false,
      closed: false,
      harness: null,
      startPromise: null,
      rootDir: null,
      dshHome: null,
      workspace: null,
      idleTimer: null,
      lastUsedAt: Date.now(),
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

  function tryTakeRuntime(tenant, key, userId, think) {
    const existing = tenant.runtimes.get(key);
    if (existing && !existing.closed) {
      if (existing.busy) return null;
      existing.busy = true;
      existing.lastUsedAt = Date.now();
      clearIdle(existing);
      return existing;
    }
    if (processCount(tenant) >= config.maxProcesses) return null;
    const record = createRecord(tenant, key, userId, think);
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
          const record = tryTakeRuntime(tenant, waiter.key, waiter.userId, waiter.think);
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
    const replacement = createRecord(tenant, previous.key, previous.userId, previous.think);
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

  async function acquireRuntime(tenantId, userId, think, signal) {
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
    const key = runtimeKey(tenantId, userId, think);
    const direct = tryTakeRuntime(tenant, key, userId, think);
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
  }

  async function ensureStarted(record) {
    if (record.startPromise) {
      try {
        return await record.startPromise;
      } catch (error) {
        throw mapStartError(error);
      }
    }
    const failClosedStart = async (harness = null) => {
      if (harness && typeof harness.close === "function") {
        try {
          await harness.close();
        } catch {
        }
      }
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
    record.startPromise = (async () => {
      if (record.closed) await failClosedStart();
      const factory = await resolveFactory();
      if (record.closed) await failClosedStart();
      await prepareRuntimeDirs(record);
      if (record.closed) await failClosedStart();
      const options = {
        profile: "sdk-minimal",
        patches: [config.patchPath],
        dshHome: record.dshHome,
        cwd: record.workspace,
        processCwd: record.workspace,
        env: buildChildEnv(config),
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
    } = options;
    if (typeof tenantId !== "string" || !tenantId || typeof userId !== "string" || !userId) {
      throw new DshError("dsh_invalid_config", "DeepSeek Harness requires a tenant and user");
    }
    if (typeof message !== "string") {
      throw new DshError("dsh_invalid_config", "DeepSeek Harness requires a message");
    }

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
      record = await acquireRuntime(tenantId, userId, Boolean(think), signal);
    } catch (error) {
      const mapped = mapTurnError(error);
      if (mapped.name !== "AbortError") tenant.lastError = sanitizeError(mapped);
      throw mapped;
    }

    let discard = false;
    let replacement = false;
    try {
      if (signal?.aborted) throw abortError();
      const harness = await ensureStarted(record);
      if (signal?.aborted) throw abortError();
      const session = harness.session();
      const runPromise = Promise.resolve().then(() => session.run(built.promptText));
      const result = await raceWithGuard(runPromise, {
        signal,
        timeoutMs: config.turnTimeoutMs,
      });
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
      tenant.lastError = null;
      if (built.noticeText) {
        yield { type: "notice", text: built.noticeText };
      }
      if (think && assistant.reasoning) {
        yield { type: "thinking", text: assistant.reasoning };
      }
      if (assistant.text) {
        yield { type: "content", text: assistant.text };
      }
    } catch (error) {
      const mapped = mapTurnError(error);
      if (mapped.name === "AbortError") {
        discard = true;
      } else {
        tenant.lastError = sanitizeError(mapped);
        if (
          mapped.code === "dsh_timeout" ||
          mapped.code === "dsh_start_failed" ||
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
      releaseRuntime(record);
    }
  }

  function getStatus(tenantId) {
    const tenant = tenantId ? tenants.get(String(tenantId)) : null;
    const nodeSupported = Boolean(config.harnessFactory) || isSupportedNodeVersion();
    const configured = Boolean(config.enabled && config.valid && nodeSupported);
    let status;
    if (!config.enabled) status = "disabled";
    else if (!config.valid) status = "invalid_config";
    else if (!nodeSupported) status = "node_unsupported";
    else if (tenant?.lastError) status = "error";
    else status = "ready";
    const configError = config.enabled && !config.valid
      ? {
          code: "dsh_invalid_config",
          message: config.errorMessage || "Invalid DeepSeek Harness configuration",
          retryable: false,
          at: null,
        }
      : null;
    return {
      enabled: config.enabled,
      configured,
      status,
      node: process.versions.node,
      dsh: DSH_VERSION,
      model: config.model,
      contextWindow: config.contextWindow,
      maxTokens: config.maxTokens,
      processCount: tenant ? processCount(tenant) : 0,
      maxProcesses: config.maxProcesses,
      queued: tenant ? tenant.queue.length : 0,
      maxQueue: config.maxQueue,
      lastError: tenant?.lastError || configError || null,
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
  getStatus,
  shutdown,
  setDefaultEngineForTests,
  resetDefaultEngineForTests,
  contextBudgetChars,
  buildPrompt,
  extractAssistantResult,
};
