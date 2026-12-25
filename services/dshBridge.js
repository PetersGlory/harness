const http = require("node:http");
const crypto = require("node:crypto");

const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]+$/;
const CODE_PATTERN = /^[a-z0-9_]{1,64}$/;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sendJson(res, status, payload) {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (status, code) => {
      if (settled) return;
      settled = true;
      reject(Object.assign(new Error(code), { status, code }));
    };
    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        fail(413, "payload_too_large");
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on("error", () => {
      if (settled) return;
      settled = true;
      reject(Object.assign(new Error("request_failed"), { status: 400, code: "invalid_request" }));
    });
    req.on("aborted", () => {
      if (settled) return;
      settled = true;
      reject(Object.assign(new Error("request_aborted"), { status: 400, code: "invalid_request" }));
    });
  });
}

function normalizeToolError(error) {
  if (!isPlainObject(error)) {
    return { code: "tool_failed", message: "Tool failed" };
  }
  const code = typeof error.code === "string" && CODE_PATTERN.test(error.code)
    ? error.code
    : "tool_failed";
  const message = typeof error.message === "string" && error.message.trim()
    ? error.message.trim().slice(0, 500)
    : "Tool failed";
  return { code, message };
}

function normalizeToolResult(result) {
  if (result === undefined) return null;
  const encoded = JSON.stringify(result);
  if (encoded === undefined) return null;
  if (Buffer.byteLength(encoded) > DEFAULT_MAX_BODY_BYTES) {
    return {
      ok: false,
      error: { code: "result_too_large", message: "Tool result is too large" },
    };
  }
  return { ok: true, result: JSON.parse(encoded) };
}

function createDshBridge({
  onEvent,
  onToolCall,
  maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
} = {}) {
  const token = crypto.randomBytes(32).toString("base64url");
  const expected = Buffer.from(token);
  let started = false;
  let closed = false;
  let startPromise = null;
  let closePromise = null;
  let url = null;

  function authorized(req) {
    const header = req.headers.authorization;
    if (typeof header !== "string" || !header.startsWith("Bearer ")) return false;
    const supplied = Buffer.from(header.slice(7));
    if (supplied.length !== expected.length) return false;
    try {
      return crypto.timingSafeEqual(supplied, expected);
    } catch {
      return false;
    }
  }

  async function handleEvents(req, res) {
    const raw = await readBody(req, maxBodyBytes);
    let payload;
    try {
      payload = JSON.parse(raw.toString("utf8"));
    } catch {
      sendJson(res, 400, { ok: false, error: { code: "invalid_json", message: "Request body is not valid JSON" } });
      return;
    }
    if (!isPlainObject(payload)) {
      sendJson(res, 400, { ok: false, error: { code: "invalid_request", message: "Request body must be an object" } });
      return;
    }
    try {
      await onEvent?.(payload);
    } catch {
    }
    sendJson(res, 202, { ok: true });
  }

  async function handleToolCall(req, res) {
    const raw = await readBody(req, maxBodyBytes);
    let payload;
    try {
      payload = JSON.parse(raw.toString("utf8"));
    } catch {
      sendJson(res, 400, { ok: false, error: { code: "invalid_json", message: "Request body is not valid JSON" } });
      return;
    }
    if (!isPlainObject(payload)) {
      sendJson(res, 400, { ok: false, error: { code: "invalid_request", message: "Request body must be an object" } });
      return;
    }
    const { name, args, callId } = payload;
    if (typeof name !== "string" || !name || name.length > 64 || !TOKEN_PATTERN.test(name.replace(/\./g, "_"))) {
      sendJson(res, 400, { ok: false, error: { code: "invalid_tool", message: "Tool name is invalid" } });
      return;
    }
    if (args !== undefined && args !== null && !isPlainObject(args)) {
      sendJson(res, 400, { ok: false, error: { code: "invalid_arguments", message: "Tool arguments must be an object" } });
      return;
    }
    if (callId !== undefined && (typeof callId !== "string" || callId.length > 256)) {
      sendJson(res, 400, { ok: false, error: { code: "invalid_call_id", message: "Tool call id is invalid" } });
      return;
    }
    if (typeof onToolCall !== "function") {
      sendJson(res, 200, { ok: false, error: { code: "tool_unavailable", message: "Tool is unavailable" } });
      return;
    }
    let outcome;
    try {
      outcome = await onToolCall({ name, args: args || {}, callId: callId || null });
    } catch {
      sendJson(res, 200, { ok: false, error: { code: "tool_failed", message: "Tool failed" } });
      return;
    }
    if (!isPlainObject(outcome)) {
      sendJson(res, 200, { ok: false, error: { code: "tool_failed", message: "Tool failed" } });
      return;
    }
    if (outcome.ok !== true) {
      sendJson(res, 200, { ok: false, error: normalizeToolError(outcome.error) });
      return;
    }
    try {
      sendJson(res, 200, normalizeToolResult(outcome.result));
    } catch {
      sendJson(res, 200, { ok: false, error: { code: "tool_failed", message: "Tool failed" } });
    }
  }

  async function handleRequest(req, res) {
    if (!authorized(req)) {
      req.resume();
      sendJson(res, 401, { ok: false, error: { code: "unauthorized", message: "Unauthorized" } });
      return;
    }
    const pathname = (req.url || "").split("?")[0];
    if (req.method === "POST" && pathname === "/events") {
      await handleEvents(req, res);
      return;
    }
    if (req.method === "POST" && pathname === "/tools/call") {
      await handleToolCall(req, res);
      return;
    }
    req.resume();
    if (pathname === "/events" || pathname === "/tools/call") {
      sendJson(res, 405, { ok: false, error: { code: "method_not_allowed", message: "Method not allowed" } });
      return;
    }
    sendJson(res, 404, { ok: false, error: { code: "not_found", message: "Not found" } });
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((error) => {
      const status = Number.isInteger(error?.status) ? error.status : 500;
      const code = typeof error?.code === "string" && CODE_PATTERN.test(error.code)
        ? error.code
        : "internal_error";
      const message = status === 413 ? "Request body is too large" : "Request failed";
      sendJson(res, status, { ok: false, error: { code, message } });
    });
  });
  server.on("clientError", (error, socket) => {
    if (socket && !socket.destroyed) {
      socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    }
  });

  const bridge = {
    token,
    get url() {
      return url;
    },
    start() {
      if (closed) {
        return Promise.reject(new Error("Bridge is closed"));
      }
      if (startPromise) return startPromise;
      startPromise = new Promise((resolve, reject) => {
        const onError = (error) => {
          server.off("listening", onListening);
          reject(error);
        };
        const onListening = () => {
          server.off("error", onError);
          const address = server.address();
          if (!address || typeof address === "string") {
            reject(new Error("Bridge did not bind to a TCP port"));
            return;
          }
          started = true;
          url = `http://127.0.0.1:${address.port}`;
          resolve(bridge);
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(0, "127.0.0.1");
      }).catch((error) => {
        startPromise = null;
        throw error;
      });
      return startPromise;
    },
    close() {
      if (closePromise) return closePromise;
      closed = true;
      closePromise = new Promise((resolve) => {
        if (!started) {
          resolve();
          return;
        }
        started = false;
        server.close(() => resolve());
        if (typeof server.closeAllConnections === "function") server.closeAllConnections();
      });
      return closePromise;
    },
  };
  return bridge;
}

module.exports = { createDshBridge, DEFAULT_MAX_BODY_BYTES };
