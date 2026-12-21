ALTER TABLE group_messages ADD COLUMN client_msg_id VARCHAR(128) NULL;
ALTER TABLE group_messages ADD UNIQUE KEY uq_group_messages_client (group_id, client_msg_id);
