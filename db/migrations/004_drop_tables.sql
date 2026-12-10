CREATE TABLE IF NOT EXISTS groups (
  id CHAR(36) PRIMARY KEY,
  tenant_id CHAR(36) NOT NULL,
  name VARCHAR(255) NOT NULL,
  host_user_id CHAR(36) NULL,
  agent_muted TINYINT(1) NOT NULL DEFAULT 0,
  member_policy VARCHAR(32) NOT NULL DEFAULT 'invite',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_groups_tenant (tenant_id),
  CONSTRAINT fk_groups_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS group_members (
  group_id CHAR(36) NOT NULL,
  user_id CHAR(36) NOT NULL,
  role VARCHAR(16) NOT NULL DEFAULT 'member',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (group_id, user_id),
  KEY idx_group_members_user (user_id),
  CONSTRAINT fk_group_members_group FOREIGN KEY (group_id) REFERENCES groups(id) ON DELETE CASCADE,
  CONSTRAINT fk_group_members_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS group_messages (
  id CHAR(36) PRIMARY KEY,
  group_id CHAR(36) NOT NULL,
  sender_id CHAR(36) NULL,
  role VARCHAR(16) NOT NULL DEFAULT 'user',
  text LONGTEXT NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_group_messages_group (group_id, created_at),
  CONSTRAINT fk_group_messages_group FOREIGN KEY (group_id) REFERENCES groups(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS enrollment_tokens (
  id CHAR(36) PRIMARY KEY,
  tenant_id CHAR(36) NOT NULL,
  token_hash CHAR(64) NOT NULL,
  created_by CHAR(36) NULL,
  expires_at DATETIME NULL,
  used_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_enrollment_hash (token_hash),
  KEY idx_enrollment_tenant (tenant_id),
  CONSTRAINT fk_enrollment_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS policies (
  id CHAR(36) PRIMARY KEY,
  tenant_id CHAR(36) NOT NULL,
  version INT NOT NULL,
  document_json LONGTEXT NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'draft',
  created_by CHAR(36) NULL,
  published_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_policy_version (tenant_id, version),
  KEY idx_policy_status (tenant_id, status),
  CONSTRAINT fk_policies_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS sessions (
  id CHAR(36) PRIMARY KEY,
  user_id CHAR(36) NOT NULL,
  kind VARCHAR(16) NOT NULL,
  device_id CHAR(36) NULL,
  refresh_id CHAR(36) NULL,
  ip VARCHAR(64) NULL,
  user_agent VARCHAR(255) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen DATETIME NULL,
  revoked_at DATETIME NULL,
  KEY idx_sessions_user (user_id, created_at),
  KEY idx_sessions_refresh (refresh_id),
  CONSTRAINT fk_sessions_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS tasks (
  id CHAR(36) PRIMARY KEY,
  user_id CHAR(36) NOT NULL,
  conversation_id CHAR(36) NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'planning',
  title VARCHAR(255) NOT NULL DEFAULT '',
  detail TEXT NULL,
  mode VARCHAR(16) NOT NULL DEFAULT 'act',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_tasks_user (user_id, created_at),
  KEY idx_tasks_status (status),
  CONSTRAINT fk_tasks_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS approvals (
  id CHAR(36) PRIMARY KEY,
  task_id CHAR(36) NOT NULL,
  tool VARCHAR(128) NOT NULL,
  summary TEXT NULL,
  risk VARCHAR(16) NOT NULL DEFAULT 'medium',
  params_json LONGTEXT NOT NULL,
  requires_local_confirm TINYINT(1) NOT NULL DEFAULT 0,
  expires_at BIGINT NOT NULL,
  decision VARCHAR(24) NULL,
  decided_at BIGINT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_approvals_task (task_id),
  KEY idx_approvals_decision (decision),
  CONSTRAINT fk_approvals_task FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS usage_events (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id CHAR(36) NOT NULL,
  kind VARCHAR(32) NOT NULL,
  amount BIGINT NOT NULL DEFAULT 0,
  period VARCHAR(16) NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_usage_period (user_id, kind, period),
  KEY idx_usage_user_period (user_id, period),
  CONSTRAINT fk_usage_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS attachments (
  id CHAR(36) PRIMARY KEY,
  user_id CHAR(36) NOT NULL,
  message_id CHAR(36) NULL,
  name VARCHAR(255) NOT NULL,
  mime VARCHAR(128) NULL,
  size BIGINT NOT NULL DEFAULT 0,
  storage_key VARCHAR(512) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_attachments_user (user_id),
  KEY idx_attachments_message (message_id),
  CONSTRAINT fk_attachments_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

ALTER TABLE devices ADD COLUMN device_key VARCHAR(255) NULL;
ALTER TABLE devices ADD KEY idx_devices_key (user_id, device_key);
