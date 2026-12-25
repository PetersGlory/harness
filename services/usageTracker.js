const usageModel = require("../models/usageModel");
const { broadcastToUser } = require("../gateway/broadcast");

function tokenCount(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return 0;
  return Math.floor(number);
}

async function recordTokenUsage(userId, inputValue, outputValue, { broadcast = true } = {}) {
  if (!userId) return null;
  const input = tokenCount(inputValue);
  const output = tokenCount(outputValue);
  if (!input && !output) return null;
  if (input) await usageModel.increment(userId, "tokens.input", input);
  if (output) await usageModel.increment(userId, "tokens.output", output);
  const totals = await usageModel.totals(userId);
  if (broadcast) {
    try {
      await broadcastToUser(userId, "usage.update", totals);
    } catch (err) {
      console.error("usage broadcast failed", err.message);
    }
  }
  return totals;
}

async function recordUsagePart(userId, part, options) {
  if (!part || part.type !== "usage") return null;
  const usage = part.usage && typeof part.usage === "object" ? part.usage : {};
  const input = part.input ?? part.inputTokens ?? usage.inputTokens;
  const output = part.output ?? part.outputTokens ?? usage.outputTokens;
  return recordTokenUsage(userId, input, output, options);
}

module.exports = { recordTokenUsage, recordUsagePart };
