const attachmentModel = require("../models/attachmentModel");

let timer = null;

async function runOnce() {
  const ttlMs = Number(process.env.ATTACHMENT_STAGE_TTL_MS || 3600000);
  return attachmentModel.deleteExpiredStaged(ttlMs);
}

function start() {
  if (timer) return;
  const intervalMs = Math.max(
    1000,
    Number(process.env.ATTACHMENT_CLEANUP_INTERVAL_MS || 300000)
  );
  runOnce().catch((err) => console.error("attachment cleanup failed", err.message));
  timer = setInterval(() => {
    runOnce().catch((err) => console.error("attachment cleanup failed", err.message));
  }, intervalMs);
  if (timer.unref) timer.unref();
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}

module.exports = { runOnce, start, stop };
