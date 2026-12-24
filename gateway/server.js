const crypto = require("crypto");
const { WebSocketServer, WebSocket } = require("ws");
const { verifyAccess } = require("../utils/jwt");
const { handleMessage, sendFrame } = require("./handlers");
const settingsModel = require("../models/settingsModel");
const registry = require("./registry");
const taskRunner = require("../services/taskRunner");
const { WS_MAX_PAYLOAD } = require("../utils/limits");

function attachGateway(httpServer) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: WS_MAX_PAYLOAD });

  httpServer.on("upgrade", (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url, "http://localhost");
    } catch {
      socket.destroy();
      return;
    }

    if (url.pathname !== "/desktop") {
      socket.destroy();
      return;
    }

    const token = url.searchParams.get("token");
    let claims;
    try {
      claims = verifyAccess(token || "");
    } catch {
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.close(4401, "unauthorized");
      });
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req, claims);
    });
  });

  wss.on("connection", (ws, req, claims) => {
    const ctx = {
      ws,
      userId: claims.sub,
      tenantId: claims.tenantId,
      email: claims.email,
      kind: claims.kind,
      connSeq: 0,
      streams: new Map(),
    };

    registry.add(ctx);

    taskRunner.resumeWaiting(ctx.userId).catch((err) =>
      console.error("resume waiting failed", err.message)
    );

    settingsModel
      .get(ctx.userId, ctx.tenantId)
      .then(({ doc, version }) => {
        if (ws.readyState === 1) {
          return sendFrame(ctx, "settings.updated", { ...doc, version });
        }
        return null;
      })
      .catch((err) => console.error("settings push failed", err.message));

    ws.on("message", (data) => {
      handleMessage(ctx, data).catch((err) => {
        console.error("gateway frame failed", err);
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              v: "1",
              channel: "desktop",
              id: crypto.randomUUID(),
              seq: 0,
              ts: Date.now(),
              type: "error",
              payload: {
                code: "internal_error",
                message: "Internal error",
                retryable: true,
              },
              signature: "",
            })
          );
        }
      });
    });

    ws.on("close", () => {
      for (const controller of ctx.streams.values()) controller.abort();
      ctx.streams.clear();
      registry.remove(ctx);
    });

    ws.on("error", () => {});
  });

  return wss;
}

module.exports = { attachGateway };
