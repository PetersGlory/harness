const test = require("node:test");
const assert = require("node:assert/strict");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const { createDshEngine } = require("../services/dshEngine");

function baseEnv(homeRoot, extra = {}) {
  return {
    DSH_ENABLED: "true",
    OLLAMA_NUM_CTX: "8192",
    OLLAMA_OPENAI_URL: "http://127.0.0.1:11434/v1",
    DSH_MODEL: "dsh-stage2-model",
    DSH_MAX_TOKENS: "512",
    DSH_IDLE_MS: "600000",
    DSH_MAX_PROCESSES: "4",
    DSH_TURN_TIMEOUT_MS: "5000",
    DSH_MAX_QUEUE: "8",
    DSH_INITIALIZE_TIMEOUT_MS: "5000",
    DSH_HOME_ROOT: homeRoot,
    ...extra,
  };
}

function postEvent(base, token, sessionId, seq, payload) {
  return fetch(`${base}/events`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ seq, sessionId, ...payload }),
  }).then((res) => res.json());
}

function committed(text, usage, reasoning) {
  const content = [];
  if (reasoning) content.push({ type: "reasoning", text: reasoning });
  content.push({ type: "text", text });
  return {
    finishReason: "stop",
    finalResponse: text,
    events: [
      {
        type: "assistant/message",
        data: {
          message: { role: "assistant", content },
          usage,
        },
      },
    ],
  };
}

