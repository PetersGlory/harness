const { build } = require("../utils/envelope");
const chatModel = require("../models/chatModel");
const registry = require("./registry");

async function broadcastToUser(userId, type, payload) {
  const envelope = build(type, payload);
  const seq = await chatModel.appendEvent({
    userId,
    envelopeId: envelope.id,
    type,
    payload: envelope.payload,
    ts: envelope.ts,
  });
  envelope.seq = seq;

  const data = JSON.stringify(envelope);
  for (const ctx of registry.forUser(userId)) {
    if (ctx.ws && ctx.ws.readyState === 1) ctx.ws.send(data);
  }
  return envelope;
}

module.exports = { broadcastToUser };
