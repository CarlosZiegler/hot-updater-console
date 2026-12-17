ALTER TABLE push_devices ADD COLUMN subject_hash TEXT;
ALTER TABLE push_devices ADD COLUMN token_hash TEXT;
CREATE INDEX push_user_devices ON push_devices(app_id,subject_hash);
CREATE UNIQUE INDEX push_token_unique ON push_devices(app_id,token_hash) WHERE token_hash IS NOT NULL;
