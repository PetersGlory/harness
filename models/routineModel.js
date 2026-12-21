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
    "SELECT * FROM routines WHERE group_id IS NULL AND paused = 0 AND next_run_at <= ? ORDER BY next_run_at ASC LIMIT ?",
    [now, Number(limit)]
  );
}

async function listGroupRoutines(groupId) {
  return query(
    "SELECT * FROM routines WHERE group_id = ? ORDER BY created_at ASC",
    [groupId]
  );
}

async function getGroupRoutine(groupId, routineId) {
  const rows = await query(
    "SELECT * FROM routines WHERE id = ? AND group_id = ? LIMIT 1",
    [routineId, groupId]
  );
  return rows[0] || null;
}

async function createGroupRoutine({ id, groupId, userId, name, intervalMs, prompt }) {
  const nextRunAt = Date.now() + intervalMs;
  await query(
    "INSERT INTO routines (id, user_id, group_id, name, interval_ms, prompt, paused, next_run_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?)",
    [id, userId, groupId, name, intervalMs, prompt, nextRunAt]
  );
  return getGroupRoutine(groupId, id);
}

async function updateGroupRoutine(groupId, routineId, { name, intervalMs, prompt }) {
  const existing = await getGroupRoutine(groupId, routineId);
  if (!existing) return null;
  const nextInterval = intervalMs === undefined ? Number(existing.interval_ms) : intervalMs;
  const nextRunAt =
    intervalMs !== undefined && intervalMs !== Number(existing.interval_ms)
      ? Date.now() + nextInterval
      : Number(existing.next_run_at);
  await query(
    "UPDATE routines SET name = ?, interval_ms = ?, prompt = ?, next_run_at = ? WHERE id = ? AND group_id = ?",
    [
      name === undefined ? existing.name : name,
      nextInterval,
      prompt === undefined ? existing.prompt : prompt,
      nextRunAt,
      routineId,
      groupId,
    ]
  );
  return getGroupRoutine(groupId, routineId);
}

async function deleteGroupRoutine(groupId, routineId) {
  const result = await query("DELETE FROM routines WHERE id = ? AND group_id = ?", [
    routineId,
    groupId,
  ]);
  return result.affectedRows > 0;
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

async function createRoutine({ id, userId, name, intervalMs, prompt, paused, nextRunAt }) {
  await query(
    "INSERT INTO routines (id, user_id, name, interval_ms, prompt, paused, next_run_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [id, userId, name, intervalMs, prompt, paused ? 1 : 0, nextRunAt]
  );
  const rows = await query("SELECT * FROM routines WHERE id = ? LIMIT 1", [id]);
  return rows[0] || null;
}

async function updateRoutine(userId, routineId, { name, intervalMs, prompt, paused }) {
  const existing = await getOwned(userId, routineId);
  if (!existing) return null;
  const nextInterval = intervalMs === undefined ? Number(existing.interval_ms) : intervalMs;
  const nextPaused = paused === undefined ? Boolean(existing.paused) : Boolean(paused);
  const resumed = Boolean(existing.paused) && !nextPaused;
  const intervalChanged = intervalMs !== undefined && intervalMs !== Number(existing.interval_ms);
  const nextRunAt =
    resumed || intervalChanged ? Date.now() + nextInterval : Number(existing.next_run_at);
  await query(
    "UPDATE routines SET name = ?, interval_ms = ?, prompt = ?, paused = ?, next_run_at = ? WHERE id = ? AND user_id = ?",
    [
      name === undefined ? existing.name : name,
      nextInterval,
      prompt === undefined ? existing.prompt : prompt,
      nextPaused ? 1 : 0,
      nextRunAt,
      routineId,
      userId,
    ]
  );
  return getOwned(userId, routineId);
}

async function deleteRoutine(userId, routineId) {
  const result = await query(
    "DELETE FROM routines WHERE id = ? AND user_id = ? AND group_id IS NULL",
    [routineId, userId]
  );
  return result.affectedRows > 0;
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
  createRoutine,
  updateRoutine,
  deleteRoutine,
  listGroupRoutines,
  getGroupRoutine,
  createGroupRoutine,
  updateGroupRoutine,
  deleteGroupRoutine,
};
