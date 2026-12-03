const express = require("express");
const controller = require("../controllers/userControllers/authController");
const { rateLimit } = require("../utils/rateLimit");

const router = express.Router();

router.use(rateLimit({ max: Number(process.env.AUTH_RATE_LIMIT || 60) }));

router.post("/authorize", controller.authorize);
router.post("/token", controller.token);
router.post("/refresh", controller.refresh);
router.post("/logout", controller.logout);
router.post("/forgot-password", controller.forgotPassword);
router.post("/reset-password", controller.resetPassword);

module.exports = router;
