const ExcelJS = require("exceljs");
const analyserRunModel = require("../../models/analyserRunModel");
const analyserRunner = require("../../services/analyserRunner");
const { uuid } = require("../../utils/security");

const COLUMN_FORMATS = new Set(["text", "type", "score"]);

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function validateColumns(columns) {
  if (!Array.isArray(columns) || columns.length === 0) return "columns_required";
  if (columns.length > analyserRunner.ANALYSER_MAX_COLUMNS) return "too_many_columns";
  const seen = new Set();
  for (const column of columns) {
    if (!column || typeof column !== "object") return "invalid_column";
    const { id, label, format } = column;
    if (!isNonEmptyString(id) || id.length > 128) return "invalid_column_id";
    if (seen.has(id)) return "duplicate_column_id";
    seen.add(id);
    if (typeof label !== "string" || label.length > 512) return "invalid_column_label";
    if (!COLUMN_FORMATS.has(format)) return "invalid_column_format";
  }
  return null;
}

function validateDocumentIds(documentIds) {
  if (!Array.isArray(documentIds) || documentIds.length === 0) return "documents_required";
  if (documentIds.length > analyserRunner.ANALYSER_MAX_DOCUMENTS) return "too_many_documents";
  const seen = new Set();
  for (const documentId of documentIds) {
    if (!isNonEmptyString(documentId) || documentId.length > 255) return "invalid_document_id";
    if (seen.has(documentId)) return "duplicate_document_id";
    seen.add(documentId);
  }
  return null;
}

function mapRows(documentIds, columns, cells) {
  const byDocument = new Map();
  for (const cell of cells) {
    if (!byDocument.has(cell.documentId)) byDocument.set(cell.documentId, {});
    byDocument.get(cell.documentId)[cell.columnId] = cell.value;
  }
  return documentIds.map((documentId) => {
    const stored = byDocument.get(documentId) || {};
    const shaped = {};
    for (const column of columns) shaped[column.id] = stored[column.id] ?? "";
    return { documentId, cells: shaped };
  });
}

async function createRun(req, res) {
  try {
    const idempotencyKey = req.headers["idempotency-key"];
    if (!isNonEmptyString(idempotencyKey) || idempotencyKey.length > 128) {
      return res.status(400).json({ error: "idempotency_key_required" });
    }

    const { title, documentIds, columns } = req.body || {};
    const documentError = validateDocumentIds(documentIds);
    if (documentError) return res.status(400).json({ error: documentError });
    const columnError = validateColumns(columns);
    if (columnError) return res.status(400).json({ error: columnError });

    const existing = await analyserRunModel.findByIdempotencyKey(req.auth.sub, idempotencyKey);
    if (existing) {
      return res.status(202).json({ runId: existing.id, status: existing.status });
    }

    const resolved = await analyserRunner.resolveDocuments(
      req.auth.sub,
      req.auth.tenantId,
      documentIds
    );
    if (resolved.length !== documentIds.length) {
      return res.status(400).json({ error: "document_not_found" });
    }

    const runId = uuid();
    try {
      await analyserRunModel.createRun({
        id: runId,
        userId: req.auth.sub,
        tenantId: req.auth.tenantId,
        title: typeof title === "string" ? title.slice(0, 255) : "",
        idempotencyKey,
        columns: columns.map((column) => ({
          id: column.id,
          label: column.label || "",
          format: column.format,
        })),
        documentIds,
      });
    } catch (err) {
      if (err.code === "ER_DUP_ENTRY") {
        const prior = await analyserRunModel.findByIdempotencyKey(req.auth.sub, idempotencyKey);
        if (prior) return res.status(202).json({ runId: prior.id, status: prior.status });
      }
      throw err;
    }

    analyserRunner
      .startRun(runId)
      .catch((err) => console.error("analyser run failed", err.message));

    return res.status(202).json({ runId, status: "queued" });
  } catch (err) {
    console.error("create analyser run failed", err.message);
    return res.status(500).json({ error: "Internal error" });
  }
}

async function getRun(req, res) {
  try {
    const run = await analyserRunModel.getOwned(req.auth.sub, req.params.runId);
    if (!run) return res.status(404).json({ error: "Run not found" });

    const payload = {
      runId: run.id,
      title: run.title,
      status: run.status,
      totalDocuments: run.totalDocuments,
      completedDocuments: run.completedDocuments,
      errorCode: run.errorCode,
      errorMessage: run.errorMessage,
    };

    if (run.status === "done") {
      const [columns, documentIds, cells] = await Promise.all([
        analyserRunModel.listColumns(run.id),
        analyserRunModel.listDocumentIds(run.id),
        analyserRunModel.getCells(run.id),
      ]);
      payload.rows = mapRows(documentIds, columns, cells);
    }

    return res.json(payload);
  } catch (err) {
    console.error("get analyser run failed", err.message);
    return res.status(500).json({ error: "Internal error" });
  }
}

function sanitizeExcelValue(value) {
  const text = value === null || value === undefined ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(text)) return `'${text}`;
  return text;
}

function filenameFor(title) {
  const safe = String(title || "analyser")
    .replace(/[\\/:*?"<>|]+/g, "_")
    .slice(0, 200);
  return `${safe || "analyser"}.xlsx`;
}

async function exportRun(req, res) {
  try {
    const run = await analyserRunModel.getOwned(req.auth.sub, req.params.runId);
    if (!run) return res.status(404).json({ error: "Run not found" });
    if (run.status !== "done") return res.status(409).json({ error: "run_incomplete" });

    const [columns, documentIds, cells] = await Promise.all([
      analyserRunModel.listColumns(run.id),
      analyserRunModel.listDocumentIds(run.id),
      analyserRunModel.getCells(run.id),
    ]);
    const documents = await analyserRunner.resolveDocuments(
      req.auth.sub,
      req.auth.tenantId,
      documentIds
    );

    const nameById = new Map(documents.map((doc) => [doc.id, doc.name]));
    const rows = mapRows(documentIds, columns, cells);
    const cellByKey = new Map();
    for (const row of rows) {
      for (const column of columns) {
        cellByKey.set(`${row.documentId}|${column.id}`, row.cells[column.id]);
      }
    }

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Analyser");
    sheet.addRow(["Document", ...columns.map((column) => column.label)]);

    for (const documentId of documentIds) {
      const record = [
        sanitizeExcelValue(nameById.get(documentId) || documentId),
      ];
      for (const column of columns) {
        record.push(
          sanitizeExcelValue(cellByKey.get(`${documentId}|${column.id}`))
        );
      }
      sheet.addRow(record);
    }

    const buffer = await workbook.xlsx.writeBuffer();
    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${filenameFor(run.title)}"`
    );
    return res.send(Buffer.from(buffer));
  } catch (err) {
    console.error("export analyser run failed", err.message);
    return res.status(500).json({ error: "Internal error" });
  }
}

module.exports = { createRun, getRun, exportRun };
