-- 035: Köşe yazarı profilleri (fotoğraflı) ve ana sayfa programcı paneli.

CREATE TABLE IF NOT EXISTS columnists (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  title TEXT,
  bio TEXT,
  photo_media_id BIGINT REFERENCES media_assets(id) ON DELETE SET NULL,
  sort_order INT NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS columnists_name_key ON columnists (lower(name));

-- Makale yazarı profile bağlanır; profil silinirse makale yazar adıyla kalır.
ALTER TABLE columns ADD COLUMN IF NOT EXISTS columnist_id INT REFERENCES columnists(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS columns_columnist_idx ON columns (columnist_id, status);

-- Mevcut makalelerin yazar adlarından profiller oluşturulur ve makaleler bağlanır.
INSERT INTO columnists (name)
SELECT DISTINCT ON (lower(btrim(author_name))) btrim(author_name)
  FROM columns
 WHERE btrim(author_name) <> ''
ON CONFLICT DO NOTHING;

UPDATE columns c
   SET columnist_id = cs.id
  FROM columnists cs
 WHERE c.columnist_id IS NULL AND lower(btrim(c.author_name)) = lower(cs.name);

-- Ana sayfada 5'li manşetin altındaki programcı paneli.
CREATE TABLE IF NOT EXISTS program_hosts (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  program_title TEXT NOT NULL,
  schedule_text TEXT,
  link_url TEXT,
  photo_media_id BIGINT REFERENCES media_assets(id) ON DELETE SET NULL,
  sort_order INT NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS program_hosts_active_idx ON program_hosts (is_active, sort_order, id);
