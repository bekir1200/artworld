-- 037: Haber metnine eklenen görseller ([görsel:...] satırları). Haber yayındaysa bu görseller herkese açılır.
CREATE TABLE IF NOT EXISTS article_body_media (
  article_id BIGINT NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
  media_id BIGINT NOT NULL REFERENCES media_assets(id) ON DELETE CASCADE,
  PRIMARY KEY (article_id, media_id)
);
CREATE INDEX IF NOT EXISTS article_body_media_media_idx ON article_body_media (media_id);
