const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const dshEngine = require("../services/dshEngine");

const {
  DshError,
  isDshError,
  isSupportedNodeVersion,
  createDshEngine,
  contextBudgetChars,
  buildPrompt,
  buildChildEnv,
  buildRuntimePatch,
  extractAssistantResult,
} = dshEngine;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeout = 2000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(10);
  }
  throw new Error("waitFor timed out");
}

async function makeEnv(t, overrides = {}) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "harness-dsh-test-"));
  t.after(async () => {
    await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
  });
  return {
    root,
    env: {
      DSH_ENABLED: "true",
      ASSISTANT_DSH_CONTEXT_WINDOW: "8192",
      OLLAMA_OPENAI_URL: "http://127.0.0.1:11434/v1",
      ASSISTANT_DSH_MODEL: "test-model",
      ASSISTANT_DSH_MAX_TOKENS: "512",
      DSH_IDLE_MS: "600000",
      DSH_MAX_PROCESSES: "2",
      DSH_TURN_TIMEOUT_MS: "5000",
      DSH_MAX_QUEUE: "8",
      DSH_INITIALIZE_TIMEOUT_MS: "5000",
      DSH_HOME_ROOT: path.join(root, "home"),
      DSH_SYSTEM_PROMPT: "Test system prompt",
      ...overrides,
    },
  };
}

function runResult({ text = "", reasoning = "", finishReason = "stop" } = {}) {
  const content = [];
  if (reasoning) content.push({ type: "reasoning", text: reasoning });
  if (text) content.push({ type: "text", text });
  return {
    finishReason,
    finalResponse: text,
    events: [
      {
        type: "assistant/message",
        data: { message: { role: "assistant", content } },
      },
    ],
  };
}

function createHarnessFactory(onRun, calls = []) {
  return async (options) => {
    const record = { options, harness: null, runs: 0, startCount: 0, prompts: [] };
    const harness = {
      options,
      closed: false,
      session() {
        return {
          run: async (prompt) => {
            record.runs += 1;
            record.prompts.push(prompt);
            return onRun({ prompt, options, record, harness });
          },
        };
      },
      start: async () => {
        record.startCount += 1;
      },
      close: async () => {
        harness.closed = true;
      },
    };
    record.harness = harness;
    calls.push(record);
    return harness;
  };
}

async function collect(iterator) {
  const parts = [];
  for await (const part of iterator) parts.push(part);
  return parts;
}

test("DSH configuration and status reflect disabled, invalid, node, and fake-runtime states", async (t) => {
  assert.equal(isSupportedNodeVersion("22.14.0"), false);
  assert.equal(isSupportedNodeVersion("24.22.2"), false);
  assert.equal(isSupportedNodeVersion("24.22.3"), true);
  assert.equal(isSupportedNodeVersion("25.0.0"), false);
  assert.equal(isSupportedNodeVersion("26.13.0"), false);
  assert.equal(isSupportedNodeVersion("26.13.1"), true);

  const { env } = await makeEnv(t, { DSH_ENABLED: "false" });
  const disabled = createDshEngine({ env, harnessFactory: createHarnessFactory(() => runResult()) });
  assert.equal(disabled.getStatus("t1").status, "disabled");
  assert.equal(disabled.getStatus("t1").configured, false);
  await assert.rejects(
    collect(disabled.streamChatParts({ tenantId: "t1", userId: "u1", message: "hi" })),
    (error) => isDshError(error) && error.code === "dsh_invalid_config"
  );

  const invalidEnv = { ...env, DSH_ENABLED: "true", ASSISTANT_DSH_CONTEXT_WINDOW: "4096" };
  const invalid = createDshEngine({
    env: invalidEnv,
    harnessFactory: createHarnessFactory(() => runResult()),
  });
  const invalidStatus = invalid.getStatus("t1");
  assert.equal(invalidStatus.status, "invalid_config");
  assert.equal(invalidStatus.configured, false);
  assert.equal(invalidStatus.lastError.code, "dsh_invalid_config");
  await assert.rejects(
    collect(invalid.streamChatParts({ tenantId: "t1", userId: "u1", message: "hi" })),
    (error) => isDshError(error) && error.code === "dsh_invalid_config"
  );

  if (!isSupportedNodeVersion()) {
    const noFactoryEnv = { ...env, DSH_ENABLED: "true" };
    const unsupported = createDshEngine({ env: noFactoryEnv });
    const status = unsupported.getStatus("t1");
    assert.equal(status.status, "node_unsupported");
    assert.equal(status.configured, false);
    await assert.rejects(
      collect(unsupported.streamChatParts({ tenantId: "t1", userId: "u1", message: "hi" })),
      (error) => isDshError(error) && error.code === "dsh_node_unsupported"
    );
  }

  const validEnv = { ...env, DSH_ENABLED: "true" };
  const valid = createDshEngine({
    env: validEnv,
    harnessFactory: createHarnessFactory(() => runResult({ text: "ok" })),
  });
  const status = valid.getStatus("t1");
  assert.equal(status.status, "ready");
  assert.equal(status.configured, true);
  assert.equal(status.enabled, true);
  assert.equal(status.model, "test-model");
  assert.equal(status.contextWindow, 8192);
  assert.equal(status.maxTokens, 512);
  assert.equal(status.maxProcesses, 2);
  assert.equal(status.maxQueue, 8);
  assert.equal(status.processCount, 0);
  assert.equal(status.queued, 0);
  assert.equal(typeof status.dsh, "string");
  assert.ok(status.dsh.length > 0);
  assert.equal(valid.isEnabled(), true);
  await valid.shutdown();
});

