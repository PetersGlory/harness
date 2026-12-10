ALTER TABLE audit_log ADD COLUMN prev_hash CHAR(64) NULL;
ALTER TABLE audit_log ADD COLUMN hash CHAR(64) NULL;
ALTER TABLE audit_log ADD KEY idx_audit_tenant_id (tenant_id, id);
