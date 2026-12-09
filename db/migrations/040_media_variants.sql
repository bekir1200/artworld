-- 040: Görsellerin küçültülmüş WebP kopyaları (/media/<anahtar>?w=320 gibi). İlk istekte üretilip saklanır.
CREATE TABLE IF NOT EXISTS media_variants (
  media_id BIGINT NOT NULL REFERENCES media_assets(id) ON DELETE CASCADE,
  width INTEGER NOT NULL,
  mime_type TEXT NOT NULL,
  content BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (media_id, width)
);
