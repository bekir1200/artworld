-- 034: Ana sayfa manşet yeri yeni düzene göre: 5'li manşet (main), 20'li manşet (featured),
-- otomatik (auto) ya da manşette gösterme (none). Eski düzenin "sağ üst / sağ alt" yerleri 20'li manşete taşınır.
ALTER TABLE articles DROP CONSTRAINT IF EXISTS articles_homepage_slider_slot_check;

UPDATE articles SET homepage_slider_slot = 'featured'
 WHERE homepage_slider_slot IN ('side_top', 'side_bottom');

ALTER TABLE articles ADD CONSTRAINT articles_homepage_slider_slot_check
  CHECK (homepage_slider_slot IN ('auto', 'main', 'featured', 'none'));
