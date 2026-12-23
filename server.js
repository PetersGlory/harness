const dotenv = require("dotenv");
dotenv.config();

const http = require("http");
const express = require("express");
const cors = require("cors");

const healthRoutes = require("./routes/healthRoutes");
const authRoutes = require("./routes/authRoutes");
const adminAuthRoutes = require("./routes/adminAuthRoutes");
const adminRoutes = require("./routes/adminRoutes");
const agentRoutes = require("./routes/agentRoutes");
const policyRoutes = require("./routes/policyRoutes");
const analyserRoutes = require("./routes/analyserRoutes");
const authController = require("./controllers/userControllers/authController");
const { attachGateway } = require("./gateway/server");
const routineScheduler = require("./services/routineScheduler");
const { verifyAccess } = require("./utils/jwt");

const OLLAMA_URL = process.env.OLLAMA_API_URL || "http://127.0.0.1:11434/api/chat";
const OLLAMA_MODEL = process.env.OLLAMA_MODEL || "qwen3:8b";
const OLLAMA_NUM_CTX = Number(process.env.OLLAMA_NUM_CTX) || 4096;
const OLLAMA_TIMEOUT_MS = Number(process.env.OLLAMA_TIMEOUT_MS) || 240000;

function createApp() {
  const app = express();

  app.use(express.json({ limit: "5mb" }));
  app.use(
    cors({
      origin: process.env.ALLOWED_ORIGINS
        ? process.env.ALLOWED_ORIGINS.split(",").map((o) => o.trim()).filter(Boolean)
        : false,
    })
  );

  app.post("/api/chat", async (req, res) => {
    try {
      if (process.env.CHAT_REQUIRE_AUTH === "true") {
        const header = req.headers.authorization || "";
        const token = header.startsWith("Bearer ") ? header.slice(7) : "";
        try {
          req.auth = verifyAccess(token);
        } catch {
          return res.status(401).json({ error: "Unauthorized" });
        }
      }

      const { message, system } = req.body || {};
      if (!message || typeof message !== "string") {
        return res.status(400).json({ error: "Message is required" });
      }

      const messages = [];
      if (system && typeof system === "string") {
        messages.push({ role: "system", content: system });
      }
      messages.push({ role: "user", content: message });

      const r = await fetch(OLLAMA_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(OLLAMA_TIMEOUT_MS),
        body: JSON.stringify({
          model: OLLAMA_MODEL,
          messages,
          stream: false,
          think: false,
          keep_alive: "30m",
          options: { num_ctx: OLLAMA_NUM_CTX, temperature: 0.2 },
        }),
      });

      if (!r.ok) {
        const detail = await r.text().catch(() => "");
        throw new Error(`Ollama ${r.status}: ${detail.slice(0, 300)}`);
      }

      const data = await r.json();
      return res.json({ response: data.message?.content ?? "" });
    } catch (err) {
      console.error("chat failed:", err.message, err.cause || "");
      return res.status(500).json({ error: "AI service failed" });
    }
  });

  app.use(healthRoutes);
  app.use("/auth", authRoutes);
  app.post("/v1/support/exchange", authController.supportExchange);
  app.use("/v1/admin/auth", adminAuthRoutes);
  app.use("/v1/admin", adminRoutes);
  app.use("/v1/agent", agentRoutes);
  app.use("/v1/policies", policyRoutes);
  app.use("/v1/analyser", analyserRoutes);

  return app;
}

function start(port = process.env.PORT || 3000) {
  const app = createApp();
  const httpServer = http.createServer(app);
  attachGateway(httpServer);
  httpServer.on("close", () => routineScheduler.stop());

  return new Promise((resolve) => {
    httpServer.listen(port, () => {
      routineScheduler.start();
      resolve({ app, httpServer });
    });
  });
}

if (require.main === module) {
  start()
    .then(({ httpServer }) => {
      const addr = httpServer.address();
      console.log(`Server is running on port ${addr.port}`);
    })
    .catch((err) => {
      console.error("failed to start server", err);
      process.exit(1);
    });
}

module.exports = { createApp, start };