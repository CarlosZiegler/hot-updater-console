CREATE TABLE IF NOT EXISTS managed_ci_run (
  activity_id TEXT PRIMARY KEY NOT NULL REFERENCES managed_activity(id) ON DELETE CASCADE,
  duration_seconds INTEGER NOT NULL CHECK(duration_seconds >= 0),
  cache_hits INTEGER,
  cache_tasks INTEGER,
  CHECK((cache_hits IS NULL AND cache_tasks IS NULL) OR
        (cache_hits IS NOT NULL AND cache_tasks IS NOT NULL AND cache_hits BETWEEN 0 AND cache_tasks))
);
