const express = require("express");

const router = express.Router();

router.get("/health", (req, res) => {
  res.json({ status: "Healthy", message: "Server is running smoothly" });
});

router.get("/healthz", (req, res) => {
  res.json({ status: "ok" });
});

module.exports = router;
