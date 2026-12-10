CREATE TABLE IF NOT EXISTS settings (
  user_id CHAR(36) PRIMARY KEY,
  doc_json LONGTEXT NOT NULL,
  version INT NOT NULL DEFAULT 1,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_settings_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS memory_files (
  user_id CHAR(36) NOT NULL,
  file VARCHAR(255) NOT NULL,
  content LONGTEXT NOT NULL,
  sha256 CHAR(64) NOT NULL,
  version INT NOT NULL DEFAULT 1,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, file),
  KEY idx_memory_user (user_id),
  CONSTRAINT fk_memory_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS modes (
  id CHAR(36) PRIMARY KEY,
  tenant_id CHAR(36) NOT NULL,
  name VARCHAR(255) NOT NULL,
  description TEXT NULL,
  triggers_json LONGTEXT NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_modes_tenant (tenant_id),
  CONSTRAINT fk_modes_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS routines (
  id CHAR(36) PRIMARY KEY,
  user_id CHAR(36) NOT NULL,
  group_id CHAR(36) NULL,
  name VARCHAR(255) NOT NULL,
  interval_ms BIGINT NOT NULL,
  prompt LONGTEXT NOT NULL,
  paused TINYINT(1) NOT NULL DEFAULT 0,
  next_run_at BIGINT NOT NULL,
  conversation_id CHAR(36) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_routines_user (user_id),
  KEY idx_routines_due (paused, next_run_at),
  CONSTRAINT fk_routines_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS routine_runs (
  id CHAR(36) PRIMARY KEY,
  routine_id CHAR(36) NOT NULL,
  scheduled_for BIGINT NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'pending',
  fired_at BIGINT NULL,
  completed_at BIGINT NULL,
  detail TEXT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_routine_slot (routine_id, scheduled_for),
  KEY idx_runs_routine (routine_id, scheduled_for),
  KEY idx_runs_status (status),
  CONSTRAINT fk_runs_routine FOREIGN KEY (routine_id) REFERENCES routines(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
