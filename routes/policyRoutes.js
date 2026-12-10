const express = require("express");

const { requireUser } = require("../middleware/auth");
const controller = require("../controllers/userControllers/agentController");

const router = express.Router();

router.get("/effective", requireUser, controller.effectivePolicy);

module.exports = router;
