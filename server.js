const dotenv = require("dotenv");
dotenv.config();

const express = require("express");
const cors = require("cors");
const app = express();
const port = process.env.PORT || 3000;

app.use(express.json({ limit: "5mb" })); 
app.use(cors({ origin: process.env.ALLOWED_ORIGINS?.split(",") || false }));

app.post("/api/chat", async (req, res) => {
  try {
    const { message, system } = req.body;
    if (!message || typeof message !== "string") {
      return res.status(400).json({ error: "Message is required" });
    }

    const messages = [];
    if (system) messages.push({ role: "system", content: system });
    messages.push({ role: "user", content: message });

    const r = await fetch(process.env.OLLAMA_API_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: process.env.OLLAMA_MODEL || "qwen3:8b",
        messages,
        stream: false,
        think: false,
        options: { num_ctx: 16384, temperature: 0.2 },
      }),
    });

    if (!r.ok) throw new Error(`Ollama request failed (${r.status})`);

    const data = await r.json();
    return res.json({ response: data.message?.content ?? "", responseData: data });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "AI service failed" });
  }
});

app.get("/health", (req, res) => {
  return res.json({ status: "Healthy", message: "Server is running smoothly" });
});

app.listen(port, () => {
  console.log(`Server is running on port ${port}`);
});