test("ASSISTANT_DSH configuration defaults, legacy fallbacks, and guarded child env", async (t) => {
  const { root } = await makeEnv(t);
  const homeRoot = path.join(root, "home");
  const noOpFactory = createHarnessFactory(() => runResult());

  const defaults = createDshEngine({
    env: {
      DSH_ENABLED: "true",
      DSH_HOME_ROOT: homeRoot,
      DSH_SYSTEM_PROMPT: "Test system prompt",
    },
    harnessFactory: noOpFactory,
  });
  assert.equal(defaults.config.model, "qwen3:4b");
  assert.equal(defaults.config.contextWindow, 8192);
  assert.equal(defaults.config.maxTokens, 512);
  assert.equal(defaults.config.headroomTokens, 1024);
  assert.equal(defaults.config.spillMaxInlineTokens, 4096);
  assert.equal(defaults.getStatus("t").headroomTokens, 1024);
  assert.equal(defaults.getStatus("t").spillMaxInlineTokens, 4096);
  assert.equal(defaults.getStatus("t").model, "qwen3:4b");

  const configuredEnv = {
    DSH_ENABLED: "true",
    DSH_HOME_ROOT: homeRoot,
    ASSISTANT_DSH_CONTEXT_WINDOW: "8192",
    ASSISTANT_DSH_MODEL: "qwen3:8b",
    ASSISTANT_DSH_MAX_TOKENS: "1024",
    ASSISTANT_DSH_HEADROOM_TOKENS: "7000",
    OLLAMA_NUM_CTX: "16384",
    DSH_MODEL: "legacy-model",
    DSH_MAX_TOKENS: "256",
  };
  const configured = createDshEngine({ env: configuredEnv, harnessFactory: noOpFactory });
  assert.equal(configured.config.model, "qwen3:8b");
  assert.equal(configured.config.contextWindow, 8192);
  assert.equal(configured.config.maxTokens, 1024);
  assert.equal(configured.config.headroomTokens, 7000);
  assert.equal(configured.config.spillMaxInlineTokens, 936);

  const legacyEnv = {
    DSH_ENABLED: "true",
    DSH_HOME_ROOT: homeRoot,
    OLLAMA_NUM_CTX: "8192",
    DSH_MODEL: "legacy-model",
    DSH_MAX_TOKENS: "256",
  };
  const legacy = createDshEngine({ env: legacyEnv, harnessFactory: noOpFactory });
  assert.equal(legacy.config.model, "legacy-model");
  assert.equal(legacy.config.contextWindow, 8192);
  assert.equal(legacy.config.maxTokens, 256);
  assert.equal(legacy.config.headroomTokens, 1024);

  const invalidHeadroom = createDshEngine({
    env: { ...legacyEnv, ASSISTANT_DSH_HEADROOM_TOKENS: "-1" },
    harnessFactory: noOpFactory,
  });
  assert.equal(invalidHeadroom.getStatus("t").status, "invalid_config");
  assert.ok(invalidHeadroom.getStatus("t").lastError.message.includes("ASSISTANT_DSH_HEADROOM_TOKENS"));

  const childEnv = buildChildEnv(
    defaults.config,
    { url: "http://127.0.0.1:4321", token: "bridge-token" },
    true
  );
  assert.equal(childEnv.OLLAMA_API_KEY, "ollama-local");
  assert.equal(childEnv.DSH_TELEMETRY_OTLP_URL, "http://127.0.0.1:1/v1/logs");
  assert.equal(childEnv.DSH_PERMISSION_MODE, "read-only");
  assert.equal(childEnv.DSH_SYSTEM_PROMPT, "Test system prompt");
  assert.equal(childEnv.DSH_BRIDGE_PLUGIN, path.join(__dirname, "..", "scripts", "dsh-bridge-plugin.mjs"));
  assert.equal(childEnv.DSH_BRIDGE_TOOLS, "true");
  assert.equal(childEnv.DSH_BRIDGE_URL, "http://127.0.0.1:4321");
  assert.equal(childEnv.DSH_BRIDGE_TOKEN, "bridge-token");
  assert.equal(Object.hasOwn(childEnv, "DSH_OLLAMA_API_KEY"), false);
  assert.equal(Object.hasOwn(childEnv, "OLLAMA_OPENAI_URL"), false);
  assert.equal(Object.hasOwn(childEnv, "DSH_MODEL"), false);
  assert.equal(Object.hasOwn(childEnv, "OLLAMA_NUM_CTX"), false);
  const preflightEnv = buildChildEnv(defaults.config, null, false);
  assert.equal(preflightEnv.DSH_BRIDGE_TOOLS, "false");
  assert.equal(Object.hasOwn(preflightEnv, "DSH_BRIDGE_PLUGIN"), false);

  const preflightPatch = buildRuntimePatch(defaults.config, {
    dshHome: path.join(homeRoot, "dsh-home"),
    workspace: path.join(homeRoot, "workspace"),
    bridgePluginPath: null,
  });
  const inserted = preflightPatch.find((entry) => Array.isArray(entry.insert)).insert;
  assert.equal(inserted.some((entry) => entry.id === "dsh-bridge"), false);

  await Promise.all([
    defaults.shutdown(),
    configured.shutdown(),
    legacy.shutdown(),
    invalidHeadroom.shutdown(),
  ]);
});

