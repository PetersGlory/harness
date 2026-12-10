const express = require("express");

const { requireAdmin, tenantScope } = require("../middleware/auth");
const readController = require("../controllers/adminControllers/readController");

const router = express.Router();

router.use(requireAdmin);

router.get("/tenants", readController.listTenants);
router.get("/tenants/:tenantId/integration/dsh", tenantScope, readController.integrationDsh);

router.get("/tenants/:tenantId/users/export.csv", tenantScope, readController.exportUsers);
router.get("/tenants/:tenantId/users/:userId", tenantScope, readController.getUser);
router.get("/tenants/:tenantId/users", tenantScope, readController.listUsers);

router.get("/tenants/:tenantId/sessions", tenantScope, readController.listSessions);
router.get("/tenants/:tenantId/tasks", tenantScope, readController.listTasks);
router.get("/tenants/:tenantId/groups", tenantScope, readController.listGroups);

router.get("/tenants/:tenantId/modes/usage", tenantScope, readController.modeUsage);
router.get("/tenants/:tenantId/modes", tenantScope, readController.listModes);

router.get("/tenants/:tenantId/devices", tenantScope, readController.listDevices);
router.get("/tenants/:tenantId/policy/effective", tenantScope, readController.effectivePolicy);

router.get("/tenants/:tenantId/audit/verify", tenantScope, readController.verifyAudit);
router.get("/tenants/:tenantId/audit/export.csv", tenantScope, readController.exportAudit);
router.get("/tenants/:tenantId/audit", tenantScope, readController.listAudit);

router.get("/tenants/:tenantId/usage/export.csv", tenantScope, readController.exportUsage);
router.get("/tenants/:tenantId/usage/series", tenantScope, readController.usageSeries);
router.get("/tenants/:tenantId/usage", tenantScope, readController.usageSummary);

module.exports = router;
