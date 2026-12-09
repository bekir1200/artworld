'use strict';
/* Video dosyası yükleme (YouTube bağlantısı olmadan). Vercel bir istekte ~4,5 MB'tan fazlasını kabul etmediği için
   tarayıcı dosyayı 3 MB'lık parçalara böler:
     POST /api/admin/video-files                      { originalName, mimeType, byteSize } → { id, chunkSize, chunkCount }
     PUT  /api/admin/video-files/:id/chunks/:index    ham parça (application/octet-stream)
     POST /api/admin/video-files/:id/complete         tüm parçalar geldiyse dosyayı tamamlar → { url }
   Sunum ve izleme: routes/video-serve.js. Yükleyebilen roller haber yazabilen rollerle aynı. */

const { randomBytes } = require('node:crypto');
const pool = require('../db/pool');

const UPLOADERS = new Set(['admin', 'editor_in_chief', 'editor', 'reporter']);
const EDITORS = new Set(['admin', 'editor_in_chief', 'editor']);
const CHUNK_SIZE = 3 * 1024 * 1024;
const MAX_BYTES = 150 * 1024 * 1024;
const TYPES = { 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov' };

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limit) { req.destroy(); reject(httpError(413, 'Parça çok büyük.')); return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const body = await readBody(req, 20000);
  try { return body.length ? JSON.parse(body.toString('utf8')) : {}; } catch { throw httpError(400, 'Geçersiz JSON.'); }
}

// İçerikten gerçek türü bulur: MP4/MOV "ftyp" kutusu, WebM EBML başlığı.
function detectType(buffer) {
  if (buffer.length >= 12 && buffer.toString('ascii', 4, 8) === 'ftyp') {
    return buffer.toString('ascii', 8, 10) === 'qt' ? 'video/quicktime' : 'video/mp4';
  }
  if (buffer.length >= 4 && buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) return 'video/webm';
  return null;
}

async function ownFile(user, id) {
  const { rows } = await pool.query('SELECT * FROM video_files WHERE id = $1', [id]);
  const file = rows[0];
  if (!file || (!EDITORS.has(user.role) && String(file.uploaded_by) !== String(user.id))) throw httpError(404, 'Video dosyası bulunamadı.');
  return file;
}

