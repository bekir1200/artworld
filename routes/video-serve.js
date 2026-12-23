'use strict';
/* Yüklenen video dosyalarını sunar: GET /video-dosya/<anahtar>. Vercel bir cevapta ~4,5 MB'tan fazlasını
   taşımadığı için her cevap en fazla bir parça (3 MB) döner; tarayıcının video oynatıcısı Range istekleriyle
   kalanını kendisi ister. Herkese açık: yayındaki video ya da haberde kullanılan dosya. Panele giriş yapmış
   kullanıcı yayında olmayanı da (önizleme için) izleyebilir. */

const fs = require('node:fs');
const pool = require('../db/pool');

const KEY = /^\/video-dosya\/([a-f0-9]{40}\.(?:mp4|webm|mov))$/;

function plain(res, status, text, extra = {}) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...extra });
  res.end(text);
}

// "bytes=a-b" / "bytes=a-" / "bytes=-n" → { start, end } (dahil). Geçersizse null.
function parseRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
  if (!match || (!match[1] && !match[2])) return null;
  let start;
  let end;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!suffix) return null;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  }
  if (!Number.isSafeInteger(start) || start >= size || end < start) return null;
  return { start, end };
}

async function serveVideoFile(req, res, pathname, isAuthenticated) {
  const match = KEY.exec(pathname);
  if (!match) return false;
  if (req.method !== 'GET' && req.method !== 'HEAD') { plain(res, 405, 'Bu istek yöntemi desteklenmiyor.', { Allow: 'GET, HEAD' }); return true; }

  const { rows } = await pool.query(
    `SELECT f.id, f.mime_type, f.byte_size, f.chunk_size, f.storage, f.storage_key,
            (EXISTS (SELECT 1 FROM videos v WHERE v.video_file_id = f.id AND v.status = 'published')
             OR EXISTS (SELECT 1 FROM articles a WHERE a.video_file_id = f.id AND a.status = 'published' AND a.published_at <= NOW())) AS is_public
       FROM video_files f
      WHERE f.storage_key = $1 AND f.is_complete`,
    [match[1]]
  );
  const file = rows[0];
  if (!file || (!file.is_public && !(await isAuthenticated(req)))) { plain(res, 404, 'Video bulunamadı.'); return true; }

  const size = Number(file.byte_size);
  const chunkSize = Number(file.chunk_size);
  const headers = {
    'Content-Type': file.mime_type,
    'Accept-Ranges': 'bytes',
    'Cache-Control': file.is_public ? 'public, max-age=86400' : 'private, no-store',
    'X-Content-Type-Options': 'nosniff'
  };

  // Diskteki dosya (kendi sunucumuz): istenen aralık doğrudan dosyadan akıtılır, parça sınırı yok.
  if (file.storage === 'disk') {
    const { diskPath } = require('./video-files');
    let filePath;
    try { filePath = diskPath(file.storage_key); await fs.promises.access(filePath); } catch { plain(res, 404, 'Video bulunamadı.'); return true; }
    const range = req.headers.range ? parseRange(req.headers.range, size) : null;
    if (req.headers.range && !range) { plain(res, 416, 'İstenen aralık geçersiz.', { 'Content-Range': `bytes */${size}` }); return true; }
    const from = range ? range.start : 0;
    const to = range ? range.end : size - 1;
    if (range) headers['Content-Range'] = `bytes ${from}-${to}/${size}`;
    headers['Content-Length'] = String(to - from + 1);
    res.writeHead(range ? 206 : 200, headers);
    if (req.method === 'HEAD') { res.end(); return true; }
    const stream = fs.createReadStream(filePath, { start: from, end: to });
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
    return true;
  }

  // Range gelmezse de baştan bir parça dönülür (tam dosya Vercel cevap sınırını aşar).
  const requested = req.headers.range ? parseRange(req.headers.range, size) : { start: 0, end: size - 1 };
  if (!requested) { plain(res, 416, 'İstenen aralık geçersiz.', { 'Content-Range': `bytes */${size}` }); return true; }
  const start = requested.start;
  // Tek cevapta en fazla bir parça: istenen başlangıcın düştüğü parçanın sonuna kadar.
  const end = Math.min(requested.end, (Math.floor(start / chunkSize) + 1) * chunkSize - 1);
  const index = Math.floor(start / chunkSize);

  headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  headers['Content-Length'] = String(end - start + 1);
  if (req.method === 'HEAD') { res.writeHead(206, headers); res.end(); return true; }

  const offset = start - index * chunkSize;
  const part = await pool.query(
    'SELECT substring(data from $3 for $4) AS data FROM video_file_chunks WHERE file_id = $1 AND chunk_index = $2',
    [file.id, index, offset + 1, end - start + 1]
  );
  if (!part.rows[0]) { plain(res, 404, 'Video parçası bulunamadı.'); return true; }
  res.writeHead(206, headers);
  res.end(part.rows[0].data);
  return true;
}

module.exports = { serveVideoFile };

// Sitede yüklenmiş video oynatıcısı (video sayfası ve haber başı).
function videoPlayerHtml(storageKey, posterUrl, title, className = 'video-embed') {
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  const poster = posterUrl ? ` poster="${esc(posterUrl)}"` : '';
  return `<div class="${esc(className)} is-file"><video controls playsinline preload="metadata"${poster} title="${esc(title)}"><source src="/video-dosya/${esc(storageKey)}"></video></div>`;
}

module.exports.videoPlayerHtml = videoPlayerHtml;
