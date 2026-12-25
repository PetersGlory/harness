import { defineTool } from "@deepseek-ai/dsh-tools";

export const name = "dsh-bridge";
export const inject = ["tools"];

const MAX_QUEUE = 2000;
const MAX_EVENT_CHARS = 256 * 1024;
const MAX_TOOL_RESPONSE_BYTES = 1024 * 1024;
const BRIDGE_URL = typeof process.env.DSH_BRIDGE_URL === "string"
  ? process.env.DSH_BRIDGE_URL.trim().replace(/\/+$/, "")
  : "";
const BRIDGE_TOKEN = typeof process.env.DSH_BRIDGE_TOKEN === "string"
  ? process.env.DSH_BRIDGE_TOKEN
  : "";
const TOOLS_ENABLED = process.env.DSH_BRIDGE_TOOLS === "true";

let bridgeReady = false;
try {
  const parsed = new URL(BRIDGE_URL);
  bridgeReady = parsed.protocol === "http:"
    && parsed.hostname === "127.0.0.1"
    && parsed.port !== ""
    && parsed.pathname === "/"
    && BRIDGE_TOKEN.length > 0;
} catch {
  bridgeReady = false;
}

let sequence = 0;
let pumping = false;
const queue = [];

function enqueue(payload) {
  const seq = ++sequence;
  if (!bridgeReady || queue.length >= MAX_QUEUE) return;
  let body;
  try {
    body = JSON.stringify({ seq, ...payload });
  } catch {
    return;
  }
  if (body.length > MAX_EVENT_CHARS) return;
  queue.push(body);
  pump();
}

async function pump() {
  if (pumping) return;
  pumping = true;
  try {
    while (queue.length > 0 && bridgeReady) {
      const body = queue.shift();
      try {
        const response = await fetch(`${BRIDGE_URL}/events`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${BRIDGE_TOKEN}`,
          },
          body,
          signal: AbortSignal.timeout(2000),
        });
        await response.text().catch(() => {});
      } catch {
      }
    }
  } finally {
    pumping = false;
    if (queue.length > 0 && bridgeReady) pump();
  }
}

function sanitizeUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  const result = {};
  for (const key of [
    "inputTokens",
    "outputTokens",
    "totalTokens",
    "cacheReadTokens",
    "cacheWriteTokens",
    "reasoningTokens",
  ]) {
    const value = usage[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      result[key] = Math.floor(value);
    }
  }
  if (result.inputTokens === undefined || result.outputTokens === undefined) return null;
  return result;
}

function forwardFrame(frame, sessionId) {
  if (!bridgeReady || !frame || typeof frame !== "object") return;
  if (frame.type === "start") {
    enqueue({
      type: "start",
      sessionId,
      attemptId: frame.attemptId,
      revision: frame.revision,
      turn: frame.turn,
      step: frame.step,
    });
    return;
  }
  if (frame.type === "end") {
    enqueue({
      type: "end",
      sessionId,
      attemptId: frame.attemptId,
      revision: frame.revision,
      index: frame.index,
      outcome: frame.outcome?.kind === "committed"
        ? { kind: "committed", eventType: frame.outcome.eventType }
        : { kind: "abandoned" },
    });
    return;
  }
  if (frame.type !== "chunk" || !frame.chunk) return;
  const chunk = frame.chunk;
  if (chunk.type === "usage") {
    const usage = sanitizeUsage(chunk.usage);
    if (!usage) return;
    enqueue({
      type: "chunk",
      sessionId,
      attemptId: frame.attemptId,
      revision: frame.revision,
      index: frame.index,
      time: frame.time,
      chunk: { type: "usage", usage },
    });
    return;
  }
  if (chunk.type !== "text-delta" && chunk.type !== "reasoning-delta") return;
  if (typeof chunk.text !== "string" || chunk.text.length === 0) return;
  enqueue({
    type: "chunk",
    sessionId,
    attemptId: frame.attemptId,
    revision: frame.revision,
    index: frame.index,
    time: frame.time,
    chunk: { type: chunk.type, index: chunk.index, text: chunk.text },
  });
}

async function readToolResponse(response) {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > MAX_TOOL_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {});
        throw new Error("Tool response is too large");
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock?.();
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function invokeBridgeTool(toolName, args, exec) {
  if (!bridgeReady) throw new Error("Tool bridge is unavailable");
  if (exec?.signal?.aborted) {
    const error = new Error("The operation was aborted");
    error.name = "AbortError";
    throw error;
  }
  const response = await fetch(`${BRIDGE_URL}/tools/call`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${BRIDGE_TOKEN}`,
    },
    body: JSON.stringify({
      name: toolName,
      args: args && typeof args === "object" && !Array.isArray(args) ? args : {},
      callId: typeof exec?.callId === "string" ? exec.callId : undefined,
    }),
    signal: exec?.signal,
  });
  const text = await readToolResponse(response);
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error("Tool service returned an invalid response");
  }
  if (!response.ok || !payload || payload.ok !== true) {
    const message = typeof payload?.error?.message === "string" && payload.error.message
      ? payload.error.message
      : "Tool execution failed";
    throw new Error(message);
  }
  return payload.result === undefined ? null : payload.result;
}

function output() {
  return {
    schema: { type: "json" },
    render: (_args, value) => [{ type: "text", text: JSON.stringify(value ?? null) }],
  };
}

const TOOL_SPECS = [
  {
    dshName: "system_info",
    description: "Get basic information about the user's computer (platform, architecture, hostname, uptime).",
    parameters: {},
  },
  {
    dshName: "file_read",
    description: "Read a file from the user's desktop by path.",
    parameters: {
      path: { type: "string", required: true, description: "Path to the file to read." },
    },
  },
  {
    dshName: "file_write",
    description: "Write text content to a file on the user's desktop.",
    parameters: {
      path: { type: "string", required: true, description: "Path to the file to write." },
      content: { type: "string", required: true, description: "Text content to write." },
    },
  },
  {
    dshName: "system_notify",
    description: "Show a desktop notification to the user.",
    parameters: {
      title: { type: "string", required: true, description: "Notification title." },
      body: { type: "string", description: "Notification body." },
    },
  },
];

export function apply(ctx) {
  if (!bridgeReady) return;
  ctx.on("agent/assistant-stream", ({ agent, frame }) => {
    const sessionId = agent?.session?.id;
    if (typeof sessionId !== "string" || !sessionId) return;
    forwardFrame(frame, sessionId);
  }, { global: true });
  if (!TOOLS_ENABLED) return;
  for (const spec of TOOL_SPECS) {
    ctx.tools.register(defineTool({
      name: spec.dshName,
      host: "independent",
      description: spec.description,
      parameters: spec.parameters,
      output: output(),
      async execute(args, exec) {
        return invokeBridgeTool(spec.dshName, args, exec);
      },
    }));
  }
}
