const crypto = require("crypto");

function build(type, payload) {
  return {
    v: "1",
    channel: "desktop",
    id: crypto.randomUUID(),
    seq: 0,
    ts: Date.now(),
    type,
    payload: payload ?? {},
    signature: "",
  };
}

module.exports = { build };
