const fs = require('node:fs');
const path = require('node:path');
const pool = require('../db/pool');
const { isAuthenticated } = require('./api');

const mediaDir = path.join(__dirname, '..', 'storage', 'media');
const mimeTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

// Küçültülmüş kopyalar: /media/<anahtar>?w=320. Yalnız bu genişlikler üretilir (rastgele genişlikle depo şişirilmesin).
const VARIANT_WIDTHS = new Set([160, 320, 480, 640, 960, 1280]);
const pendingVariants = new Map();
let sharpModule;
function loadSharp() {
  if (sharpModule === undefined) {
    try { sharpModule = require('sharp'); } catch { sharpModule = null; }
  }
  return sharpModule;
}

async function readOriginal(media) {
  if (Buffer.isBuffer(media.content)) return media.content;
  return fs.promises.readFile(path.join(mediaDir, media.storage_key));
}

// Kopya veritabanında yoksa üretilip yazılır; aynı anda gelen istekler tek üretimi bekler.
async function getVariant(media, width) {
  const cached = await pool.query('SELECT mime_type, content FROM media_variants WHERE media_id = $1 AND width = $2', [media.id, width]);
  if (cached.rowCount) return cached.rows[0];
  const key = `${media.id}:${width}`;
  if (!pendingVariants.has(key)) {
    pendingVariants.set(key, (async () => {
      const sharp = loadSharp();
      if (!sharp) return null;
      const original = await readOriginal(media);
      const content = await sharp(original, { limitInputPixels: 40_000_000 })
        .rotate()
        .resize({ width, withoutEnlargement: true })
        .webp({ quality: 72, effort: 4 })
        .toBuffer();
      // Küçültme daha büyük dosya verdiyse (zaten küçük/sıkıştırılmış görsel) orijinal kullanılır.
      if (content.length >= original.length) return null;
      await pool.query(
        `INSERT INTO media_variants (media_id, width, mime_type, content) VALUES ($1, $2, 'image/webp', $3)
         ON CONFLICT (media_id, width) DO NOTHING`, [media.id, width, content]);
      return { mime_type: 'image/webp', content };
    })().finally(() => pendingVariants.delete(key)));
  }
  return pendingVariants.get(key);
}

async function serveMedia(req, res, pathname, searchParams) {
  if (!pathname.startsWith('/media/')) return false;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD', 'Cache-Control': 'no-store' });
    res.end();
    return true;
  }

  const match = pathname.match(/^\/media\/([a-f0-9]{40}\.(?:png|jpg|webp|gif))$/);
  if (!match) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end('Görsel bulunamadı.');
    return true;
  }

  const { rows } = await pool.query(
    `SELECT m.id, m.width, m.storage_key, m.mime_type, m.byte_size, m.content,
            (EXISTS (SELECT 1 FROM articles a WHERE a.cover_media_id = m.id AND a.status = 'published' AND a.published_at <= NOW())
             OR EXISTS (SELECT 1 FROM ad_creatives cr JOIN ad_campaigns c ON c.id = cr.campaign_id
                         WHERE cr.media_id = m.id AND cr.status = 'approved' AND c.status = 'active')
             -- Vizyondaki film afişleri (TMDB'den indirilip veritabanına yazılan).
             OR EXISTS (SELECT 1 FROM movies mv WHERE mv.poster_url = '/media/' || m.storage_key AND mv.status = 'published')
             -- Köşe yazarı ve programcı fotoğrafları (ana sayfa, yazarlar sayfası).
             OR EXISTS (SELECT 1 FROM columnists cs WHERE cs.photo_media_id = m.id AND cs.is_active)
             -- Yayındaki video ya da haberde kullanılan yüklenmiş videonun küçük resmi.
             OR EXISTS (SELECT 1 FROM video_files vf WHERE vf.poster_media_id = m.id AND (
                          EXISTS (SELECT 1 FROM videos v WHERE v.video_file_id = vf.id AND v.status = 'published')
                          OR EXISTS (SELECT 1 FROM articles a WHERE a.video_file_id = vf.id AND a.status = 'published' AND a.published_at <= NOW())))
             -- Yayındaki haberin metnine eklenmiş görseller.
             OR EXISTS (SELECT 1 FROM article_body_media abm JOIN articles a ON a.id = abm.article_id
                         WHERE abm.media_id = m.id AND a.status = 'published' AND a.published_at <= NOW())
             OR EXISTS (SELECT 1 FROM program_hosts ph WHERE ph.photo_media_id = m.id AND ph.is_active)
             -- Yayındaki seri ilan fotoğrafları.
             OR EXISTS (SELECT 1 FROM classified_ads ca WHERE ca.photo_media_id = m.id AND ca.status = 'published')
             -- Site ayarlarında kullanılan görseller (Site kimliğindeki logo vb.).
             OR EXISTS (SELECT 1 FROM site_settings ss WHERE ss.setting_value = '/media/' || m.storage_key)) AS is_public
       FROM media_assets m WHERE m.storage_key = $1`, [match[1]]
  );
  const media = rows[0];
  if (!media || !mimeTypes.has(media.mime_type)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end('Görsel bulunamadı.');
    return true;
  }
  if (!media.is_public && !await isAuthenticated(req)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end('Görsel bulunamadı.');
    return true;
  }

  const filePath = path.join(mediaDir, media.storage_key);
  const cacheControl = media.is_public ? 'public, max-age=31536000, immutable' : 'private, no-store';

  const width = Number(searchParams?.get('w'));
  if (VARIANT_WIDTHS.has(width) && media.mime_type !== 'image/gif' && !(Number(media.width) > 0 && width >= Number(media.width))) {
    let variant = null;
    try { variant = await getVariant(media, width); }
    catch (error) { console.error('[media] küçültülmüş görsel üretilemedi:', media.storage_key, error.message); }
    if (variant) {
      res.writeHead(200, {
        'Content-Type': variant.mime_type,
        'Content-Length': variant.content.length,
        'Cache-Control': cacheControl,
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Cross-Origin-Resource-Policy': 'same-site'
      });
      res.end(req.method === 'HEAD' ? undefined : variant.content);
      return true;
    }
  }
  // Yeni yüklenen görseller veritabanında (content); eski görseller disk klasöründe durur.
  const inDatabase = Buffer.isBuffer(media.content);
  if (!inDatabase) {
    try { await fs.promises.access(filePath); }
    catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('Görsel bulunamadı.');
      return true;
    }
  }
  res.writeHead(200, {
    'Content-Type': media.mime_type,
    'Content-Length': media.byte_size,
    'Cache-Control': cacheControl,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cross-Origin-Resource-Policy': 'same-site'
  });
  if (req.method === 'HEAD') {
    res.end();
    return true;
  }
  if (inDatabase) {
    res.end(media.content);
    return true;
  }
  const stream = fs.createReadStream(filePath);
  stream.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('Görsel bulunamadı.');
    } else res.destroy();
  });
  stream.pipe(res);
  return true;
}

module.exports = { serveMedia };