test("generated runtime patch configs satisfy installed plugin schemas", async (t) => {
  const { env, root } = await makeEnv(t);
  const engine = createDshEngine({
    env,
    harnessFactory: createHarnessFactory(() => runResult()),
  });
  t.after(() => engine.shutdown());
  const patch = buildRuntimePatch(engine.config, {
    dshHome: path.join(root, "dsh-home"),
    workspace: path.join(root, "workspace"),
  });
  const inserted = patch.find((entry) => Array.isArray(entry.insert)).insert;
  const byId = new Map(inserted.map((entry) => [entry.id, entry]));
  const checks = [
    { id: "compaction-basic", pkg: "@deepseek-ai/dsh-compaction-basic", config: patch.find((e) => e.id === "compaction-basic").config },
    { id: "sandbox-policy", pkg: "@deepseek-ai/dsh-sandbox-policy", config: patch.find((e) => e.id === "sandbox-policy").config },
    { id: "spill-local", pkg: "@deepseek-ai/dsh-spill-local", config: byId.get("spill-local").config },
    { id: "spill-policy", pkg: "@deepseek-ai/dsh-spill-policy", config: byId.get("spill-policy").config },
    { id: "llm-pi-ai", pkg: "@deepseek-ai/dsh-llm-pi-ai", config: byId.get("llm-pi-ai").config },
    { id: "agent-default-model", pkg: "@deepseek-ai/dsh-agent-default-model", config: byId.get("agent-default-model").config },
  ];
  for (const check of checks) {
    const mod = await import(check.pkg);
    const schema = mod.Config || mod.default?.Config;
    assert.equal(typeof schema, "function", `${check.pkg} Config schema`);
    assert.doesNotThrow(() => schema(check.config), `${check.id} config schema`);
  }
});

test("prompt budgeting truncates history and attachments and emits required notices", () => {
  const config = { contextWindow: 8192, maxTokens: 512 };
  assert.equal(contextBudgetChars(config), 19200);

  const history = Array.from({ length: 400 }, (_, index) => ({
    role: index % 2 === 0 ? "user" : "assistant",
    text: `history-${index} ${"h".repeat(90)}`,
  }));
  const attachmentContext = {
    promptSection: `Attached files (extracted text):\n${"a".repeat(12000)}`,
    noticePrefix: 'Note: "notes.txt" was truncated.\n\n',
  };
  const built = buildPrompt({
    message: "current question",
    system: "mode instructions",
    history,
    attachmentContext,
    config,
  });
  assert.ok(built.promptText.length <= 19200);
  assert.equal(built.historyOmitted, true);
  assert.equal(built.attachmentTruncated, true);
  assert.ok(built.promptText.includes("Current user message:\ncurrent question"));
  assert.ok(built.promptText.includes("Instructions for this reply:\nmode instructions"));
  assert.ok(built.promptText.includes("Conversation history (oldest first):"));
  assert.ok(built.noticeText.includes("Note: Earlier conversation history was omitted to fit the model context window."));
  assert.ok(built.noticeText.includes("Note: Attachment text was truncated to fit the model context window."));
  assert.ok(built.noticeText.includes('Note: "notes.txt" was truncated.'));

  const small = buildPrompt({
    message: "hello",
    system: "sys",
    history: [
      { role: "user", text: "first" },
      { role: "assistant", text: "second" },
      { role: "tool", text: "ignored" },
      { role: "assistant", text: "   " },
    ],
    attachmentContext: null,
    config,
  });
  assert.equal(small.historyOmitted, false);
  assert.equal(small.attachmentTruncated, false);
  assert.equal(small.noticeText, "");
  assert.ok(small.promptText.includes("User: first\nAssistant: second\n"));
  assert.ok(!small.promptText.includes("ignored"));

  const truncated = buildPrompt({
    message: "m".repeat(25000),
    system: "s".repeat(25000),
    history: [],
    attachmentContext: null,
    config,
  });
  assert.ok(truncated.promptText.length <= 19200);
  assert.ok(truncated.noticeText.includes("The current user message was truncated"));
  assert.ok(truncated.noticeText.includes("Mode instructions were truncated"));
});

