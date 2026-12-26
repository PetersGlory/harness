const http = require("node:http");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
require("dotenv").config();

const { createDshEngine, buildChildEnv, buildRuntimePatch } = require("../services/dshEngine");

const FIRST_PROMPT = process.env.DSH_SPIKE_PROMPT || "Reply with only the exact token DSH_SPIKE_OK and nothing else.";
const FOLLOW_UP_PROMPT = process.env.DSH_SPIKE_FOLLOW_UP_PROMPT || "Repeat exactly the token from your previous reply, and nothing else.";
const EXPECTED_TOKEN = "DSH_SPIKE_OK";
const useFake = process.argv.includes("--fake");
const runFollowUp = process.env.DSH_SPIKE_FOLLOW_UP !== "0";

function assertNodeVersion() {
  const [major, minor, patch] = process.versions.node.split(".").map(Number);
  const supported = (major === 24 && (minor > 22 || (minor === 22 && patch >= 3)))
    || (major >= 26 && (major > 26 || minor > 13 || (minor === 13 && patch >= 1)));
  if (!supported) {
    throw new Error(`Node 24.22.3+ or 26.13.1+ is required, current is ${process.versions.node}`);
  }
}

function normalizeBaseUrl(value) {
  return String(value || "http://127.0.0.1:11434/v1").replace(/\/+$/, "");
}

function displayUrl(value) {
  const parsed = new URL(value);
  parsed.username = "";
  parsed.password = "";
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString().replace(/\/+$/, "");
}

function summarizeCounts(values) {
  const counts = {};
  for (const value of values) {
    counts[value] = (counts[value] || 0) + 1;
  }
  return Object.fromEntries(Object.entries(counts).sort(([left], [right]) => left.localeCompare(right)));
}

function notificationKey(notification) {
  const params = notification.params || {};
  const event = params.event && typeof params.event === "object" ? params.event : null;
  const type = typeof params.type === "string"
    ? params.type
    : event && typeof event.type === "string"
      ? event.type
      : "";
  return type ? `${notification.method}:${type}` : notification.method;
}

function summarizeRun(result) {
  return {
    sessionId: result.sessionId,
    finishReason: result.finishReason,
    finalResponse: result.finalResponse,
    eventCount: result.events.length,
    eventTypes: summarizeCounts(result.events.map((event) => String(event?.type || "unknown"))),
    notificationCount: result.notifications.length,
    notificationTypes: summarizeCounts(result.notifications.map(notificationKey)),
  };
}

function messageText(message) {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("");
}

function writeSseChunk(response, payload) {
  response.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function startFakeOpenAi(model, recorded) {
  const server = http.createServer(async (request, response) => {
    try {
      const requestUrl = new URL(request.url, "http://127.0.0.1");
      if (request.method === "GET" && requestUrl.pathname === "/v1/models") {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ object: "list", data: [{ id: model, object: "model" }] }));
        return;
      }
      if (request.method !== "POST" || requestUrl.pathname !== "/v1/chat/completions") {
        response.writeHead(404, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: { message: "not found" } }));
        return;
      }
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const previousAssistant = [...messages].reverse().find((message) => message.role === "assistant");
      const assistantText = previousAssistant ? messageText(previousAssistant) : "";
      const answer = previousAssistant
        ? (assistantText.includes(EXPECTED_TOKEN) ? EXPECTED_TOKEN : "MISSING_HISTORY")
        : EXPECTED_TOKEN;
      recorded.push({
        path: requestUrl.pathname,
        model: body.model,
        stream: Boolean(body.stream),
        reasoningEffort: body.reasoning_effort,
        reasoning: body.reasoning,
        maxTokens: body.max_tokens,
        maxCompletionTokens: body.max_completion_tokens,
        toolCount: Array.isArray(body.tools) ? body.tools.length : 0,
        hasToolChoice: Object.hasOwn(body, "tool_choice"),
        roles: messages.map((message) => message.role),
        hasSystem: messages.some((message) => message.role === "system" || message.role === "developer"),
        assistantHistory: assistantText,
        bodyKeys: Object.keys(body).sort(),
      });
      const now = Math.floor(Date.now() / 1000);
      if (!body.stream) {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({
          id: `chatcmpl-fake-${recorded.length}`,
          object: "chat.completion",
          created: now,
          model,
          choices: [{ index: 0, message: { role: "assistant", content: answer }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
        }));
        return;
      }
      response.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      const parts = answer.length > 4 ? [answer.slice(0, 4), answer.slice(4)] : [answer];
      writeSseChunk(response, {
        id: `chatcmpl-fake-${recorded.length}`,
        object: "chat.completion.chunk",
        created: now,
        model,
        choices: [{ index: 0, delta: { role: "assistant", content: parts[0] }, finish_reason: null }],
      });
      for (const part of parts.slice(1)) {
        writeSseChunk(response, {
          id: `chatcmpl-fake-${recorded.length}`,
          object: "chat.completion.chunk",
          created: now,
          model,
          choices: [{ index: 0, delta: { content: part }, finish_reason: null }],
        });
      }
      writeSseChunk(response, {
        id: `chatcmpl-fake-${recorded.length}`,
        object: "chat.completion.chunk",
        created: now,
        model,
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      });
      writeSseChunk(response, {
        id: `chatcmpl-fake-${recorded.length}`,
        object: "chat.completion.chunk",
        created: now,
        model,
        choices: [],
        usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
      });
      response.write("data: [DONE]\n\n");
      response.end();
    } catch (error) {
      if (!response.headersSent) response.writeHead(500, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { message: error.message } }));
    }
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({ server, baseURL: `http://127.0.0.1:${address.port}/v1` });
    });
  });
}

