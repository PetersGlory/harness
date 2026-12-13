async function* streamChatParts({ message, system, signal, think = false }) {
  const ollamaUrl =
    process.env.OLLAMA_API_URL || "http://localhost:11434/api/chat";
  const model = process.env.OLLAMA_MODEL || "qwen3:8b";
  const messages = [];
  if (system) messages.push({ role: "system", content: system });
  messages.push({ role: "user", content: message });

  const response = await fetch(ollamaUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      messages,
      stream: true,
      think: Boolean(think),
      options: { num_ctx: 16384, temperature: 0.2 },
    }),
    signal,
  });

  if (!response.ok) {
    throw new Error(`Ollama request failed (${response.status})`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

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

      const thinking = frame.message?.thinking;
      if (thinking) yield { type: "thinking", text: thinking };
      const content = frame.message?.content;
      if (content) yield { type: "content", text: content };
      if (frame.done) return;
    }
  }

  const tail = buffer.trim();
  if (tail) {
    try {
      const frame = JSON.parse(tail);
      const thinking = frame.message?.thinking;
      if (thinking) yield { type: "thinking", text: thinking };
      const content = frame.message?.content;
      if (content) yield { type: "content", text: content };
    } catch {
      return;
    }
  }
}

async function* streamChat(options) {
  for await (const part of streamChatParts(options)) {
    if (part.type === "content") yield part.text;
  }
}

module.exports = { streamChat, streamChatParts };
