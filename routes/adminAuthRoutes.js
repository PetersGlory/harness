const express = require("express");
const controller = require("../controllers/adminControllers/authController");
const { rateLimit } = require("../utils/rateLimit");

const router = express.Router();

router.use(rateLimit({ max: Number(process.env.AUTH_RATE_LIMIT || 60) }));

router.post("/login", controller.login);
router.post("/refresh", controller.refresh);
router.post("/logout", controller.logout);
router.post("/step-up", controller.stepUp);

module.exports = router;
