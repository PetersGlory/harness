const MAX_ATTACHMENT_BYTES = Number(
  process.env.MAX_ATTACHMENT_BYTES || process.env.ATTACHMENT_MAX_BYTES || 52428800
);
const JSON_OVERHEAD_BYTES = 2 * 1024 * 1024;
const WS_MAX_PAYLOAD = Number(
  process.env.WS_MAX_PAYLOAD ||
    Math.max(80 * 1024 * 1024, Math.ceil((MAX_ATTACHMENT_BYTES * 4) / 3) + JSON_OVERHEAD_BYTES)
);
const EXPRESS_JSON_LIMIT =
  process.env.EXPRESS_JSON_LIMIT ||
  `${Math.max(80, Math.ceil((MAX_ATTACHMENT_BYTES * 4 / 3 + JSON_OVERHEAD_BYTES) / (1024 * 1024)))}mb`;

module.exports = {
  MAX_ATTACHMENT_BYTES,
  WS_MAX_PAYLOAD,
  EXPRESS_JSON_LIMIT,
};