test("assistant result extraction uses final assistant text and reasoning blocks", () => {
  const result = runResult({ text: "visible answer", reasoning: "hidden reasoning" });
  assert.deepEqual(extractAssistantResult(result), {
    text: "visible answer",
    reasoning: "hidden reasoning",
  });
  assert.deepEqual(
    extractAssistantResult({
      finalResponse: "fallback",
      events: [
        { type: "assistant/message", data: { message: { content: [{ type: "text", text: "old" }] } } },
        { type: "turn/end", data: {} },
      ],
    }),
    { text: "old", reasoning: "" }
  );
  assert.deepEqual(extractAssistantResult({ finalResponse: "fallback", events: [] }), {
    text: "fallback",
    reasoning: "",
  });
});

test("streaming uses fake harness options, child env, notices, thinking, content, and runtime reuse", async (t) => {
  const originalNodeOptions = process.env.NODE_OPTIONS;
  const originalOllamaKey = process.env.OLLAMA_API_KEY;
  process.env.NODE_OPTIONS = "-r should-not-leak";
  process.env.OLLAMA_API_KEY = "parent-secret";
  t.after(() => {
    if (originalNodeOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = originalNodeOptions;
    if (originalOllamaKey === undefined) delete process.env.OLLAMA_API_KEY;
    else process.env.OLLAMA_API_KEY = originalOllamaKey;
  });

  const { env, root } = await makeEnv(t);
  const calls = [];
  const factory = createHarnessFactory(
    ({ prompt }) => runResult({ text: `answer:${prompt.includes("hello") ? "hello" : "other"}`, reasoning: "reasoning" }),
    calls
  );
  const engine = createDshEngine({ env, harnessFactory: factory });
  t.after(() => engine.shutdown());

  const first = await collect(
    engine.streamChatParts({
      tenantId: "tenant-a",
      userId: "user-a",
      message: "hello",
      system: "follow the mode",
      history: Array.from({ length: 200 }, (_, index) => ({
        role: index % 2 === 0 ? "user" : "assistant",
        text: `previous-${index} ${"h".repeat(80)}`,
      })),
      attachmentContext: {
        promptSection: `Attached files (extracted text):\n${"z".repeat(12000)}`,
        noticePrefix: 'Note: "file.txt" was truncated.\n\n',
      },
      think: true,
    })
  );
  assert.deepEqual(first.map((part) => part.type), ["notice", "thinking", "content"]);
  assert.ok(first[0].text.includes("Note: Earlier conversation history was omitted to fit the model context window."));
  assert.ok(first[0].text.includes("Note: Attachment text was truncated to fit the model context window."));
  assert.ok(first[0].text.includes('Note: "file.txt" was truncated.'));
  assert.equal(first[1].text, "reasoning");
  assert.equal(first[2].text, "answer:hello");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].runs, 1);
  assert.equal(calls[0].startCount, 1);
  assert.equal(calls[0].options.provider, "ollama");
  assert.equal(calls[0].options.profile, "sdk-minimal");
  assert.equal(calls[0].options.model, "test-model");
  assert.equal(calls[0].options.reasoningEffort, "medium");
  assert.equal(calls[0].options.maxTokens, 512);
  assert.equal(calls[0].options.dshHome, path.join(calls[0].options.cwd, "..", "dsh-home"));
  assert.ok(calls[0].options.cwd.startsWith(path.join(root, "home")));
  assert.deepEqual(calls[0].options.patches, [
    path.join(calls[0].options.dshHome, "assistant.patch.yml"),
  ]);
  assert.equal(calls[0].options.env.OLLAMA_API_KEY, "ollama-local");
  assert.equal(calls[0].options.env.DSH_TELEMETRY_OTLP_URL, "http://127.0.0.1:1/v1/logs");
  assert.equal(calls[0].options.env.DSH_PERMISSION_MODE, "read-only");
  assert.equal(calls[0].options.env.DSH_SYSTEM_PROMPT, "Test system prompt");
  assert.equal(Object.hasOwn(calls[0].options.env, "NODE_OPTIONS"), false);
  assert.equal(Object.hasOwn(calls[0].options.env, "DSH_OLLAMA_API_KEY"), false);
  assert.equal(Object.hasOwn(calls[0].options.env, "OLLAMA_OPENAI_URL"), false);
  assert.equal(Object.hasOwn(calls[0].options.env, "DSH_MODEL"), false);
  assert.equal(Object.hasOwn(calls[0].options.env, "OLLAMA_NUM_CTX"), false);
  assert.ok(!JSON.stringify(calls[0].options.env).includes("parent-secret"));
  assert.ok(calls[0].prompts[0].includes("Current user message:\nhello"));
  assert.ok(calls[0].prompts[0].includes("Conversation history (oldest first):"));

  const patchPath = calls[0].options.patches[0];
  assert.ok(fs.existsSync(patchPath));
  const patchText = fs.readFileSync(patchPath, "utf8");
  assert.ok(!patchText.includes("parent-secret"));
  const patch = JSON.parse(patchText);
  const disabledProfileIds = patch.filter((entry) => entry.disabled).map((entry) => entry.id);
  for (const id of ["deepseek-auth", "llm-deepseek", "tool-fs", "subprocess", "pty", "image-offload"]) {
    assert.ok(disabledProfileIds.includes(id));
  }
  assert.deepEqual(
    patch.find((entry) => entry.id === "compaction-basic"),
    { id: "compaction-basic", config: { headroomTokens: 1024 } }
  );
  assert.deepEqual(
    patch.find((entry) => entry.id === "sandbox-policy"),
    { id: "sandbox-policy", config: { mode: "read-only", workspaceRoot: calls[0].options.cwd } }
  );
  const inserted = patch.find((entry) => Array.isArray(entry.insert)).insert;
  const insertedById = Object.fromEntries(inserted.map((entry) => [entry.id, entry]));
  assert.equal(insertedById["llm-pi-ai"].config.providers.ollama.apiKeyEnv, "OLLAMA_API_KEY");
  assert.equal(insertedById["llm-pi-ai"].config.providers.ollama.baseURL, "http://127.0.0.1:11434/v1");
  assert.equal(insertedById["llm-pi-ai"].config.providers.ollama.models[0].id, "test-model");
  assert.equal(insertedById["llm-pi-ai"].config.providers.ollama.models[0].contextWindow, 8192);
  assert.equal(insertedById["llm-pi-ai"].config.providers.ollama.models[0].maxTokens, 512);
  assert.equal(insertedById["llm-pi-ai"].config.providers.ollama.retryPolicy.maxRetries, 0);
  assert.deepEqual(insertedById["agent-default-model"].config, {
    provider: "ollama",
    model: "test-model",
  });
  assert.deepEqual(insertedById["spill-local"].config, {
    root: path.join(calls[0].options.dshHome, "spill"),
    cleanupPeriodDays: 0,
  });
  assert.deepEqual(insertedById["spill-policy"].config, { maxInlineTokens: 4096 });
  for (const id of [
    "session-title-llm",
    "session-telemetry-otel",
    "tool-web",
    "tool-pwsh",
    "tool-subagent",
    "tool-subagent-control",
    "tool-subagent-fork",
    "tool-agent-team",
    "tool-workflow",
    "deepseek-account",
  ]) {
    assert.equal(insertedById[id].disabled, true);
  }
  assert.equal(
    insertedById["dsh-bridge"].name,
    path.join(__dirname, "..", "scripts", "dsh-bridge-plugin.mjs")
  );

  const second = await collect(
    engine.streamChatParts({
      tenantId: "tenant-a",
      userId: "user-a",
      message: "again",
      system: "follow the mode",
      think: true,
    })
  );
  assert.deepEqual(second.map((part) => part.type), ["thinking", "content"]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].runs, 2);

  const third = await collect(
    engine.streamChatParts({
      tenantId: "tenant-a",
      userId: "user-a",
      message: "plain",
      think: false,
    })
  );
  assert.equal(third.some((part) => part.type === "thinking"), false);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].options.reasoningEffort, "off");

  const runtimeDirs = fs.readdirSync(path.join(root, "home")).filter((name) => name.startsWith("rt-"));
  assert.ok(runtimeDirs.length >= 1);
  await engine.shutdown();
  assert.equal(calls.every((call) => call.harness.closed), true);
  const remaining = fs.readdirSync(path.join(root, "home")).filter((name) => name.startsWith("rt-"));
  assert.equal(remaining.length, 0);
});

