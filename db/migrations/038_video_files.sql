-- 038: Yüklenen video dosyaları (YouTube bağlantısı olmadan). Vercel tek istekte/cevapta ~4,5 MB'tan fazlasını
-- taşımadığı için dosya 3 MB'lık parçalar halinde yüklenir, saklanır ve izlenirken parça parça sunulur.
-- Test ortamı için: dosyalar veritabanında durur; kalıcı yayında nesne deposuna (Blob/R2) taşınabilir.
CREATE TABLE IF NOT EXISTS video_files (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  storage_key TEXT NOT NULL UNIQUE,
  original_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  byte_size BIGINT NOT NULL CHECK (byte_size > 0),
  chunk_size INT NOT NULL CHECK (chunk_size > 0),
  chunk_count INT NOT NULL CHECK (chunk_count > 0),
  is_complete BOOLEAN NOT NULL DEFAULT FALSE,
  -- Tarayıcının yükleme sırasında videodan aldığı kare; listelerde küçük resim olarak kullanılır.
  poster_media_id BIGINT REFERENCES media_assets(id) ON DELETE SET NULL,
  uploaded_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS video_file_chunks (
  file_id BIGINT NOT NULL REFERENCES video_files(id) ON DELETE CASCADE,
  chunk_index INT NOT NULL CHECK (chunk_index >= 0),
  data BYTEA NOT NULL,
  PRIMARY KEY (file_id, chunk_index)
);

ALTER TABLE videos ADD COLUMN IF NOT EXISTS video_file_id BIGINT REFERENCES video_files(id) ON DELETE SET NULL;
ALTER TABLE articles ADD COLUMN IF NOT EXISTS video_file_id BIGINT REFERENCES video_files(id) ON DELETE SET NULL;
