CREATE TABLE IF NOT EXISTS console_second_factor (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  id TEXT NOT NULL UNIQUE,
  encrypted_seed TEXT NOT NULL,
  recovery_hashes TEXT NOT NULL,
  setup_session TEXT,
  setup_until INTEGER NOT NULL,
  last_step INTEGER NOT NULL DEFAULT -1,
  window_start INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  revision TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS console_second_factor_session (
  session_id TEXT PRIMARY KEY NOT NULL REFERENCES session(id) ON DELETE CASCADE,
  factor_id TEXT NOT NULL REFERENCES console_second_factor(id) ON DELETE CASCADE,
  recovery_until INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS console_factor_sessions ON console_second_factor_session(factor_id);