test("runtime cap queues one request and rejects overflow with dsh_busy", async (t) => {
  const { env } = await makeEnv(t, { DSH_MAX_PROCESSES: "1", DSH_MAX_QUEUE: "1" });
  let releaseFirst;
  let markStarted;
  const startedPromise = new Promise((resolve) => {
    markStarted = resolve;
  });
  let runs = 0;
  const factory = async (options) => {
    runs += 1;
    const harness = {
      closed: false,
      session() {
        return {
          run: async (prompt) => {
            if (runs === 1) {
              markStarted();
              await new Promise((resolve) => {
                releaseFirst = resolve;
              });
              return runResult({ text: "first finished" });
            }
            return runResult({ text: `queued finished:${prompt.includes("second")}` });
          },
        };
      },
      close: async () => {
        harness.closed = true;
      },
    };
    return harness;
  };
  const engine = createDshEngine({ env, harnessFactory: factory });
  t.after(() => engine.shutdown());

  const firstPromise = collect(
    engine.streamChatParts({ tenantId: "tenant", userId: "user-1", message: "first", think: false })
  );
  await startedPromise;
  const secondPromise = collect(
    engine.streamChatParts({ tenantId: "tenant", userId: "user-2", message: "second", think: false })
  );
  await delay(10);
  await assert.rejects(
    collect(engine.streamChatParts({ tenantId: "tenant", userId: "user-3", message: "third", think: false })),
    (error) => isDshError(error) && error.code === "dsh_busy"
  );
  assert.equal(engine.getStatus("tenant").queued, 1);
  releaseFirst();
  const first = await firstPromise;
  const second = await secondPromise;
  assert.equal(first[0].text, "first finished");
  assert.equal(second[0].text, "queued finished:true");
  assert.equal(engine.getStatus("tenant").queued, 0);
});

