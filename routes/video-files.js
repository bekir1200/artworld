'use strict';
/* Video dosyası yükleme (YouTube bağlantısı olmadan). Vercel bir istekte ~4,5 MB'tan fazlasını kabul etmediği için
   tarayıcı dosyayı 3 MB'lık parçalara böler:
     POST /api/admin/video-files                      { originalName, mimeType, byteSize } → { id, chunkSize, chunkCount }
     PUT  /api/admin/video-files/:id/chunks/:index    ham parça (application/octet-stream)
     POST /api/admin/video-files/:id/complete         tüm parçalar geldiyse dosyayı tamamlar → { url }
   Sunum ve izleme: routes/video-serve.js. Yükleyebilen roller haber yazabilen rollerle aynı.
   Kendi sunucumuzda VIDEO_STORAGE_DIR tanımlıysa parçalar veritabanı yerine o klasördeki tek bir dosyaya yazılır;
   böylece büyük program bölümleri (2 GB'a kadar) veritabanını şişirmez. Vercel'de her zaman veritabanı kullanılır. */

const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const pool = require('../db/pool');

const UPLOADERS = new Set(['admin', 'editor_in_chief', 'editor', 'reporter']);
const EDITORS = new Set(['admin', 'editor_in_chief', 'editor']);
const DISK_DIR = process.env.VERCEL ? '' : String(process.env.VIDEO_STORAGE_DIR || '').trim();
const DISK = Boolean(DISK_DIR);
const CHUNK_SIZE = 3 * 1024 * 1024;
const DISK_CHUNK_SIZE = 8 * 1024 * 1024;
const MAX_BYTES = (DISK ? 2048 : 150) * 1024 * 1024;

function diskPath(storageKey) {
  if (!DISK || !/^[a-f0-9]{40}\.(?:mp4|webm|mov)$/.test(storageKey)) throw httpError(500, 'Video klasörü kullanılamıyor.');
  return path.join(DISK_DIR, storageKey);
}

async function removeDiskFile(storageKey) {
  try { await fs.promises.unlink(diskPath(storageKey)); } catch { /* zaten yok */ }
}
// Hiçbir videoya ya da habere bağlı olmayan dosyaları (kayıt + diskteki dosya) siler. Video silindiğinde ya da
// dosyası değiştirildiğinde eski dosya hemen gider; ids verilmezse 1 günden eski tüm sahipsiz dosyalar temizlenir
// (yüklenip hiç kaydedilmemiş ya da haberden kaldırılmış videolar).
async function releaseVideoFiles(ids) {
  const list = ids ? [...new Set(ids.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))] : null;
  if (list && !list.length) return 0;
  const { rows } = await pool.query(
    `DELETE FROM video_files f
      WHERE f.is_complete
        AND ${list ? 'f.id = ANY($1::bigint[])' : "f.created_at < NOW() - INTERVAL '1 day'"}
        AND NOT EXISTS (SELECT 1 FROM videos v WHERE v.video_file_id = f.id)
        AND NOT EXISTS (SELECT 1 FROM articles a WHERE a.video_file_id = f.id)
      RETURNING f.storage_key, f.storage`,
    list ? [list] : []
  );
  for (const row of rows) if (row.storage === 'disk' && DISK) await removeDiskFile(row.storage_key);
  return rows.length;
}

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

