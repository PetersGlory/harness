const memoryModel = require("../models/memoryModel");
const analyserRunModel = require("../models/analyserRunModel");
const { broadcastToUser } = require("../gateway/broadcast");
const { streamChatParts } = require("../gateway/ollama");
const dshEngine = require("./dshEngine");
const { recordUsagePart } = require("./usageTracker");

const KIND_EXT = { word: "md", excel: "csv", powerpoint: "ppt", pdf: "pdf" };
const DOC_EXTENSIONS = ["md", "csv", "ppt", "pdf"];
const SCORE_VALUES = new Set(["High", "Medium", "Low", "Unknown"]);

const ANALYSER_MAX_INPUT_CHARS = Number(process.env.ANALYSER_MAX_INPUT_CHARS || 120000);
const ANALYSER_MAX_DOCUMENTS = Number(process.env.ANALYSER_MAX_DOCUMENTS || 40);
const ANALYSER_BATCH_DOCS = Number(process.env.ANALYSER_BATCH_DOCS || 4);
const ANALYSER_MAX_ATTEMPTS = Number(process.env.ANALYSER_MAX_ATTEMPTS || 3);
const ANALYSER_MAX_COLUMNS = 12;

const activeRuns = new Map();

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function charLength(value) {
  return Array.from(String(value || "")).length;
}

async function resolveManifest(userId, tenantId) {
  const row = await memoryModel.get(userId, tenantId, memoryModel.MANIFEST_FILE);
  if (!row) return [];
  try {
    const parsed = JSON.parse(row.content);
    return Array.isArray(parsed?.documents) ? parsed.documents : [];
  } catch {
    return [];
  }
}

async function resolveDocument(userId, tenantId, documentId, manifestDocs) {
  const docs = manifestDocs || (await resolveManifest(userId, tenantId));
  const entry = docs.find((doc) => doc && doc.id === documentId);
  const preferred = entry && KIND_EXT[entry.kind] ? KIND_EXT[entry.kind] : null;
  const candidates = preferred ? [preferred] : DOC_EXTENSIONS;

  for (const ext of candidates) {
    const row = await memoryModel.get(
      userId,
      tenantId,
      `documents/${documentId}.${ext}`
    );
    if (row) {
      return {
        id: documentId,
        name: (entry && entry.name) || documentId,
        ext,
        content: row.content,
      };
    }
  }
  return null;
}

async function resolveDocuments(userId, tenantId, documentIds) {
  const manifestDocs = await resolveManifest(userId, tenantId);
  const resolved = [];
  for (const documentId of documentIds) {
    const doc = await resolveDocument(userId, tenantId, documentId, manifestDocs);
    if (doc) resolved.push(doc);
  }
  return resolved;
}

function buildSystemPrompt() {
  return [
    "You analyse documents and answer questions about each one.",
    'Return ONLY a JSON object shaped as {"rows":[{"documentId":string,"cells":{columnId:string}}]}.',
    "Use the exact documentId and columnId values supplied. Never invent IDs.",
    "Answer every column for every document. If a document does not answer a question, use an empty string.",
    "For score columns answer exactly one of: High, Medium, Low, Unknown.",
    "For type columns answer with a short label.",
    "For text columns answer with plain text or short bullet text.",
  ].join(" ");
}

function buildUserPrompt(columns, documents) {
  const lines = ["Columns:"];
  for (const column of columns) {
    lines.push(`- id: ${column.id} | format: ${column.format} | label: ${column.label}`);
  }
  lines.push("", "Documents:");
  for (const doc of documents) {
    lines.push(`<<<DOC id: ${doc.id} name: ${doc.name}>>>`);
    lines.push(doc.content);
    lines.push(`<<<END DOC ${doc.id}>>>`);
  }
  return lines.join("\n");
}