test("queued requests can abort without consuming a runtime slot", async (t) => {
  const { env } = await makeEnv(t, { DSH_MAX_PROCESSES: "1", DSH_MAX_QUEUE: "1" });
  let releaseFirst;
  let markStarted;
  const startedPromise = new Promise((resolve) => {
    markStarted = resolve;
  });
  let runs = 0;
  const factory = async () => {
    runs += 1;
    const harness = {
      closed: false,
      session() {
        return {
          run: async () => {
            if (runs === 1) {
              markStarted();
              await new Promise((resolve) => {
                releaseFirst = resolve;
              });
            }
            return runResult({ text: "done" });
          },
        };
      },
      close: async () => {
        harness.closed = true;
      },
    };
    return harness;
  };
  const engine = createDshEngine({ env, harnessFactory: factory });
  t.after(() => engine.shutdown());

  const firstPromise = collect(
    engine.streamChatParts({ tenantId: "tenant", userId: "user-1", message: "first", think: false })
  );
  await startedPromise;
  const controller = new AbortController();
  const queuedPromise = collect(
    engine.streamChatParts({
      tenantId: "tenant",
      userId: "user-2",
      message: "queued",
      think: false,
      signal: controller.signal,
    })
  );
  await delay(10);
  assert.equal(engine.getStatus("tenant").queued, 1);
  controller.abort();
  await assert.rejects(queuedPromise, (error) => error.name === "AbortError");
  await waitFor(() => engine.getStatus("tenant").queued === 0);
  releaseFirst();
  const first = await firstPromise;
  assert.equal(first[0].text, "done");
});

test("timeout, abort, and idle cleanup close runtimes and sanitize last errors", async (t) => {
  const keepAlive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keepAlive));
  const timeoutEnv = await makeEnv(t, { DSH_TURN_TIMEOUT_MS: "25" });
  const timeoutCalls = [];
  const timeoutEngine = createDshEngine({
    env: timeoutEnv.env,
    harnessFactory: createHarnessFactory(() => new Promise(() => {}), timeoutCalls),
  });
  t.after(() => timeoutEngine.shutdown());
  await assert.rejects(
    collect(timeoutEngine.streamChatParts({ tenantId: "t", userId: "u", message: "hang", think: false })),
    (error) => isDshError(error) && error.code === "dsh_timeout" && error.retryable === true
  );
  await waitFor(() => timeoutEngine.getStatus("t").processCount === 0);
  assert.equal(timeoutCalls[0].harness.closed, true);
  assert.equal(timeoutEngine.getStatus("t").status, "error");
  assert.equal(timeoutEngine.getStatus("t").lastError.code, "dsh_timeout");
  assert.equal(timeoutCalls.length, 1);

  const abortEnv = await makeEnv(t);
  let markAbortStarted;
  const abortStarted = new Promise((resolve) => {
    markAbortStarted = resolve;
  });
  const abortCalls = [];
  const abortFactory = createHarnessFactory(({ prompt }) => {
    if (prompt.includes("abort")) {
      markAbortStarted();
      return new Promise(() => {});
    }
    return runResult({ text: "ok" });
  }, abortCalls);
  const abortEngine = createDshEngine({ env: abortEnv.env, harnessFactory: abortFactory });
  t.after(() => abortEngine.shutdown());
  const controller = new AbortController();
  const abortPromise = collect(
    abortEngine.streamChatParts({
      tenantId: "t",
      userId: "u",
      message: "abort me",
      think: false,
      signal: controller.signal,
    })
  );
  await abortStarted;
  controller.abort();
  await assert.rejects(abortPromise, (error) => error.name === "AbortError");
  await waitFor(() => abortEngine.getStatus("t").processCount === 0);
  assert.equal(abortCalls[0].harness.closed, true);
  assert.equal(abortEngine.getStatus("t").lastError, null);

  const idleEnv = await makeEnv(t, { DSH_IDLE_MS: "25" });
  const idleCalls = [];
  const idleEngine = createDshEngine({
    env: idleEnv.env,
    harnessFactory: createHarnessFactory(() => runResult({ text: "idle" }), idleCalls),
  });
  t.after(() => idleEngine.shutdown());
  const idleParts = await collect(
    idleEngine.streamChatParts({ tenantId: "t", userId: "u", message: "hello", think: false })
  );
  assert.equal(idleParts[0].text, "idle");
  assert.equal(idleEngine.getStatus("t").processCount, 1);
  await waitFor(() => idleEngine.getStatus("t").processCount === 0);
  assert.equal(idleCalls[0].harness.closed, true);
});

