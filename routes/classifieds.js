'use strict';
/* Seri ilanlar (gazetedeki küçük ilanlar): /api/admin/classifieds
   İlanları yalnız panelden ekip girer; ziyaretçi formu yok. Editör taslak hazırlar, yayına alma ve yayındaki
   ilanı değiştirme yönetici / genel yayın yönetmeninde (publish-guard). Sitede: /seri-ilanlar (public-modules.js). */

const pool = require('../db/pool');
const guard = require('./publish-guard');

const BASE = '/api/admin/classifieds';
const ALLOWED_ROLES = ['admin', 'editor_in_chief', 'editor'];
const STATUSES = ['draft', 'published', 'archived'];
const CATEGORIES = {
  emlak: 'Emlak',
  vasita: 'Vasıta',
  is: 'İş İlanları',
  satilik: 'Satılık / Kiralık',
  hizmet: 'Hizmet',
  kayip: 'Kayıp / Buluntu',
  cesitli: 'Çeşitli'
};
const SELECT = `SELECT ca.id, ca.category, ca.title, ca.body, ca.phone, ca.price, ca.location, ca.photo_media_id,
                       ca.is_featured, ca.status, ca.starts_at, ca.ends_at, ca.created_at, ca.updated_at,
                       m.storage_key AS photo_key
                  FROM classified_ads ca LEFT JOIN media_assets m ON m.id = ca.photo_media_id`;

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function readJson(req, limit = 60000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) { req.destroy(); reject(httpError(413, 'İstek gövdesi çok büyük.')); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try { const raw = Buffer.concat(chunks).toString('utf8'); resolve(raw ? JSON.parse(raw) : {}); } catch { reject(httpError(400, 'Geçersiz JSON.')); }
    });
    req.on('error', reject);
  });
}

function text(value, label, max, required) {
  const out = value === undefined || value === null ? '' : String(value).trim();
  if (required && !out) throw httpError(400, `${label} zorunludur.`);
  if (out.length > max) throw httpError(400, `${label} en fazla ${max} karakter olabilir.`);
  return out || null;
}

function dateValue(value, label) {
  if (value === undefined || value === null || value === '') return null;
  const date = new Date(String(value));
  if (Number.isNaN(date.getTime())) throw httpError(400, `${label} geçerli bir tarih olmalıdır.`);
  return date;
}

async function photoId(value) {
  if (value === undefined || value === null || value === '') return null;
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw httpError(400, 'Fotoğraf geçersiz.');
  const { rowCount } = await pool.query("SELECT 1 FROM media_assets WHERE id = $1 AND mime_type LIKE 'image/%'", [id]);
  if (!rowCount) throw httpError(400, 'Fotoğraf bulunamadı.');
  return id;
}

async function fields(input) {
  const category = String(input.category || '');
  if (!CATEGORIES[category]) throw httpError(400, 'İlan kategorisi seçin.');
  const status = input.status === undefined ? 'draft' : String(input.status);
  if (!STATUSES.includes(status)) throw httpError(400, 'Geçersiz durum.');
  const startsAt = dateValue(input.startsAt, 'Yayın başlangıcı');
  const endsAt = dateValue(input.endsAt, 'Yayın bitişi');
  if (startsAt && endsAt && endsAt <= startsAt) throw httpError(400, 'Yayın bitişi başlangıçtan sonra olmalıdır.');
  return {
    category,
    title: text(input.title, 'Başlık', 160, true),
    body: text(input.body, 'İlan metni', 2000, false),
    phone: text(input.phone, 'Telefon', 40, false),
    price: text(input.price, 'Fiyat', 60, false),
    location: text(input.location, 'Konum', 120, false),
    photo_media_id: await photoId(input.photoMediaId),
    is_featured: input.isFeatured === true,
    status,
    starts_at: startsAt,
    ends_at: endsAt
  };
}

function withPhoto(row) {
  return { ...row, category_label: CATEGORIES[row.category] || row.category, photo_url: row.photo_key ? `/media/${row.photo_key}` : null };
}

async function handle(user, req, res, method, pathname, url, ctx) {
  if (pathname !== BASE && !pathname.startsWith(`${BASE}/`)) return false;
  try {
    if (!user || !ALLOWED_ROLES.includes(user.role)) throw httpError(403, 'Bu işlem için yetkiniz yok.');
    if (method !== 'GET' && ctx && typeof ctx.checkSameOrigin === 'function') ctx.checkSameOrigin(req);
    const rest = pathname.slice(BASE.length);
    const idMatch = /^\/(\d+)$/.exec(rest);
    const id = idMatch ? Number(idMatch[1]) : null;

    if ((rest === '' || rest === '/') && method === 'GET') {
      const { rows } = await pool.query(`${SELECT} ORDER BY ca.created_at DESC, ca.id DESC`);
      sendJson(res, 200, { categories: CATEGORIES, items: rows.map(withPhoto) });
      return true;
    }
    if ((rest === '' || rest === '/') && method === 'POST') {
      const f = await fields(await readJson(req));
      guard.assertCanSetStatus(user, f.status);
      const keys = Object.keys(f);
      const { rows } = await pool.query(
        `INSERT INTO classified_ads (${keys.join(', ')}, created_by) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')}, $${keys.length + 1}) RETURNING id`,
        [...keys.map((k) => f[k]), user.id]
      );
      sendJson(res, 201, { id: rows[0].id });
      return true;
    }
    if (id && method === 'PATCH') {
      const input = await readJson(req);
      guard.assertCanSetStatus(user, input.status);
      await guard.assertCanEditExisting(user, 'classified_ads', id);
      // Yalnız durum değişikliği (Yayınla / Taslağa al / Arşivle düğmeleri) ya da tam form.
      if (Object.keys(input).length === 1 && 'status' in input) {
        if (!STATUSES.includes(input.status)) throw httpError(400, 'Geçersiz durum.');
        const { rowCount } = await pool.query('UPDATE classified_ads SET status = $1, updated_at = NOW() WHERE id = $2', [input.status, id]);
        if (!rowCount) throw httpError(404, 'İlan bulunamadı.');
      } else {
        const f = await fields(input);
        const keys = Object.keys(f);
        const { rowCount } = await pool.query(
          `UPDATE classified_ads SET ${keys.map((k, i) => `${k} = $${i + 1}`).join(', ')}, updated_at = NOW() WHERE id = $${keys.length + 1}`,
          [...keys.map((k) => f[k]), id]
        );
        if (!rowCount) throw httpError(404, 'İlan bulunamadı.');
      }
      sendJson(res, 200, { ok: true });
      return true;
    }
    if (id && method === 'DELETE') {
      await guard.assertCanEditExisting(user, 'classified_ads', id);
      const { rowCount } = await pool.query('DELETE FROM classified_ads WHERE id = $1', [id]);
      if (!rowCount) throw httpError(404, 'İlan bulunamadı.');
      sendJson(res, 200, { ok: true });
      return true;
    }
    throw httpError(405, 'Bu işlem desteklenmiyor.');
  } catch (error) {
    if (!error.status) console.error('[classifieds]', error.message);
    sendJson(res, error.status || 500, { error: error.status ? error.message : 'İşlem tamamlanamadı.' });
    return true;
  }
}

module.exports = { handle, CATEGORIES };