test("DSH Stage 2 streams live chunks, reconciles committed suffix, dedupes usage, and invokes bridge tools", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "dsh-stage2-stream-"));
  const seen = [];
  let engine;
  try {
    const factory = async (options) => {
      const record = { options };
      seen.push(record);
      return {
        start: async () => {},
        close: async () => {
          record.closed = true;
        },
        session(sessionId) {
          return {
            run: async () => {
              const base = options.env.DSH_BRIDGE_URL;
              const token = options.env.DSH_BRIDGE_TOKEN;
              const wrongAuth = await fetch(`${base}/tools/call`, {
                method: "POST",
                headers: { "Content-Type": "application/json", Authorization: "Bearer wrong" },
                body: JSON.stringify({ name: "file_read", args: {}, callId: "bad" }),
              });
              record.wrongAuthStatus = wrongAuth.status;

              await postEvent(base, token, sessionId, 1, {
                type: "start",
                attemptId: "a1",
                revision: 1,
                turn: 1,
                step: 1,
              });
              await postEvent(base, token, sessionId, 2, {
                type: "chunk",
                attemptId: "a1",
                revision: 1,
                index: 0,
                chunk: { type: "text-delta", text: "Hello " },
              });
              await postEvent(base, token, sessionId, 3, {
                type: "chunk",
                attemptId: "a1",
                revision: 1,
                index: 1,
                chunk: {
                  type: "usage",
                  usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 3 },
                },
              });
              const toolRes = await fetch(`${base}/tools/call`, {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  Authorization: `Bearer ${token}`,
                },
                body: JSON.stringify({
                  name: "file_read",
                  args: { path: "notes.txt" },
                  callId: "call-1",
                }),
              });
              record.toolResult = await toolRes.json();
              await postEvent(base, token, sessionId, 4, {
                type: "chunk",
                attemptId: "a1",
                revision: 1,
                index: 2,
                chunk: {
                  type: "usage",
                  usage: { inputTokens: 999, outputTokens: 999 },
                },
              });
              await postEvent(base, token, sessionId, 5, {
                type: "chunk",
                attemptId: "a1",
                revision: 1,
                index: 3,
                chunk: { type: "text-delta", text: "world" },
              });
              await postEvent(base, token, sessionId, 6, {
                type: "end",
                attemptId: "a1",
                revision: 1,
                index: 4,
                outcome: { kind: "committed", eventType: "assistant/message" },
              });
              return committed("Hello world!", { inputTokens: 50, outputTokens: 50 });
            },
          };
        },
      };
    };

    engine = createDshEngine({
      env: baseEnv(path.join(root, "home")),
      harnessFactory: factory,
    });
    const toolCalls = [];
    const parts = [];
    for await (const part of engine.streamChatParts({
      tenantId: "tenant-1",
      userId: "user-1",
      message: "read notes",
      capability: "act",
      tools: true,
      onToolCall: async (call) => {
        toolCalls.push(call);
        return { ok: true, result: { content: "file-data" } };
      },
    })) {
      parts.push(part);
    }

    assert.deepEqual(
      parts.filter((part) => part.type === "content").map((part) => part.text),
      ["Hello ", "world", "!"]
    );
    const usage = parts.filter((part) => part.type === "usage");
    assert.equal(usage.length, 1);
    assert.equal(usage[0].input, 13);
    assert.equal(usage[0].output, 2);
    assert.equal(toolCalls.length, 1);
    assert.equal(toolCalls[0].name, "file_read");
    assert.deepEqual(toolCalls[0].args, { path: "notes.txt" });
    assert.equal(seen[0].wrongAuthStatus, 401);
    assert.equal(seen[0].toolResult.ok, true);
    assert.equal(seen[0].options.env.DSH_BRIDGE_TOOLS, "true");
    assert.equal(seen[0].options.reasoningEffort, "off");
  } finally {
    if (engine) await engine.shutdown();
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("DSH Stage 2 suppresses unsequenced live content and emits only the committed suffix once", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "dsh-stage2-gap-"));
  let engine;
  try {
    const factory = async (options) => ({
      start: async () => {},
      close: async () => {},
      session(sessionId) {
        return {
          run: async () => {
            const base = options.env.DSH_BRIDGE_URL;
            const token = options.env.DSH_BRIDGE_TOKEN;
            await postEvent(base, token, sessionId, 1, {
              type: "start",
              attemptId: "a1",
              revision: 1,
            });
            await postEvent(base, token, sessionId, 2, {
              type: "chunk",
              attemptId: "a1",
              revision: 1,
              index: 0,
              chunk: { type: "text-delta", text: "A" },
            });
            await postEvent(base, token, sessionId, 4, {
              type: "chunk",
              attemptId: "a1",
              revision: 1,
              index: 1,
              chunk: { type: "text-delta", text: "B" },
            });
            await postEvent(base, token, sessionId, 5, {
              type: "end",
              attemptId: "a1",
              revision: 1,
              index: 2,
            });
            return committed("ABC", { inputTokens: 2, outputTokens: 1 });
          },
        };
      },
    });
    engine = createDshEngine({
      env: baseEnv(path.join(root, "home"), { DSH_MAX_PROCESSES: "1" }),
      harnessFactory: factory,
    });

    const content = [];
    for await (const part of engine.streamChatParts({
      tenantId: "tenant-gap",
      userId: "user-gap",
      message: "hi",
      capability: "ask",
    })) {
      if (part.type === "content") content.push(part.text);
    }
    assert.deepEqual(content, ["A", "BC"]);
  } finally {
    if (engine) await engine.shutdown();
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("DSH Stage 2 completeChat forces chat/no-tools, falls back to committed usage, and isolates runtime env", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "dsh-stage2-chat-"));
  const seen = [];
  let engine;
  try {
    const factory = async (options) => {
      seen.push(options);
      return {
        start: async () => {},
        close: async () => {},
        session() {
          return {
            run: async () =>
              committed("chat answer", { inputTokens: 7, outputTokens: 4, cacheWriteTokens: 2 }),
          };
        },
      };
    };
    engine = createDshEngine({
      env: baseEnv(path.join(root, "home")),
      harnessFactory: factory,
    });
    const usage = [];
    const result = await engine.completeChat({
      tenantId: "tenant-chat",
      userId: "user-chat",
      message: "hello",
      onUsage: async (part) => usage.push(part),
    });

    assert.deepEqual(result, { content: "chat answer" });
    assert.equal(usage.length, 1);
    assert.equal(usage[0].input, 9);
    assert.equal(usage[0].output, 4);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].env.DSH_BRIDGE_TOOLS, "false");
    assert.equal(seen[0].reasoningEffort, "off");
  } finally {
    if (engine) await engine.shutdown();
    await fsp.rm(root, { recursive: true, force: true });
  }
});
