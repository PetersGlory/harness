const connections = new Map();

function add(ctx) {
  if (!connections.has(ctx.userId)) connections.set(ctx.userId, new Set());
  connections.get(ctx.userId).add(ctx);
}

function remove(ctx) {
  const set = connections.get(ctx.userId);
  if (!set) return;
  set.delete(ctx);
  if (set.size === 0) connections.delete(ctx.userId);
}

function forUser(userId) {
  return connections.get(userId) || new Set();
}

module.exports = { add, remove, forUser };
