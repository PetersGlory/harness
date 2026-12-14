ALTER TABLE memory_files ADD COLUMN tenant_id CHAR(36) NULL;
UPDATE memory_files mf JOIN users u ON u.id = mf.user_id SET mf.tenant_id = u.tenant_id WHERE mf.tenant_id IS NULL;
ALTER TABLE memory_files MODIFY tenant_id CHAR(36) NOT NULL;
ALTER TABLE memory_files ADD KEY idx_memory_tenant (tenant_id, user_id);

CREATE TABLE IF NOT EXISTS memory_save_requests (
  user_id CHAR(36) NOT NULL,
  request_id VARCHAR(128) NOT NULL,
  file VARCHAR(255) NOT NULL,
  sha256 CHAR(64) NOT NULL,
  version INT NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, request_id),
  CONSTRAINT fk_memory_save_req_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS analyser_runs (
  id CHAR(36) PRIMARY KEY,
  user_id CHAR(36) NOT NULL,
  tenant_id CHAR(36) NOT NULL,
  title VARCHAR(255) NOT NULL DEFAULT '',
  status VARCHAR(16) NOT NULL DEFAULT 'queued',
  idempotency_key VARCHAR(128) NULL,
  total_documents INT NOT NULL DEFAULT 0,
  completed_documents INT NOT NULL DEFAULT 0,
  error_code VARCHAR(64) NULL,
  error_message TEXT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_analyser_idem (user_id, idempotency_key),
  KEY idx_analyser_user (user_id, created_at),
  CONSTRAINT fk_analyser_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS analyser_run_columns (
  run_id CHAR(36) NOT NULL,
  column_id VARCHAR(128) NOT NULL,
  label VARCHAR(512) NOT NULL,
  format VARCHAR(16) NOT NULL,
  position INT NOT NULL,
  PRIMARY KEY (run_id, column_id),
  CONSTRAINT fk_analyser_col_run FOREIGN KEY (run_id) REFERENCES analyser_runs(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS analyser_run_documents (
  run_id CHAR(36) NOT NULL,
  document_id VARCHAR(255) NOT NULL,
  position INT NOT NULL,
  PRIMARY KEY (run_id, document_id),
  CONSTRAINT fk_analyser_doc_run FOREIGN KEY (run_id) REFERENCES analyser_runs(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS analyser_run_cells (
  run_id CHAR(36) NOT NULL,
  document_id VARCHAR(255) NOT NULL,
  column_id VARCHAR(128) NOT NULL,
  value LONGTEXT NOT NULL,
  PRIMARY KEY (run_id, document_id, column_id),
  CONSTRAINT fk_analyser_cell_run FOREIGN KEY (run_id) REFERENCES analyser_runs(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