test("runtime transport failure discards once and eagerly starts one replacement without replay", async (t) => {
  const { env } = await makeEnv(t);
  const calls = [];
  let firstRun = true;
  const factory = createHarnessFactory(({ prompt, record }) => {
    if (firstRun) {
      firstRun = false;
      const error = new Error("transport closed secret-token");
      error.name = "TransportClosedError";
      throw error;
    }
    return runResult({ text: `unexpected replay:${prompt}:${record.runs}` });
  }, calls);
  const engine = createDshEngine({ env, harnessFactory: factory });
  t.after(() => engine.shutdown());

  await assert.rejects(
    collect(engine.streamChatParts({ tenantId: "t", userId: "u", message: "fail once", think: false })),
    (error) =>
      isDshError(error) &&
      error.code === "dsh_runtime_failed" &&
      error.runtimeLost === true &&
      error.message === "DeepSeek Harness runtime failed"
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].harness.closed, true);
  await waitFor(() => calls.length === 2 && engine.getStatus("t").processCount === 1);
  await delay(30);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].runs, 0);
  assert.equal(calls[1].startCount, 1);
  assert.equal(calls[1].harness.closed, false);
  assert.equal(engine.getStatus("t").lastError.code, "dsh_runtime_failed");
  assert.ok(!engine.getStatus("t").lastError.message.includes("secret-token"));

  const recovered = await collect(
    engine.streamChatParts({ tenantId: "t", userId: "u", message: "next", think: false })
  );
  assert.equal(recovered[0].text, "unexpected replay:Current user message:\nnext:1");
  assert.equal(calls.length, 2);
  assert.equal(engine.getStatus("t").lastError, null);
});

test("shutdown rejects queued and active work and closes every harness", async (t) => {
  const { env } = await makeEnv(t, { DSH_MAX_PROCESSES: "1", DSH_MAX_QUEUE: "1" });
  let rejectRun;
  let markStarted;
  const started = new Promise((resolve) => {
    markStarted = resolve;
  });
  const calls = [];
  const factory = createHarnessFactory(
    () =>
      new Promise((resolve, reject) => {
        rejectRun = reject;
        markStarted();
      }),
    calls
  );
  const engine = createDshEngine({ env, harnessFactory: factory });

  const activePromise = collect(
    engine.streamChatParts({ tenantId: "t", userId: "u1", message: "active", think: false })
  );
  await started;
  const queuedPromise = collect(
    engine.streamChatParts({ tenantId: "t", userId: "u2", message: "queued", think: false })
  );
  await delay(10);
  const queuedRejection = assert.rejects(
    queuedPromise,
    (error) => isDshError(error) && error.code === "dsh_runtime_failed"
  );
  const activeRejection = assert.rejects(
    activePromise,
    (error) => isDshError(error) && error.code === "dsh_runtime_failed"
  );
  const shutdownPromise = engine.shutdown();
  rejectRun(new Error("closed"));
  await Promise.all([shutdownPromise, queuedRejection, activeRejection]);
  assert.equal(calls[0].harness.closed, true);
  assert.equal(engine.getStatus("t").processCount, 0);
  assert.equal(engine.getStatus("t").queued, 0);
  await assert.rejects(
    collect(engine.streamChatParts({ tenantId: "t", userId: "u1", message: "after", think: false })),
    (error) => isDshError(error) && error.code === "dsh_runtime_failed"
  );
});

test("preflight runs a guarded one-token local check and cleans up its runtime", async (t) => {
  const { env, root } = await makeEnv(t);
  const calls = [];
  const factory = createHarnessFactory(({ prompt, options }) => {
    assert.equal(prompt, "Reply with OK.");
    assert.equal(options.maxTokens, 1);
    assert.equal(options.profile, "sdk-minimal");
    assert.equal(options.provider, "ollama");
    assert.equal(options.reasoningEffort, "off");
    assert.equal(options.patches.length, 1);
    assert.ok(fs.existsSync(options.patches[0]));
    const patchText = fs.readFileSync(options.patches[0], "utf8");
    const patch = JSON.parse(patchText);
    const inserted = patch.find((entry) => Array.isArray(entry.insert)).insert;
    assert.equal(inserted.some((entry) => entry.id === "dsh-bridge"), false);
    assert.ok(!patchText.includes("DSH_BRIDGE_TOKEN"));
    return runResult({ text: "OK" });
  }, calls);
  const engine = createDshEngine({ env, harnessFactory: factory });
  t.after(() => engine.shutdown());

  assert.deepEqual(await engine.preflight(), { skipped: true, reason: "test_factory" });
  assert.equal(calls.length, 0);

  const result = await engine.preflight({ force: true });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  const record = calls[0];
  assert.equal(record.startCount, 1);
  assert.equal(record.runs, 1);
  assert.equal(record.harness.closed, true);
  assert.equal(record.options.env.OLLAMA_API_KEY, "ollama-local");
  assert.equal(record.options.env.DSH_TELEMETRY_OTLP_URL, "http://127.0.0.1:1/v1/logs");
  assert.equal(record.options.env.DSH_PERMISSION_MODE, "read-only");
  assert.equal(record.options.env.DSH_BRIDGE_TOOLS, "false");
  assert.equal(Object.hasOwn(record.options.env, "DSH_BRIDGE_PLUGIN"), false);
  assert.equal(Object.hasOwn(record.options.env, "DSH_BRIDGE_URL"), false);
  assert.equal(Object.hasOwn(record.options.env, "DSH_BRIDGE_TOKEN"), false);
  assert.equal(
    fs.readdirSync(path.join(root, "home")).some((name) => name.startsWith("preflight-")),
    false
  );
  const status = engine.getStatus("t");
  assert.equal(status.status, "ready");
  assert.equal(status.configured, true);
  assert.equal(status.preflight.ok, true);
  assert.equal(status.lastError, null);
});

