-- 041: Programcıların kendi sayfası (/program/<slug>) ve videoların programa bağlanması.
-- Yüklenen video dosyaları kendi sunucumuzda diske de yazılabilir (VIDEO_STORAGE_DIR); hangisinde durduğu "storage" sütununda.

ALTER TABLE program_hosts ADD COLUMN IF NOT EXISTS slug TEXT;
ALTER TABLE program_hosts ADD COLUMN IF NOT EXISTS description TEXT;

-- Mevcut programlara program adından adres üretilir; aynı ad varsa sonuna kimlik eklenir.
WITH base AS (
  SELECT id,
         COALESCE(NULLIF(btrim(regexp_replace(lower(translate(program_title, 'çğıöşüÇĞİIÖŞÜâÂîÎûÛ', 'cgiosucgiiosuaaiiuu')),
                                              '[^a-z0-9]+', '-', 'g'), '-'), ''), 'program') AS s
    FROM program_hosts
   WHERE slug IS NULL
), ranked AS (
  SELECT id, s, row_number() OVER (PARTITION BY s ORDER BY id) AS n FROM base
)
UPDATE program_hosts p
   SET slug = CASE WHEN r.n = 1 AND NOT EXISTS (SELECT 1 FROM program_hosts o WHERE o.slug = r.s) THEN r.s ELSE r.s || '-' || p.id END
  FROM ranked r
 WHERE r.id = p.id;

CREATE UNIQUE INDEX IF NOT EXISTS program_hosts_slug_key ON program_hosts (slug);

ALTER TABLE videos ADD COLUMN IF NOT EXISTS program_host_id INT REFERENCES program_hosts(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS videos_program_idx ON videos (program_host_id, status, created_at DESC);

ALTER TABLE video_files ADD COLUMN IF NOT EXISTS storage TEXT NOT NULL DEFAULT 'db';
