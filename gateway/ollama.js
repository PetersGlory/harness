const DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434/api/chat";
const DEFAULT_OLLAMA_MODEL = "qwen3:8b";
const DEFAULT_OLLAMA_NUM_CTX = 4096;
const DEFAULT_OLLAMA_TIMEOUT_MS = 240000;

function config() {
  return {
    url: process.env.OLLAMA_API_URL || DEFAULT_OLLAMA_URL,
    model: process.env.OLLAMA_MODEL || DEFAULT_OLLAMA_MODEL,
    numCtx: Number(process.env.OLLAMA_NUM_CTX) || DEFAULT_OLLAMA_NUM_CTX,
    timeoutMs: Number(process.env.OLLAMA_TIMEOUT_MS) || DEFAULT_OLLAMA_TIMEOUT_MS,
  };
}

function requestSignal(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function longestTagPrefixSuffix(value, tag) {
  const max = Math.min(value.length, tag.length - 1);
  for (let length = max; length > 0; length -= 1) {
    if (value.endsWith(tag.slice(0, length))) return length;
  }
  return 0;
}

function createReasoningParser(think) {
  let mode = "content";
  let buffer = "";
  const parts = [];
  const openTag = "<think>";
  const closeTag = "</think>";

  function emit(type, text) {
    if (!text) return;
    if (type === "thinking" && !think) return;
    const last = parts[parts.length - 1];
    if (last && last.type === type) {
      last.text += text;
    } else {
      parts.push({ type, text });
    }
  }

  function consume(final) {
    while (buffer.length) {
      if (mode === "content") {
        const index = buffer.indexOf(openTag);
        if (index >= 0) {
          emit("content", buffer.slice(0, index));
          mode = "thinking";
          buffer = buffer.slice(index + openTag.length);
          continue;
        }
        if (final) {
          emit("content", buffer);
          buffer = "";
          break;
        }
        const keep = longestTagPrefixSuffix(buffer, openTag);
        emit("content", buffer.slice(0, buffer.length - keep));
        buffer = buffer.slice(buffer.length - keep);
        break;
      }

      const index = buffer.indexOf(closeTag);
      if (index >= 0) {
        emit("thinking", buffer.slice(0, index));
        mode = "content";
        buffer = buffer.slice(index + closeTag.length);
        continue;
      }
      if (final) {
        emit("thinking", buffer);
        buffer = "";
        break;
      }
      const keep = longestTagPrefixSuffix(buffer, closeTag);
      emit("thinking", buffer.slice(0, buffer.length - keep));
      buffer = buffer.slice(buffer.length - keep);
      break;
    }
  }

  return {
    push(text) {
      if (typeof text !== "string" || !text) return [];
      buffer += text;
      consume(false);
      return parts.splice(0);
    },
    end() {
      consume(true);
      return parts.splice(0);
    },
  };
}

function requestBody({ messages, stream, think, tools }) {
  const { model, numCtx } = config();
  const body = {
    model,
    messages,
    stream,
    think: Boolean(think),
    keep_alive: "30m",
    options: { num_ctx: numCtx, temperature: 0.2 },
  };
  if (Array.isArray(tools) && tools.length) body.tools = tools;
  return body;
}

function buildMessages({ message, system, messages }) {
  if (Array.isArray(messages)) return messages;
  const output = [];
  if (typeof system === "string" && system.trim()) {
    output.push({ role: "system", content: system });
  }
  output.push({ role: "user", content: String(message ?? "") });
  return output;
}

async function ollamaFetch(body, signal) {
  const { url, timeoutMs } = config();
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: requestSignal(signal, timeoutMs),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    const excerpt = detail.replace(/\s+/g, " ").trim().slice(0, 300);
    throw new Error(
      `Ollama request failed (${response.status})${excerpt ? `: ${excerpt}` : ""}`
    );
  }
  return response;
}

function countValue(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.floor(value);
}

function usagePartFromFrame(frame) {
  if (!frame || typeof frame !== "object") return null;
  const input = countValue(
    frame.prompt_eval_count ?? frame.prompt_tokens ?? frame.usage?.prompt_tokens
  );
  const output = countValue(
    frame.eval_count ?? frame.completion_tokens ?? frame.usage?.completion_tokens
  );
  if (input === null || output === null) return null;
  return {
    type: "usage",
    input,
    output,
    inputTokens: input,
    outputTokens: output,
    usage: { inputTokens: input, outputTokens: output },
  };
}