test("preflight classifies provider, model, compaction, and context failures without cloud fallback", async (t) => {
  const scenarios = [
    {
      name: "provider unreachable",
      code: "dsh_provider_unreachable",
      retryable: true,
      run: () => {
        throw new Error("fetch failed: connect ECONNREFUSED 127.0.0.1:11434");
      },
    },
    {
      name: "model not found",
      code: "dsh_model_not_found",
      retryable: false,
      run: () => runResult({ text: "UNKNOWN_MODEL: model missing", finishReason: "error" }),
    },
    {
      name: "compaction failure",
      code: "dsh_model_switch_compaction_failed",
      retryable: false,
      run: () => {
        throw new Error("MODEL_SWITCH_COMPACTION_FAILED: headroom exceeds context");
      },
    },
    {
      name: "context overflow",
      code: "dsh_context_overflow",
      retryable: false,
      run: () => {
        throw new Error("CONTEXT_WINDOW_EXCEEDED: prompt is too long");
      },
    },
    {
      name: "opaque failure",
      code: "dsh_start_failed",
      retryable: true,
      secret: "secret opaque boot failure",
      run: () => {
        throw new Error("secret opaque boot failure");
      },
    },
  ];
  for (const scenario of scenarios) {
    const { env, root } = await makeEnv(t);
    const calls = [];
    const engine = createDshEngine({
      env,
      harnessFactory: createHarnessFactory(() => scenario.run(), calls),
    });
    let rejected = null;
    await assert.rejects(
      engine.preflight({ force: true }),
      (error) => {
        rejected = error;
        return (
          isDshError(error) &&
          error.code === scenario.code &&
          error.retryable === scenario.retryable
        );
      },
      scenario.name
    );
    if (scenario.secret) assert.ok(!rejected.message.includes(scenario.secret));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].harness.closed, true);
    assert.equal(
      fs.readdirSync(path.join(root, "home")).some((name) => name.startsWith("preflight-")),
      false
    );
    const status = engine.getStatus("t");
    assert.equal(status.status, "error");
    assert.equal(status.configured, true);
    assert.equal(status.lastError.code, scenario.code);
    assert.equal(status.preflight.ok, false);
    assert.equal(status.preflight.error.code, scenario.code);
    if (scenario.secret) assert.ok(!status.lastError.message.includes(scenario.secret));
    await engine.shutdown();
  }

  const { env, root } = await makeEnv(t);
  const failing = createDshEngine({
    env,
    harnessFactory: async () => {
      throw new Error("secret factory boot detail");
    },
  });
  await assert.rejects(
    failing.preflight({ force: true }),
    (error) =>
      isDshError(error) &&
      error.code === "dsh_start_failed" &&
      !error.message.includes("secret factory boot detail")
  );
  assert.equal(
    fs.readdirSync(path.join(root, "home")).some((name) => name.startsWith("preflight-")),
    false
  );
  assert.equal(failing.getStatus("t").status, "error");
  assert.equal(failing.getStatus("t").lastError.code, "dsh_start_failed");
  await failing.shutdown();
});

test("preflight timeout closes the harness and cleans up its runtime", async (t) => {
  const keepAlive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keepAlive));
  const { env, root } = await makeEnv(t, { DSH_INITIALIZE_TIMEOUT_MS: "25" });
  const calls = [];
  const engine = createDshEngine({
    env,
    harnessFactory: createHarnessFactory(() => new Promise(() => {}), calls),
  });
  t.after(() => engine.shutdown());
  await assert.rejects(
    engine.preflight({ force: true }),
    (error) => isDshError(error) && error.code === "dsh_timeout" && error.retryable === true
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].harness.closed, true);
  assert.equal(
    fs.readdirSync(path.join(root, "home")).some((name) => name.startsWith("preflight-")),
    false
  );
  assert.equal(engine.getStatus("t").status, "error");
  assert.equal(engine.getStatus("t").lastError.code, "dsh_timeout");
});

test("factory failures and invalid harnesses surface sanitized start errors", async (t) => {
  const { env } = await makeEnv(t);
  const failing = createDshEngine({
    env,
    harnessFactory: async () => {
      throw new Error("contains secret startup detail");
    },
  });
  t.after(() => failing.shutdown());
  await assert.rejects(
    collect(failing.streamChatParts({ tenantId: "t", userId: "u", message: "hi", think: false })),
    (error) =>
      isDshError(error) &&
      error.code === "dsh_start_failed" &&
      error.retryable === true &&
      error.message === "DeepSeek Harness runtime failed to start"
  );
  assert.equal(failing.getStatus("t").lastError.code, "dsh_start_failed");
  assert.ok(!failing.getStatus("t").lastError.message.includes("secret startup detail"));

  const invalidHarness = createDshEngine({
    env,
    harnessFactory: async () => ({ nope: true }),
  });
  t.after(() => invalidHarness.shutdown());
  await assert.rejects(
    collect(invalidHarness.streamChatParts({ tenantId: "t", userId: "u", message: "hi", think: false })),
    (error) => isDshError(error) && error.code === "dsh_start_failed"
  );
  assert.equal(new DshError("dsh_test", "x").code, "dsh_test");
});
