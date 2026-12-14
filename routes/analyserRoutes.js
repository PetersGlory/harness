const express = require("express");

const { requireUser } = require("../middleware/auth");
const controller = require("../controllers/userControllers/analyserController");

const router = express.Router();

router.use(requireUser);

router.post("/runs", controller.createRun);
router.get("/runs/:runId", controller.getRun);
router.post("/runs/:runId/export.xlsx", controller.exportRun);

module.exports = router;
