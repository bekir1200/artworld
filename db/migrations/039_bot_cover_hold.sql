-- 039: Bot haberleri görselsiz yayına girmez. Görseli bulunamayan haber taslakta bekletilir
-- (awaiting_cover), bot sonraki çalışmalarda görsel bulunca haberi kendisi yayına alır.
ALTER TABLE articles ADD COLUMN IF NOT EXISTS awaiting_cover BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS articles_awaiting_cover_idx ON articles (source_name) WHERE awaiting_cover;

-- Şu an yayında olan görselsiz bot haberleri yayından çekilip görsel beklemeye alınır.
WITH held AS (
  UPDATE articles a
     SET status = 'draft', awaiting_cover = TRUE, updated_at = NOW()
   WHERE a.status = 'published' AND a.cover_media_id IS NULL AND a.source_url IS NOT NULL
     AND EXISTS (SELECT 1 FROM content_bots b WHERE b.agency_name = a.source_name)
  RETURNING a.id
)
INSERT INTO article_workflow_events (article_id, from_status, to_status, note)
SELECT id, 'published', 'draft', 'Görseli olmadığı için yayından çekildi; görsel bulununca otomatik yayınlanacak'
  FROM held;
