ALTER TABLE settings ADD COLUMN tenant_id CHAR(36) NULL AFTER user_id;
UPDATE settings s JOIN users u ON u.id = s.user_id SET s.tenant_id = u.tenant_id WHERE s.tenant_id IS NULL;
ALTER TABLE settings MODIFY tenant_id CHAR(36) NOT NULL;
ALTER TABLE settings ADD KEY idx_settings_tenant (tenant_id, user_id);

ALTER TABLE attachments ADD COLUMN tenant_id CHAR(36) NULL AFTER user_id;
UPDATE attachments a JOIN users u ON u.id = a.user_id SET a.tenant_id = u.tenant_id WHERE a.tenant_id IS NULL;
ALTER TABLE attachments MODIFY tenant_id CHAR(36) NOT NULL;
ALTER TABLE attachments ADD COLUMN sha256 CHAR(64) NULL AFTER mime;
UPDATE attachments SET sha256 = SHA2(data, 256) WHERE sha256 IS NULL AND data IS NOT NULL;
ALTER TABLE attachments ADD COLUMN group_message_id CHAR(36) NULL AFTER message_id;
UPDATE attachments a JOIN group_messages gm ON gm.id = a.message_id SET a.group_message_id = gm.id, a.message_id = NULL WHERE a.group_message_id IS NULL;
ALTER TABLE attachments ADD KEY idx_attachments_tenant_user (tenant_id, user_id);
ALTER TABLE attachments ADD KEY idx_attachments_group_message (group_message_id);
ALTER TABLE attachments ADD KEY idx_attachments_ref_global (ref);

ALTER TABLE group_messages ADD COLUMN tenant_id CHAR(36) NULL AFTER group_id;
UPDATE group_messages gm JOIN groups g ON g.id = gm.group_id SET gm.tenant_id = g.tenant_id WHERE gm.tenant_id IS NULL;
ALTER TABLE group_messages MODIFY tenant_id CHAR(36) NOT NULL;
ALTER TABLE group_messages ADD KEY idx_group_messages_tenant (tenant_id, group_id, created_at);

ALTER TABLE memory_save_requests ADD COLUMN tenant_id CHAR(36) NULL AFTER user_id;
UPDATE memory_save_requests msr JOIN users u ON u.id = msr.user_id SET msr.tenant_id = u.tenant_id WHERE msr.tenant_id IS NULL;
ALTER TABLE memory_save_requests MODIFY tenant_id CHAR(36) NOT NULL;
ALTER TABLE memory_save_requests ADD KEY idx_memory_save_tenant (tenant_id, user_id);
