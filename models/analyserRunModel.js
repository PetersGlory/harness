const { query, withTransaction } = require("../utils/db");

function mapRun(row) {
  if (!row) return null;
  return {
    id: row.id,
    userId: row.user_id,
    tenantId: row.tenant_id,
    title: row.title,
    status: row.status,
    totalDocuments: Number(row.total_documents),
    completedDocuments: Number(row.completed_documents),
    errorCode: row.error_code || null,
    errorMessage: row.error_message || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function createRun({ id, userId, tenantId, title, idempotencyKey, columns, documentIds }) {
  return withTransaction(async (conn) => {
    await conn.query(
      "INSERT INTO analyser_runs (id, user_id, tenant_id, title, status, idempotency_key, total_documents, completed_documents) VALUES (?, ?, ?, ?, 'queued', ?, ?, 0)",
      [id, userId, tenantId, title || "", idempotencyKey || null, documentIds.length]
    );

    if (columns.length) {
      const columnValues = columns.map((column, index) => [
        id,
        column.id,
        column.label,
        column.format,
        index,
      ]);
      await conn.query(
        "INSERT INTO analyser_run_columns (run_id, column_id, label, format, position) VALUES ?",
        [columnValues]
      );
    }

    if (documentIds.length) {
      const documentValues = documentIds.map((documentId, index) => [id, documentId, index]);
      await conn.query(
        "INSERT INTO analyser_run_documents (run_id, document_id, position) VALUES ?",
        [documentValues]
      );
    }

    return { id, status: "queued" };
  });
}

async function findByIdempotencyKey(userId, key) {
  const rows = await query(
    "SELECT * FROM analyser_runs WHERE user_id = ? AND idempotency_key = ? LIMIT 1",
    [userId, key]
  );
  return mapRun(rows[0]);
}

async function getOwned(userId, runId) {
  const rows = await query(
    "SELECT * FROM analyser_runs WHERE id = ? AND user_id = ? LIMIT 1",
    [runId, userId]
  );
  return mapRun(rows[0]);
}

async function get(runId) {
  const rows = await query("SELECT * FROM analyser_runs WHERE id = ? LIMIT 1", [runId]);
  return mapRun(rows[0]);
}

async function listColumns(runId) {
  const rows = await query(
    "SELECT column_id, label, format, position FROM analyser_run_columns WHERE run_id = ? ORDER BY position ASC",
    [runId]
  );
  return rows.map((row) => ({
    id: row.column_id,
    label: row.label,
    format: row.format,
    position: Number(row.position),
  }));
}

async function listDocumentIds(runId) {
  const rows = await query(
    "SELECT document_id FROM analyser_run_documents WHERE run_id = ? ORDER BY position ASC",
    [runId]
  );
  return rows.map((row) => row.document_id);
}

async function setStatus(runId, status, { errorCode = null, errorMessage = null } = {}) {
  await query(
    "UPDATE analyser_runs SET status = ?, error_code = ?, error_message = ? WHERE id = ?",
    [status, errorCode, errorMessage, runId]
  );
}

async function beginRun(runId) {
  const result = await query(
    "UPDATE analyser_runs SET status = 'running', error_code = NULL, error_message = NULL WHERE id = ? AND status = 'queued'",
    [runId]
  );
  return Number(result.affectedRows) === 1;
}

async function setProgress(runId, completedDocuments, totalDocuments) {
  await query(
    "UPDATE analyser_runs SET completed_documents = ?, total_documents = ? WHERE id = ?",
    [completedDocuments, totalDocuments, runId]
  );
}

function saveCells(runId, cells) {
  if (!cells.length) return Promise.resolve();
  return withTransaction(async (conn) => {
    const values = cells.map((cell) => [runId, cell.documentId, cell.columnId, cell.value ?? ""]);
    await conn.query(
      "INSERT INTO analyser_run_cells (run_id, document_id, column_id, value) VALUES ? ON DUPLICATE KEY UPDATE value = VALUES(value)",
      [values]
    );
  });
}

async function deleteCells(runId) {
  await query("DELETE FROM analyser_run_cells WHERE run_id = ?", [runId]);
}

async function getCells(runId) {
  const rows = await query(
    "SELECT document_id, column_id, value FROM analyser_run_cells WHERE run_id = ?",
    [runId]
  );
  return rows.map((row) => ({
    documentId: row.document_id,
    columnId: row.column_id,
    value: row.value,
  }));
}

module.exports = {
  createRun,
  findByIdempotencyKey,
  getOwned,
  get,
  listColumns,
  listDocumentIds,
  setStatus,
  beginRun,
  setProgress,
  saveCells,
  deleteCells,
  getCells,
};
