const crypto = require("crypto");
const { WebSocketServer, WebSocket } = require("ws");
const { verifyAccess } = require("../utils/jwt");
const { handleMessage } = require("./handlers");
const registry = require("./registry");

function attachGateway(httpServer) {
  const wss = new WebSocketServer({ noServer: true });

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
