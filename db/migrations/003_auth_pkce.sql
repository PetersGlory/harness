ALTER TABLE auth_codes ADD COLUMN code_challenge VARCHAR(128) NULL;
ALTER TABLE auth_codes ADD COLUMN code_challenge_method VARCHAR(8) NULL;
