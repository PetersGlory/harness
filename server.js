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
const attachmentRoutes = require("./routes/attachmentRoutes");
const authController = require("./controllers/userControllers/authController");
const { attachGateway } = require("./gateway/server");
const { completeChat } = require("./gateway/ollama");
const routineScheduler = require("./services/routineScheduler");
const attachmentCleanup = require("./services/attachmentCleanup");
const { verifyAccess } = require("./utils/jwt");
const { EXPRESS_JSON_LIMIT } = require("./utils/limits");

function createApp() {
  const app = express();

  app.use(express.json({ limit: EXPRESS_JSON_LIMIT }));
  const allowedOrigins = new Set([
    ...(process.env.ALLOWED_ORIGINS
      ? process.env.ALLOWED_ORIGINS.split(",").map((o) => o.trim()).filter(Boolean)
      : []),
    "tauri://localhost",
    "http://tauri.localhost",
  ]);
  app.use(
    cors({
      origin(origin, callback) {
        if (!origin || allowedOrigins.has(origin)) return callback(null, true);
        return callback(null, false);
      },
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

      const { response } = await completeChat({ message, system });
      return res.json({ response });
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
  app.use("/v1/attachments", attachmentRoutes);

  return app;
}

function start(port = process.env.PORT || 3000) {
  const app = createApp();
  const httpServer = http.createServer(app);
  attachGateway(httpServer);
  httpServer.on("close", () => {
    routineScheduler.stop();
    attachmentCleanup.stop();
  });

  return new Promise((resolve) => {
    httpServer.listen(port, () => {
      routineScheduler.start();
      attachmentCleanup.start();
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