function parseModelOutput(text) {
  if (!text || typeof text !== "string") return null;
  let candidate = text.trim();
  const fence = candidate.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) candidate = fence[1].trim();
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start >= 0 && end > start) candidate = candidate.slice(start, end + 1);
  try {
    return JSON.parse(candidate);
  } catch {
    return null;
  }
}

function sanitizeCell(format, value) {
  if (value === null || value === undefined) return "";
  const text = String(value);
  if (format === "score") {
    const normalized =
      text.trim().charAt(0).toUpperCase() + text.trim().slice(1).toLowerCase();
    return SCORE_VALUES.has(normalized) ? normalized : "Unknown";
  }
  if (format === "type") {
    return text.trim().replace(/\s+/g, " ").slice(0, 120);
  }
  return text.trim().slice(0, 4000);
}

function normalizeRows(parsed, columns) {
  if (!parsed) return null;
  const source = Array.isArray(parsed) ? parsed : parsed.rows;
  if (!Array.isArray(source)) return null;

  const columnById = new Map(columns.map((column) => [column.id, column]));
  const byDocument = new Map();

  for (const row of source) {
    if (!row || typeof row !== "object") continue;
    const documentId = row.documentId ?? row.document_id;
    if (typeof documentId !== "string") continue;
    const cells = row.cells && typeof row.cells === "object" ? row.cells : row;
    const normalized = {};
    for (const [key, value] of Object.entries(cells)) {
      if (key === "documentId" || key === "document_id") continue;
      const column = columnById.get(key);
      if (!column) continue;
      normalized[key] = sanitizeCell(column.format, value);
    }
    byDocument.set(documentId, normalized);
  }
  return byDocument;
}

function abortRequest() {
  const error = new Error("aborted");
  error.name = "AbortError";
  return error;
}

async function requestModel({ system, message, signal, userId, tenantId, useDsh }) {
  let text = "";
  let parts;
  if (useDsh) {
    parts = dshEngine.getDefaultEngine().streamChatParts({
      tenantId,
      userId,
      message,
      system,
      think: false,
      capability: "analyser",
      tools: false,
      signal,
    });
  } else {
    parts = streamChatParts({
      message,
      system,
      signal,
      think: false,
    });
  }
  for await (const part of parts) {
    if (part.type === "usage") {
      await recordUsagePart(userId, part);
      continue;
    }
    if (part.type === "content") text += part.text;
  }
  return text;
}

function buildRows(documentIds, columns, results) {
  return documentIds.map((documentId) => {
    const cells = results.get(documentId) || {};
    const shaped = {};
    for (const column of columns) {
      shaped[column.id] = cells[column.id] ?? "";
    }
    return { documentId, cells: shaped };
  });
}

async function progress(userId, runId, status, completedDocuments, totalDocuments) {
  await broadcastToUser(userId, "analyser.run.update", {
    runId,
    status,
    completedDocuments,
    totalDocuments,
  });
}

