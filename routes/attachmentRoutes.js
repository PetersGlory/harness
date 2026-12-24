const express = require("express");
const attachmentModel = require("../models/attachmentModel");
const { requireUser } = require("../middleware/auth");

const router = express.Router();

router.get("/:ref", requireUser, async (req, res) => {
  try {
    const ref = req.params.ref;
    if (!ref || ref.length > 128) {
      return res.status(400).json({ error: "Invalid attachment reference" });
    }
    const row = await attachmentModel.findDownloadable(
      req.auth.tenantId,
      req.auth.sub,
      ref
    );
    if (!row || !row.data) {
      return res.status(404).json({ error: "Attachment not found" });
    }
    const bytes = Buffer.isBuffer(row.data) ? row.data : Buffer.from(row.data);
    const asciiName = String(row.name || "attachment")
      .replace(/[^\x20-\x7e]/g, "_")
      .replace(/["\\]/g, "_");
    const encodedName = encodeURIComponent(String(row.name || "attachment"));
    res.setHeader("Content-Type", row.mime || "application/octet-stream");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${asciiName}"; filename*=UTF-8''${encodedName}`
    );
    res.setHeader("Content-Length", bytes.length);
    return res.end(bytes);
  } catch (err) {
    console.error("attachment download failed", err.message);
    return res.status(500).json({ error: "Internal error" });
  }
});

module.exports = router;
