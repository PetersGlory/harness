const dotenv = require("dotenv");
dotenv.config();

const http = require("http");
const express = require("express");
const cors = require("cors");
const path = require("path");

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
const { recordUsagePart } = require("./services/usageTracker");
const routineScheduler = require("./services/routineScheduler");
const attachmentCleanup = require("./services/attachmentCleanup");
const dshEngine = require("./services/dshEngine");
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

  const consoleDir = process.env.CONSOLE_DIR;
  if (consoleDir) {
    const index = path.join(consoleDir, "index.html");

    app.use("/console", (req, res, next) => {
      res.set({
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
        "Referrer-Policy": "no-referrer",
      });
      next();
    });

    app.use("/console", express.static(consoleDir, { index: "index.html", maxAge: "1h" }));
    app.get(/^\/console(?:\/[^.]*)?$/, (req, res) => res.sendFile(index));
  }

  app.post("/api/chat", async (req, res) => {
    try {
      const header = req.headers.authorization || "";
      let auth = null;
      if (header) {
        const token = header.startsWith("Bearer ") ? header.slice(7) : "";
        try {
          auth = verifyAccess(token);
        } catch {
          return res.status(401).json({ error: "Unauthorized" });
        }
        if (
          !auth ||
          typeof auth.sub !== "string" ||
          !auth.sub ||
          typeof auth.tenantId !== "string" ||
          !auth.tenantId
        ) {
          return res.status(401).json({ error: "Unauthorized" });
        }
      } else if (process.env.CHAT_REQUIRE_AUTH === "true") {
        return res.status(401).json({ error: "Unauthorized" });
      }
      req.auth = auth;

      const { message, system } = req.body || {};
      if (!message || typeof message !== "string") {
        return res.status(400).json({ error: "Message is required" });
      }

      let content;
      if (auth && dshEngine.isEnabled()) {
        const result = await dshEngine.completeChat({
          tenantId: auth.tenantId,
          userId: auth.sub,
          message,
          system,
          onUsage: (part) => recordUsagePart(auth.sub, part),
        });
        content = result.content;
      } else {
        const result = await completeChat({ message, system });
        if (auth && result.usage) await recordUsagePart(auth.sub, result.usage);
        content = result.content;
      }
      return res.json({ response: content });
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
    dshEngine.shutdown().catch((err) => console.error("dsh shutdown failed", err.message));
  });

  return new Promise((resolve) => {
    httpServer.listen(port, () => {
      routineScheduler.start();
      attachmentCleanup.start();
      if (dshEngine.isEnabled()) {
        dshEngine
          .preflight()
          .catch((err) => console.error("dsh preflight failed", err.message));
      }
      resolve({ app, httpServer });
    });
  });
}

if (require.main === module) {
  start()
    .then(({ httpServer }) => {
      const addr = httpServer.address();
      console.log(`Server is running on port ${addr.port}`);
      let shuttingDown = false;
      const shutdown = () => {
        if (shuttingDown) return;
        shuttingDown = true;
        let serverClosed = false;
        let dshClosed = false;
        const finish = () => {
          if (serverClosed && dshClosed) process.exit(0);
        };
        const force = setTimeout(() => process.exit(1), 10000);
        force.unref();
        httpServer.close(() => {
          serverClosed = true;
          finish();
        });
        if (typeof httpServer.closeIdleConnections === "function") {
          httpServer.closeIdleConnections();
        }
        dshEngine
          .shutdown()
          .catch((err) => console.error("dsh shutdown failed", err.message))
          .finally(() => {
            dshClosed = true;
            if (typeof httpServer.closeAllConnections === "function") {
              httpServer.closeAllConnections();
            }
            finish();
          });
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    })
    .catch((err) => {
      console.error("failed to start server", err);
      process.exit(1);
    });
}

module.exports = { createApp, start };