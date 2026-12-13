const express = require("express");

const { requireUser } = require("../middleware/auth");
const controller = require("../controllers/userControllers/agentController");

const router = express.Router();

router.use(requireUser);

router.post("/tasks", controller.createTask);
router.get("/tasks/:taskId", controller.getTask);
router.post("/tasks/:taskId/cancel", controller.cancelTask);
router.get("/conversations/:conversationId/messages", controller.listMessages);
router.post("/approvals/:approvalId", controller.decideApproval);
router.get("/usage", controller.getUsage);

module.exports = router;