async function checkReachableModel(baseURL, model) {
  const modelsUrl = `${baseURL}/models`;
  const response = await fetch(modelsUrl, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) {
    throw new Error(`Ollama model discovery failed with HTTP ${response.status}`);
  }
  const payload = await response.json().catch(() => null);
  const ids = Array.isArray(payload?.data)
    ? payload.data.map((entry) => entry?.id).filter((id) => typeof id === "string")
    : [];
  if (!ids.includes(model) && !ids.includes(`${model}:latest`)) {
    throw new Error(`Ollama is reachable but model "${model}" is not listed. Available: ${ids.join(", ") || "(none)"}`);
  }
}

function assertFakeRequests(recorded, expectedMaxTokens) {
  if (recorded.length < 2) {
    throw new Error(`Expected at least 2 fake model requests, received ${recorded.length}`);
  }
  for (const [index, request] of recorded.entries()) {
    if (request.reasoningEffort !== "none") {
      throw new Error(`Request ${index + 1} did not disable Ollama thinking: reasoning_effort=${JSON.stringify(request.reasoningEffort)}`);
    }
    if (request.maxTokens !== expectedMaxTokens) {
      throw new Error(`Request ${index + 1} sent max_tokens=${JSON.stringify(request.maxTokens)} instead of ${expectedMaxTokens}`);
    }
    if (request.toolCount !== 0) {
      throw new Error(`Request ${index + 1} advertised ${request.toolCount} tools`);
    }
    if (!request.hasSystem) {
      throw new Error(`Request ${index + 1} carried no system message`);
    }
  }
  if (!recorded.some((request) => request.assistantHistory.includes(EXPECTED_TOKEN))) {
    throw new Error("Follow-up request did not include prior assistant history");
  }
}

