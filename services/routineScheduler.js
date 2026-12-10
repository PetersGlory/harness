const routineModel = require("../models/routineModel");
const registry = require("../gateway/registry");
const { broadcastToUser } = require("../gateway/broadcast");
const { runRoutine } = require("./routineRunner");
const { uuid } = require("../utils/security");

let timer = null;

function isOnline(userId) {
  return registry.forUser(userId).size > 0;
}

function routineStatePayload(routines, missed) {
  return {
    routines: routines.map((r) => ({
      id: r.id,
      name: r.name,
      intervalMs: Number(r.interval_ms),
      nextRunAt: Number(r.next_run_at),
      paused: Boolean(r.paused),
    })),
    missed: missed.map((m) => ({
      routineId: m.routineId,
      runId: m.runId,
      name: m.name,
      scheduledFor: Number(m.scheduledFor),
    })),
  };
}

async function broadcastRoutineState(userId) {
  const routines = await routineModel.listByUser(userId);
  const missed = await routineModel.missedForUser(userId);
  return broadcastToUser(userId, "routine.state", routineStatePayload(routines, missed));
}

async function processRoutine(routine, now) {
  const scheduledFor = Number(routine.next_run_at);
  const interval = Math.max(Number(routine.interval_ms), 1);

  const runId = uuid();
  const created = await routineModel.createRun({
    id: runId,
    routineId: routine.id,
    scheduledFor,
    status: "pending",
  });
  if (!created) return;

  let next = scheduledFor + interval;
  while (next <= now) next += interval;
  await routineModel.advanceNextRun(routine.id, next);

  if (isOnline(routine.user_id)) {
    runRoutine(routine, runId).catch((err) =>
      console.error("routine execution failed", err.message)
    );
  } else {
    await routineModel.setRunStatus(runId, "missed");
    await broadcastToUser(routine.user_id, "routine.missed", {
      routineId: routine.id,
      runId,
      name: routine.name,
      scheduledFor,
    });
  }

  await broadcastRoutineState(routine.user_id);
}

async function tick(now = Date.now()) {
  const due = await routineModel.dueRoutines(now, 100);
  for (const routine of due) {
    try {
      await processRoutine(routine, now);
    } catch (err) {
      console.error("routine tick failed", err.message);
    }
  }
  return due.length;
}

function start({ intervalMs = Number(process.env.ROUTINE_POLL_MS || 15000) } = {}) {
  if (timer) return;
  timer = setInterval(() => {
    tick().catch((err) => console.error("routine scheduler error", err.message));
  }, intervalMs);
  if (timer.unref) timer.unref();
}

function stop() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

module.exports = { start, stop, tick, processRoutine, broadcastRoutineState };
