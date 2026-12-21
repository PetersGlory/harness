ALTER TABLE attachments ADD COLUMN ref VARCHAR(128) NULL;
ALTER TABLE attachments ADD COLUMN data LONGBLOB NULL;
ALTER TABLE attachments ADD UNIQUE KEY uq_attachments_ref (user_id, ref);