async function start(user, req, res) {
  const input = await readJson(req);
  const mime = String(input.mimeType || '');
  if (!TYPES[mime]) throw httpError(400, 'Video MP4, WebM ya da MOV olmalı.');
  const size = Number(input.byteSize);
  if (!Number.isSafeInteger(size) || size <= 0) throw httpError(400, 'Video boyutu geçersiz.');
  if (size > MAX_BYTES) throw httpError(413, `Video en fazla ${MAX_BYTES / 1024 / 1024} MB olabilir. Daha düşük çözünürlükte dışa aktarıp yeniden deneyin.`);
  const name = String(input.originalName || 'video').replace(/[\u0000-\u001f\u007f\\/]/g, '-').trim().slice(0, 160) || 'video';
  const chunkCount = Math.ceil(size / CHUNK_SIZE);
  // Yarım kalmış eski yüklemeler (1 günden eski, tamamlanmamış) temizlenir.
  await pool.query("DELETE FROM video_files WHERE NOT is_complete AND created_at < NOW() - INTERVAL '1 day'");
  const { rows } = await pool.query(
    `INSERT INTO video_files (storage_key, original_name, mime_type, byte_size, chunk_size, chunk_count, uploaded_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [`${randomBytes(20).toString('hex')}.${TYPES[mime]}`, name, mime, size, CHUNK_SIZE, chunkCount, user.id]
  );
  sendJson(res, 201, { id: rows[0].id, chunkSize: CHUNK_SIZE, chunkCount });
}

async function putChunk(user, req, res, id, index) {
  const file = await ownFile(user, id);
  if (file.is_complete) throw httpError(409, 'Bu video zaten tamamlandı.');
  if (index >= file.chunk_count) throw httpError(400, 'Parça sırası geçersiz.');
  const expected = index === file.chunk_count - 1 ? Number(file.byte_size) - index * file.chunk_size : file.chunk_size;
  const data = await readBody(req, file.chunk_size);
  if (data.length !== expected) throw httpError(400, 'Parça eksik geldi; yeniden deneyin.');
  await pool.query(
    `INSERT INTO video_file_chunks (file_id, chunk_index, data) VALUES ($1, $2, $3)
     ON CONFLICT (file_id, chunk_index) DO UPDATE SET data = EXCLUDED.data`,
    [id, index, data]
  );
  sendJson(res, 200, { ok: true });
}

async function complete(user, req, res, id) {
  const file = await ownFile(user, id);
  const input = await readJson(req);
  // Küçük resim: yükleyenin kendi görseli olmalı (editörler her görseli kullanabilir).
  let posterId = null;
  if (input.posterMediaId) {
    const poster = await pool.query('SELECT id FROM media_assets WHERE id = $1 AND ($2::boolean OR uploaded_by = $3)',
      [Number(input.posterMediaId) || 0, EDITORS.has(user.role), user.id]);
    posterId = poster.rows[0] ? poster.rows[0].id : null;
  }
  const { rows } = await pool.query('SELECT count(*)::int AS n FROM video_file_chunks WHERE file_id = $1', [id]);
  if (rows[0].n !== file.chunk_count) throw httpError(409, 'Videonun bazı parçaları eksik; yüklemeyi yeniden başlatın.');
  const first = await pool.query('SELECT substring(data from 1 for 16) AS head FROM video_file_chunks WHERE file_id = $1 AND chunk_index = 0', [id]);
  const detected = detectType(first.rows[0].head);
  if (!detected) {
    await pool.query('DELETE FROM video_files WHERE id = $1', [id]);
    throw httpError(400, 'Dosya bir MP4, WebM ya da MOV videosu değil.');
  }
  await pool.query('UPDATE video_files SET is_complete = TRUE, mime_type = $2, poster_media_id = $3 WHERE id = $1', [id, detected, posterId]);
  sendJson(res, 200, { id: file.id, url: `/video-dosya/${file.storage_key}`, name: file.original_name, byteSize: Number(file.byte_size) });
}

async function handle(user, req, res, method, pathname, url, ctx) {
  const match = /^\/api\/admin\/video-files(?:\/(\d+)(?:\/(chunks)\/(\d+)|\/(complete))?)?\/?$/.exec(pathname);
  if (!match) return false;
  try {
    if (!user || !UPLOADERS.has(user.role)) throw httpError(403, 'Video yükleme yetkiniz yok.');
    if (ctx && typeof ctx.checkSameOrigin === 'function') ctx.checkSameOrigin(req);
    const id = match[1] ? Number(match[1]) : null;
    if (method === 'POST' && !id) { await start(user, req, res); return true; }
    if (method === 'PUT' && id && match[2]) { await putChunk(user, req, res, id, Number(match[3])); return true; }
    if (method === 'POST' && id && match[4]) { await complete(user, req, res, id); return true; }
    throw httpError(405, 'Bu işlem desteklenmiyor.');
  } catch (error) {
    if (!error.status) console.error('[video-files] yükleme hatası:', error.message);
    sendJson(res, error.status || 500, { error: error.status ? error.message : 'Video yüklenemedi.' });
    return true;
  }
}

// Video ya da haber kaydında kullanılacak dosya: tamamlanmış ve (editör değilse) kendi yüklediği olmalı.
async function assertUsableFile(user, value) {
  if (value === undefined || value === null || value === '') return null;
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) throw httpError(400, 'Video dosyası geçersiz.');
  const { rows } = await pool.query('SELECT id, uploaded_by FROM video_files WHERE id = $1 AND is_complete', [id]);
  const file = rows[0];
  if (!file || (user && !EDITORS.has(user.role) && String(file.uploaded_by) !== String(user.id))) throw httpError(400, 'Video dosyası bulunamadı.');
  return id;
}

module.exports = { handle, assertUsableFile, CHUNK_SIZE };
