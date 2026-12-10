const { query } = require("../utils/db");

async function listByUser(userId) {
  return query(
    "SELECT id, name, interval_ms, next_run_at, paused, conversation_id, prompt FROM routines WHERE user_id = ? AND group_id IS NULL ORDER BY created_at ASC",
    [userId]
  );
}

async function getOwned(userId, routineId) {
  const rows = await query(
    "SELECT * FROM routines WHERE id = ? AND user_id = ? AND group_id IS NULL LIMIT 1",
    [routineId, userId]
  );
  return rows[0] || null;
}

async function dueRoutines(now, limit = 100) {
  return query(
    "SELECT * FROM routines WHERE paused = 0 AND next_run_at <= ? ORDER BY next_run_at ASC LIMIT ?",
    [now, Number(limit)]
  );
}

async function createRun({ id, routineId, scheduledFor, status }) {
  try {
    await query(
      "INSERT INTO routine_runs (id, routine_id, scheduled_for, status) VALUES (?, ?, ?, ?)",
      [id, routineId, scheduledFor, status || "pending"]
    );
    return true;
  } catch (err) {
    if (err.code === "ER_DUP_ENTRY") return false;
    throw err;
  }
}

async function getRun(runId) {
  const rows = await query("SELECT * FROM routine_runs WHERE id = ? LIMIT 1", [runId]);
  return rows[0] || null;
}

async function setRunStatus(runId, status, { firedAt, completedAt, detail } = {}) {
  await query(
    "UPDATE routine_runs SET status = ?, fired_at = COALESCE(?, fired_at), completed_at = COALESCE(?, completed_at), detail = COALESCE(?, detail) WHERE id = ?",
    [status, firedAt || null, completedAt || null, detail || null, runId]
  );
}

async function missedForUser(userId) {
  return query(
    "SELECT rr.id AS runId, rr.routine_id AS routineId, rr.scheduled_for AS scheduledFor, r.name AS name " +
      "FROM routine_runs rr JOIN routines r ON r.id = rr.routine_id " +
      "WHERE r.user_id = ? AND r.group_id IS NULL AND rr.status = 'missed' ORDER BY rr.scheduled_for ASC",
    [userId]
  );
}

async function advanceNextRun(routineId, nextRunAt) {
  await query("UPDATE routines SET next_run_at = ? WHERE id = ?", [nextRunAt, routineId]);
}

async function setConversationId(routineId, conversationId) {
  await query("UPDATE routines SET conversation_id = ? WHERE id = ?", [
    conversationId,
    routineId,
  ]);
}

module.exports = {
  listByUser,
  getOwned,
  dueRoutines,
  createRun,
  getRun,
  setRunStatus,
  missedForUser,
  advanceNextRun,
  setConversationId,
};
