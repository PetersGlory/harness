const express = require("express");
const controller = require("../controllers/userControllers/authController");
const { rateLimit, emailKey } = require("../utils/rateLimit");

const router = express.Router();

const ipLimiter = rateLimit({ max: Number(process.env.AUTH_RATE_LIMIT || 60) });
const emailLimiter = rateLimit({
  max: Number(process.env.AUTH_EMAIL_RATE_LIMIT || 10),
  keyGenerator: emailKey,
});

router.use(ipLimiter);

router.post("/login", emailLimiter, controller.login);
router.post("/authorize", emailLimiter, controller.authorize);
router.post("/token", controller.token);
router.post("/refresh", controller.refresh);
router.post("/logout", controller.logout);
router.post("/forgot-password", emailLimiter, controller.forgotPassword);
router.post("/reset-password", controller.resetPassword);

module.exports = router;
