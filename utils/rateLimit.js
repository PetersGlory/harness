function rateLimit({ windowMs = 60000, max = 60, keyGenerator } = {}) {
  const hits = new Map();
  const makeKey =
    keyGenerator ||
    ((req) => `${req.ip}:${req.path}`);

  return function rateLimiter(req, res, next) {
    const key = makeKey(req);
    const now = Date.now();
    const entry = hits.get(key);

    if (!entry || now > entry.resetAt) {
      hits.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }

    entry.count += 1;
    if (entry.count > max) {
      const retryAfter = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      res.set("Retry-After", String(retryAfter));
      return res.status(429).json({ error: "Too many requests" });
    }

    return next();
  };
}

function emailKey(req) {
  const email = req.body && typeof req.body.email === "string" ? req.body.email.trim().toLowerCase() : "";
  return `email:${req.path}:${email || "anonymous"}`;
}

module.exports = { rateLimit, emailKey };