function frameParts(frame, parser, think) {
  const parts = [];
  const thinking = frame?.message?.thinking;
  if (typeof thinking === "string" && thinking && think) {
    parts.push({ type: "thinking", text: thinking });
  }
  const content = frame?.message?.content;
  if (typeof content === "string" && content) {
    parts.push(...parser.push(content));
  }
  if (Array.isArray(frame?.message?.tool_calls)) {
    for (const toolCall of frame.message.tool_calls) {
      parts.push({ type: "tool_call", toolCall });
    }
  }
  return parts;
}

async function* streamChatParts({ message, system, messages, signal, think = false, tools }) {
  const parser = createReasoningParser(Boolean(think));
  const response = await ollamaFetch(
    requestBody({
      messages: buildMessages({ message, system, messages }),
      stream: true,
      think,
      tools,
    }),
    signal
  );

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let finalUsage = null;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;

      let frame;
      try {
        frame = JSON.parse(line);
      } catch {
        continue;
      }
      if (frame.error) throw new Error(`Ollama error: ${String(frame.error).slice(0, 300)}`);
      const usage = usagePartFromFrame(frame);
      if (usage) finalUsage = usage;
      for (const part of frameParts(frame, parser, think)) yield part;
      if (frame.done) {
        for (const part of parser.end()) yield part;
        if (finalUsage) yield finalUsage;
        return;
      }
    }
  }

  const tail = buffer.trim();
  if (tail) {
    try {
      const frame = JSON.parse(tail);
      if (frame.error) throw new Error(`Ollama error: ${String(frame.error).slice(0, 300)}`);
      const usage = usagePartFromFrame(frame);
      if (usage) finalUsage = usage;
      for (const part of frameParts(frame, parser, think)) yield part;
    } catch (err) {
      if (String(err.message || "").startsWith("Ollama error:")) throw err;
    }
  }
  for (const part of parser.end()) yield part;
  if (finalUsage) yield finalUsage;
}

async function* streamChat(options) {
  for await (const part of streamChatParts(options)) {
    if (part.type === "content") yield part.text;
  }
}

async function completeChat({ message, system, messages, signal, think = false, tools }) {
  const parser = createReasoningParser(Boolean(think));
  const response = await ollamaFetch(
    requestBody({
      messages: buildMessages({ message, system, messages }),
      stream: false,
      think,
      tools,
    }),
    signal
  );
  const rawText = await response.text();
  let data;
  let usage = null;
  try {
    data = JSON.parse(rawText);
    usage = usagePartFromFrame(data);
  } catch {
    const contentParts = [];
    const thinkingParts = [];
    const toolCalls = [];
    for (const line of rawText.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let frame;
      try {
        frame = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (frame?.error) {
        throw new Error(`Ollama error: ${String(frame.error).slice(0, 300)}`);
      }
      const frameUsage = usagePartFromFrame(frame);
      if (frameUsage) usage = frameUsage;
      const frameContent = frame?.message?.content;
      if (typeof frameContent === "string" && frameContent) contentParts.push(frameContent);
      const frameThinking = frame?.message?.thinking;
      if (typeof frameThinking === "string" && frameThinking) thinkingParts.push(frameThinking);
      if (Array.isArray(frame?.message?.tool_calls)) {
        toolCalls.push(...frame.message.tool_calls);
      }
    }
    if (!contentParts.length && !thinkingParts.length && !toolCalls.length) {
      throw new Error("Ollama returned an invalid JSON response");
    }
    data = {
      message: {
        content: contentParts.join(""),
        thinking: thinkingParts.join(""),
        tool_calls: toolCalls,
      },
    };
  }
  if (data?.error) throw new Error(`Ollama error: ${String(data.error).slice(0, 300)}`);

  const thinkingParts = [];
  const thinking = data?.message?.thinking;
  if (typeof thinking === "string" && thinking && think) {
    thinkingParts.push(thinking);
  }
  let content = "";
  const rawContent = data?.message?.content;
  if (typeof rawContent === "string" && rawContent) {
    for (const part of parser.push(rawContent)) {
      if (part.type === "content") content += part.text;
      else if (part.type === "thinking") thinkingParts.push(part.text);
    }
  }
  for (const part of parser.end()) {
    if (part.type === "content") content += part.text;
    else if (part.type === "thinking") thinkingParts.push(part.text);
  }

  return {
    content,
    thinking: thinkingParts.join(""),
    toolCalls: Array.isArray(data?.message?.tool_calls) ? data.message.tool_calls : [],
    raw: data,
    usage,
  };
}

module.exports = { streamChat, streamChatParts, completeChat, createReasoningParser };
