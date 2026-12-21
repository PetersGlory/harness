const express = require("express");

const { requireAdmin, tenantScope } = require("../middleware/auth");
const { requireStepUp } = require("../middleware/stepUp");
const readController = require("../controllers/adminControllers/readController");
const writeController = require("../controllers/adminControllers/writeController");

const router = express.Router();

router.use(requireAdmin);

router.get("/tenants", readController.listTenants);
router.get("/tenants/:tenantId/integration/dsh", tenantScope, readController.integrationDsh);

router.get("/tenants/:tenantId/users/export.csv", tenantScope, readController.exportUsers);
router.post(
  "/tenants/:tenantId/users/import",
  tenantScope,
  requireStepUp(),
  writeController.importUsers
);
router.post(
  "/tenants/:tenantId/users/:userId/password",
  tenantScope,
  requireStepUp(),
  writeController.setUserPassword
);
router.post(
  "/tenants/:tenantId/users/:userId/support-login",
  tenantScope,
  requireStepUp(),
  writeController.supportLogin
);
router.get("/tenants/:tenantId/users/:userId", tenantScope, readController.getUser);
router.get("/tenants/:tenantId/users", tenantScope, readController.listUsers);
router.post(
  "/tenants/:tenantId/users",
  tenantScope,
  requireStepUp(),
  writeController.createUser
);

router.get("/tenants/:tenantId/sessions", tenantScope, readController.listSessions);
router.get("/tenants/:tenantId/tasks", tenantScope, readController.listTasks);
router.get("/tenants/:tenantId/groups", tenantScope, readController.listGroups);

router.get("/tenants/:tenantId/modes/usage", tenantScope, readController.modeUsage);
router.get("/tenants/:tenantId/modes", tenantScope, readController.listModes);
router.post(
  "/tenants/:tenantId/modes",
  tenantScope,
  requireStepUp(),
  writeController.createMode
);
router.patch(
  "/tenants/:tenantId/modes/:modeId",
  tenantScope,
  requireStepUp(),
  writeController.updateMode
);
router.delete(
  "/tenants/:tenantId/modes/:modeId",
  tenantScope,
  requireStepUp(),
  writeController.deleteMode
);

router.get("/tenants/:tenantId/devices", tenantScope, readController.listDevices);
router.get("/tenants/:tenantId/policy/effective", tenantScope, readController.effectivePolicy);

router.get("/tenants/:tenantId/policies", tenantScope, writeController.listPolicies);
router.get(
  "/tenants/:tenantId/policies/effective",
  tenantScope,
  readController.effectivePolicy
);
router.get("/tenants/:tenantId/policies/:policyId", tenantScope, writeController.getPolicy);
router.post(
  "/tenants/:tenantId/policies",
  tenantScope,
  requireStepUp(),
  writeController.createPolicy
);
router.post(
  "/tenants/:tenantId/policies/:policyId/publish",
  tenantScope,
  requireStepUp(),
  writeController.publishPolicy
);

router.get("/tenants/:tenantId/enrollment", tenantScope, writeController.listEnrollment);
router.post(
  "/tenants/:tenantId/enrollment",
  tenantScope,
  requireStepUp(),
  writeController.createEnrollment
);
router.post(
  "/tenants/:tenantId/enrollment/:enrollmentId/revoke",
  tenantScope,
  requireStepUp(),
  writeController.revokeEnrollment
);

router.patch(
  "/tenants/:tenantId/users/:userId",
  tenantScope,
  requireStepUp(),
  writeController.updateUser
);

router.post(
  "/tenants/:tenantId/groups",
  tenantScope,
  requireStepUp(),
  writeController.createGroup
);
router.patch(
  "/tenants/:tenantId/groups/:groupId",
  tenantScope,
  requireStepUp(),
  writeController.updateGroup
);

router.post(
  "/tenants/:tenantId/devices/:deviceId/revoke",
  tenantScope,
  requireStepUp(),
  writeController.revokeDevice
);

router.get("/tenants/:tenantId/audit/verify", tenantScope, readController.verifyAudit);
router.get("/tenants/:tenantId/audit/export.csv", tenantScope, readController.exportAudit);
router.get("/tenants/:tenantId/audit", tenantScope, readController.listAudit);

router.get("/tenants/:tenantId/usage/export.csv", tenantScope, readController.exportUsage);
router.get("/tenants/:tenantId/usage/series", tenantScope, readController.usageSeries);
router.get("/tenants/:tenantId/usage", tenantScope, readController.usageSummary);

module.exports = router;