async function main() {
  assertNodeVersion();
  let fake = null;
  const recorded = [];
  let baseURL = normalizeBaseUrl(process.env.OLLAMA_OPENAI_URL);
  if (useFake) {
    fake = await startFakeOpenAi(
      process.env.ASSISTANT_DSH_MODEL || process.env.DSH_MODEL || process.env.OLLAMA_MODEL || "qwen3:4b",
      recorded
    );
    baseURL = fake.baseURL;
  } else {
    await checkReachableModel(
      baseURL,
      process.env.ASSISTANT_DSH_MODEL || process.env.DSH_MODEL || process.env.OLLAMA_MODEL || "qwen3:4b"
    );
  }

  const root = await fs.mkdtemp(path.join(os.tmpdir(), "harness-dsh-spike-"));
  const dshHome = path.join(root, "dsh-home");
  const workspace = path.join(root, "workspace");
  await fs.mkdir(dshHome, { recursive: true });
  await fs.mkdir(workspace, { recursive: true });
  const spikeEnv = {
    ...process.env,
    DSH_ENABLED: "true",
    DSH_HOME_ROOT: root,
    OLLAMA_OPENAI_URL: baseURL,
    ASSISTANT_DSH_CONTEXT_WINDOW: String(
      process.env.ASSISTANT_DSH_CONTEXT_WINDOW || process.env.OLLAMA_NUM_CTX || 8192
    ),
    ASSISTANT_DSH_MODEL:
      process.env.ASSISTANT_DSH_MODEL ||
      process.env.DSH_MODEL ||
      process.env.OLLAMA_MODEL ||
      "qwen3:4b",
  };
  if (process.env.ASSISTANT_DSH_MAX_TOKENS || process.env.DSH_SPIKE_MAX_TOKENS) {
    spikeEnv.ASSISTANT_DSH_MAX_TOKENS = String(
      process.env.ASSISTANT_DSH_MAX_TOKENS || process.env.DSH_SPIKE_MAX_TOKENS
    );
  }
  if (process.env.DSH_SPIKE_SYSTEM_PROMPT) {
    spikeEnv.DSH_SYSTEM_PROMPT = process.env.DSH_SPIKE_SYSTEM_PROMPT;
  }
  const spikeEngine = createDshEngine({ env: spikeEnv });
  if (!spikeEngine.config.valid) {
    if (fake) await new Promise((resolve) => fake.server.close(resolve));
    await fs.rm(root, { recursive: true, force: true }).catch(() => {});
    throw new Error(spikeEngine.config.errorMessage);
  }
  const config = spikeEngine.config;
  const model = config.model;
  const contextWindow = config.contextWindow;
  const maxTokens = config.maxTokens;

  let harness = null;
  try {
    const { DeepSeekHarness } = await import("@deepseek-ai/dsh-sdk-client");
    const patchPath = path.join(dshHome, "assistant.patch.yml");
    await fs.writeFile(
      patchPath,
      `${JSON.stringify(
        buildRuntimePatch(config, { dshHome, workspace, bridgePluginPath: null }),
        null,
        2
      )}\n`,
      { mode: 0o600 }
    );
    harness = new DeepSeekHarness({
      profile: "sdk-minimal",
      patches: [patchPath],
      dshHome,
      cwd: workspace,
      processCwd: workspace,
      env: buildChildEnv(config, null, false),
      provider: "ollama",
      model,
      maxTokens,
      initializeTimeoutMs: 60000,
    });
    const session = harness.session();
    const first = await session.run(FIRST_PROMPT);
    const firstSummary = summarizeRun(first);
    if (!first.finalResponse.includes(EXPECTED_TOKEN)) {
      throw new Error(`First response did not contain ${EXPECTED_TOKEN}: ${JSON.stringify(first.finalResponse)}`);
    }
    let followUpSummary = null;
    if (runFollowUp) {
      const followUp = await session.run(FOLLOW_UP_PROMPT);
      followUpSummary = summarizeRun(followUp);
      if (!followUp.finalResponse.includes(EXPECTED_TOKEN)) {
        throw new Error(`Follow-up response did not contain ${EXPECTED_TOKEN}: ${JSON.stringify(followUp.finalResponse)}`);
      }
      if (followUp.sessionId !== first.sessionId) {
        throw new Error(`Session id changed between runs: ${first.sessionId} -> ${followUp.sessionId}`);
      }
    }
    if (useFake) assertFakeRequests(recorded, maxTokens);
    console.log(JSON.stringify({
      mode: useFake ? "fake" : "ollama",
      node: process.versions.node,
      endpoint: displayUrl(baseURL),
      model,
      contextWindow,
      maxTokens,
      sessionId: session.id,
      first: firstSummary,
      followUp: followUpSummary,
      fakeRequests: useFake ? recorded : undefined,
    }, null, 2));
  } finally {
    if (harness) await harness.close().catch(() => {});
    await spikeEngine.shutdown().catch(() => {});
    if (fake) await new Promise((resolve) => fake.server.close(resolve));
    if (process.env.DSH_SPIKE_KEEP === "1") {
      console.error(`Kept spike files at ${root}`);
    } else {
      await fs.rm(root, { recursive: true, force: true }).catch(() => {});
    }
  }
}

main().catch((error) => {
  console.error("DSH SPIKE FAILED");
  console.error(error?.stack || String(error));
  process.exitCode = 1;
});