async function startRun(runId) {
  const run = await analyserRunModel.get(runId);
  if (!run || run.status !== "queued") return;

  if (activeRuns.has(runId)) return;
  const controller = new AbortController();
  activeRuns.set(runId, { controller, userId: run.userId });
  const useDsh = dshEngine.isEnabled();

  try {
    const started = await analyserRunModel.beginRun(runId);
    if (!started) return;
    await progress(run.userId, runId, "running", 0, run.totalDocuments);

    const columns = await analyserRunModel.listColumns(runId);
    const documentIds = await analyserRunModel.listDocumentIds(runId);

    const documents = await resolveDocuments(run.userId, run.tenantId, documentIds);
    if (documents.length !== documentIds.length) {
      const missing = documentIds.find(
        (id) => !documents.some((doc) => doc.id === id)
      );
      const error = new Error(`Document ${missing} is no longer available.`);
      error.code = "document_missing";
      throw error;
    }

    const inputChars =
      documents.reduce((total, doc) => total + charLength(doc.content), 0) +
      columns.reduce((total, column) => total + charLength(column.label), 0);
    if (inputChars > ANALYSER_MAX_INPUT_CHARS) {
      const error = new Error("The selected documents do not fit in the model context.");
      error.code = "context_limit";
      error.retryable = false;
      throw error;
    }

    const results = new Map();
    const total = documents.length;
    let completed = 0;

    for (let index = 0; index < documents.length; index += ANALYSER_BATCH_DOCS) {
      if (controller.signal.aborted) {
        const error = new Error("aborted");
        error.name = "AbortError";
        throw error;
      }
      const batch = documents.slice(index, index + ANALYSER_BATCH_DOCS);
      let normalized = null;
      let lastError = null;
      for (let attempt = 0; attempt < ANALYSER_MAX_ATTEMPTS; attempt += 1) {
        if (controller.signal.aborted) throw abortRequest();
        try {
          const text = await requestModel({
            system: buildSystemPrompt(),
            message: buildUserPrompt(columns, batch),
            signal: controller.signal,
            userId: run.userId,
            tenantId: run.tenantId,
            useDsh,
          });
          const parsed = parseModelOutput(text);
          normalized = normalizeRows(parsed, columns);
          if (normalized) break;
          lastError = new Error("The analyser model returned unreadable output.");
          lastError.code = "invalid_model_output";
        } catch (err) {
          if (err.name === "AbortError" || controller.signal.aborted) throw err;
          if (useDsh && err && err.retryable === false) throw err;
          lastError = err;
        }
        if (attempt < ANALYSER_MAX_ATTEMPTS - 1) await delay(200 * (attempt + 1));
      }
      if (!normalized) {
        throw lastError || new Error("The analyser model returned unreadable output.");
      }
      for (const doc of batch) {
        results.set(doc.id, normalized.get(doc.id) || {});
      }
      completed += batch.length;
      await analyserRunModel.setProgress(runId, completed, total);
      await progress(run.userId, runId, "running", completed, total);
    }

    const rows = buildRows(documentIds, columns, results);
    const cells = [];
    for (const row of rows) {
      for (const column of columns) {
        cells.push({
          documentId: row.documentId,
          columnId: column.id,
          value: row.cells[column.id] ?? "",
        });
      }
    }

    await analyserRunModel.saveCells(runId, cells);
    await analyserRunModel.setStatus(runId, "done");
    await broadcastToUser(run.userId, "analyser.run.done", {
      runId,
      rows,
      warnings: [],
    });
  } catch (err) {
    const userId = run.userId;
    if (err.name === "AbortError" || controller.signal.aborted) {
      await analyserRunModel.deleteCells(runId);
      await analyserRunModel.setStatus(runId, "cancelled");
      await progress(userId, runId, "cancelled", run.completedDocuments, run.totalDocuments);
    } else {
      const code = err.code || "analyser_failed";
      await analyserRunModel.deleteCells(runId);
      await analyserRunModel.setStatus(runId, "error", {
        errorCode: code,
        errorMessage: err.message,
      });
      await broadcastToUser(userId, "analyser.run.error", {
        runId,
        code,
        message: err.message || "The analyser run failed.",
        retryable: Boolean(err.retryable),
      });
    }
  } finally {
    activeRuns.delete(runId);
  }
}

async function cancel(userId, runId) {
  const run = await analyserRunModel.getOwned(userId, runId);
  if (!run) return { ok: false, reason: "not_found" };
  if (run.status === "done" || run.status === "error" || run.status === "cancelled") {
    return { ok: false, reason: "finished" };
  }
  const active = activeRuns.get(runId);
  if (active) active.controller.abort();
  else {
    await analyserRunModel.deleteCells(runId);
    await analyserRunModel.setStatus(runId, "cancelled");
  }
  return { ok: true };
}

module.exports = {
  ANALYSER_MAX_COLUMNS,
  ANALYSER_MAX_DOCUMENTS,
  resolveDocument,
  resolveDocuments,
  startRun,
  cancel,
  activeRuns,
};
