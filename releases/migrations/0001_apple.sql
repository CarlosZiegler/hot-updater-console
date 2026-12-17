CREATE TABLE apple_release (
  project_id TEXT PRIMARY KEY NOT NULL,
  checked_at INTEGER NOT NULL,
  summary TEXT NOT NULL CHECK (json_valid(summary) AND length(summary) <= 1024)
);
