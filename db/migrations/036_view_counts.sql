-- 036: Köşe yazıları ve videolar için görüntülenme sayacı (haberlerdeki views_count ile aynı mantık).
ALTER TABLE columns ADD COLUMN IF NOT EXISTS views_count BIGINT NOT NULL DEFAULT 0 CHECK (views_count >= 0);
ALTER TABLE videos ADD COLUMN IF NOT EXISTS views_count BIGINT NOT NULL DEFAULT 0 CHECK (views_count >= 0);
