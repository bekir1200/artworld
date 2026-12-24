-- 044: Açık oturumların hangi cihazdan açıldığı (yönetici "Açık oturumlar" listesinde görür).
ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS ip_address TEXT;
ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS user_agent TEXT;
CREATE INDEX IF NOT EXISTS user_sessions_user_idx ON user_sessions (user_id);