function limitLabel() {
  return MAX_BYTES >= 1024 * 1024 * 1024 ? `${MAX_BYTES / 1024 / 1024 / 1024} GB` : `${MAX_BYTES / 1024 / 1024} MB`;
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
  if (size > MAX_BYTES) throw httpError(413, `Video en fazla ${limitLabel()} olabilir. Daha düşük çözünürlükte dışa aktarıp yeniden deneyin.`);
  const name = String(input.originalName || 'video').replace(/[\u0000-\u001f\u007f\\/]/g, '-').trim().slice(0, 160) || 'video';
  const chunkSize = DISK ? DISK_CHUNK_SIZE : CHUNK_SIZE;
  const chunkCount = Math.ceil(size / chunkSize);
  // Yarım kalmış eski yüklemeler (1 günden eski, tamamlanmamış) temizlenir.
  const stale = await pool.query(
    "DELETE FROM video_files WHERE NOT is_complete AND created_at < NOW() - INTERVAL '1 day' RETURNING storage_key, storage");
  for (const row of stale.rows) if (row.storage === 'disk' && DISK) await removeDiskFile(row.storage_key);
  await releaseVideoFiles();
  const storageKey = `${randomBytes(20).toString('hex')}.${TYPES[mime]}`;
  if (DISK) {
    await fs.promises.mkdir(DISK_DIR, { recursive: true });
    await fs.promises.writeFile(diskPath(storageKey), Buffer.alloc(0));
  }
  const { rows } = await pool.query(
    `INSERT INTO video_files (storage_key, original_name, mime_type, byte_size, chunk_size, chunk_count, uploaded_by, storage)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [storageKey, name, mime, size, chunkSize, chunkCount, user.id, DISK ? 'disk' : 'db']
  );
  sendJson(res, 201, { id: rows[0].id, chunkSize, chunkCount });
}

async function putChunk(user, req, res, id, index) {
  const file = await ownFile(user, id);
  if (file.is_complete) throw httpError(409, 'Bu video zaten tamamlandı.');
  if (index >= file.chunk_count) throw httpError(400, 'Parça sırası geçersiz.');
  const expected = index === file.chunk_count - 1 ? Number(file.byte_size) - index * file.chunk_size : file.chunk_size;
  const data = await readBody(req, file.chunk_size);
  if (data.length !== expected) throw httpError(400, 'Parça eksik geldi; yeniden deneyin.');
  if (file.storage === 'disk') {
    // Parça dosyadaki yerine yazılır; veritabanına yalnız "geldi" kaydı (boş veri) düşülür.
    const handle = await fs.promises.open(diskPath(file.storage_key), 'r+');
    try { await handle.write(data, 0, data.length, index * file.chunk_size); } finally { await handle.close(); }
  }
  await pool.query(
    `INSERT INTO video_file_chunks (file_id, chunk_index, data) VALUES ($1, $2, $3)
     ON CONFLICT (file_id, chunk_index) DO UPDATE SET data = EXCLUDED.data`,
    [id, index, file.storage === 'disk' ? Buffer.alloc(0) : data]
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
  let head;
  if (file.storage === 'disk') {
    const stat = await fs.promises.stat(diskPath(file.storage_key));
    if (stat.size !== Number(file.byte_size)) throw httpError(409, 'Video dosyası eksik yazıldı; yüklemeyi yeniden başlatın.');
    const handle = await fs.promises.open(diskPath(file.storage_key), 'r');
    try { head = Buffer.alloc(16); await handle.read(head, 0, 16, 0); } finally { await handle.close(); }
  } else {
    const first = await pool.query('SELECT substring(data from 1 for 16) AS head FROM video_file_chunks WHERE file_id = $1 AND chunk_index = 0', [id]);
    head = first.rows[0].head;
  }
  const detected = detectType(head);
  if (!detected) {
    await pool.query('DELETE FROM video_files WHERE id = $1', [id]);
    if (file.storage === 'disk') await removeDiskFile(file.storage_key);
    throw httpError(400, 'Dosya bir MP4, WebM ya da MOV videosu değil.');
  }
  await pool.query('UPDATE video_files SET is_complete = TRUE, mime_type = $2, poster_media_id = $3 WHERE id = $1', [id, detected, posterId]);
  // Diskteki dosyada parça kayıtlarına artık gerek yok.
  if (file.storage === 'disk') await pool.query('DELETE FROM video_file_chunks WHERE file_id = $1', [id]);
  sendJson(res, 200, { id: file.id, url: `/video-dosya/${file.storage_key}`, name: file.original_name, byteSize: Number(file.byte_size) });
}

async function handle(user, req, res, method, pathname, url, ctx) {
  const match = /^\/api\/admin\/video-files(?:\/(\d+)(?:\/(chunks)\/(\d+)|\/(complete))?)?\/?$/.exec(pathname);
  if (!match) return false;
  try {
    if (!user || !UPLOADERS.has(user.role)) throw httpError(403, 'Video yükleme yetkiniz yok.');
    if (ctx && typeof ctx.checkSameOrigin === 'function') ctx.checkSameOrigin(req);
    const id = match[1] ? Number(match[1]) : null;
    if (method === 'GET' && !id) { sendJson(res, 200, { maxBytes: MAX_BYTES, label: limitLabel() }); return true; }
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

module.exports = { handle, assertUsableFile, releaseVideoFiles, CHUNK_SIZE, diskPath };
