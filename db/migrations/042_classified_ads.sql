-- 042: Seri ilanlar (gazetedeki küçük ilanlar). İlanları yalnız yönetim panelinden ekip girer.
CREATE TABLE IF NOT EXISTS classified_ads (
  id SERIAL PRIMARY KEY,
  category TEXT NOT NULL CHECK (category IN ('emlak', 'vasita', 'is', 'satilik', 'hizmet', 'kayip', 'cesitli')),
  title TEXT NOT NULL,
  body TEXT,
  phone TEXT,
  price TEXT,
  location TEXT,
  photo_media_id BIGINT REFERENCES media_assets(id) ON DELETE SET NULL,
  is_featured BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'archived')),
  starts_at TIMESTAMPTZ,
  ends_at TIMESTAMPTZ,
  created_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS classified_ads_public_idx ON classified_ads (status, category, is_featured DESC, created_at DESC);
