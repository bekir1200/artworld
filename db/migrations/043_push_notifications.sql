-- 043: Web push bildirimleri. Okuyucu sitedeki zil düğmesiyle abone olur; kişisel bilgi tutulmaz,
-- yalnız tarayıcının verdiği gönderim adresi ve şifreleme anahtarları saklanır.
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_success_at TIMESTAMPTZ,
  failure_count INTEGER NOT NULL DEFAULT 0
);

-- Gönderilen bildirimlerin geçmişi ve sayaçları.
CREATE TABLE IF NOT EXISTS push_notifications (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  article_id BIGINT REFERENCES articles(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  body TEXT,
  url TEXT NOT NULL,
  image_url TEXT,
  is_test BOOLEAN NOT NULL DEFAULT FALSE,
  is_auto BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL DEFAULT 'sending' CHECK (status IN ('sending', 'done')),
  target_count INTEGER NOT NULL DEFAULT 0,
  sent_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  removed_count INTEGER NOT NULL DEFAULT 0,
  click_count INTEGER NOT NULL DEFAULT 0,
  sent_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS push_notifications_created_idx ON push_notifications (created_at DESC);
CREATE INDEX IF NOT EXISTS push_notifications_article_idx ON push_notifications (article_id) WHERE NOT is_test;

-- Sunucunun gönderim anahtar çifti (VAPID). İlk kullanımda üretilir; ortam değişkeni verilirse o kullanılır.
CREATE TABLE IF NOT EXISTS push_keys (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  public_key TEXT NOT NULL,
  private_key TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
