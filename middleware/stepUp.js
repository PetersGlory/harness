const { isStepUpFresh } = require("../utils/jwt");

function requireStepUp(maxAgeSec = 300) {
  return function stepUpGate(req, res, next) {
    if (!req.auth || req.auth.kind !== "admin") {
      return res.status(401).json({ error: "Admin authentication required" });
    }
    if (!isStepUpFresh(req.auth, maxAgeSec)) {
      return res.status(403).json({
        error: "step_up_required",
        message: "Recent re-verification required",
      });
    }
    return next();
  };
}

module.exports = { requireStepUp };
