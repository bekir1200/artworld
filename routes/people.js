'use strict';
/* Köşe yazarı profilleri (/api/admin/columnists) ve ana sayfa programcı paneli (/api/admin/program-hosts).
   Listeyi editörler de okur (makale formunda yazar seçimi için); ekleme, düzenleme ve silme yalnız
   yayın yetkilisinde (yönetici, genel yayın yönetmeni), çünkü kayıtlar doğrudan ana sayfada görünür. */

const pool = require('../db/pool');

const READERS = new Set(['admin', 'editor_in_chief', 'editor']);
const WRITERS = new Set(['admin', 'editor_in_chief']);

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

async function readJson(req, limit = 50000) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > limit) { req.destroy(); reject(httpError(413, 'Gövde çok büyük.')); }
    });
    req.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}); } catch { reject(httpError(400, 'Geçersiz JSON.')); }
    });
    req.on('error', reject);
  });
}

function text(value, label, max, required) {
  const out = value === undefined || value === null ? '' : String(value).trim();
  if (required && !out) throw httpError(400, `${label} zorunludur.`);
  if (out.length > max) throw httpError(400, `${label} en fazla ${max} karakter olabilir.`);
  return out;
}

function sortOrder(value) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 && number <= 9999 ? number : 0;
}

// Bağlantı: site içi yol (/canli-yayin) ya da https adresi.
function linkUrl(value) {
  const raw = text(value, 'Bağlantı', 500, false);
  if (!raw) return null;
  if (/^\/(?!\/)[^\s]*$/.test(raw)) return raw;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'https:') return parsed.href;
  } catch { /* aşağıda hata */ }
  throw httpError(400, 'Bağlantı https:// ile başlamalı ya da / ile başlayan bir site içi yol olmalı.');
}

async function photoId(value) {
  if (value === undefined || value === null || value === '') return null;
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw httpError(400, 'Fotoğraf geçersiz.');
  const { rowCount } = await pool.query("SELECT 1 FROM media_assets WHERE id = $1 AND mime_type LIKE 'image/%'", [id]);
  if (!rowCount) throw httpError(400, 'Fotoğraf bulunamadı.');
  return id;
}

const RESOURCES = {
  columnists: {
    table: 'columnists',
    label: 'Yazar',
    select: `SELECT x.id, x.name, x.title, x.bio, x.photo_media_id, x.sort_order, x.is_active,
                    m.storage_key AS photo_key,
                    (SELECT count(*)::int FROM columns c WHERE c.columnist_id = x.id) AS column_count
               FROM columnists x LEFT JOIN media_assets m ON m.id = x.photo_media_id`,
    order: 'ORDER BY x.is_active DESC, x.sort_order, lower(x.name), x.id',
    async fields(input) {
      return {
        name: text(input.name, 'Yazar adı', 120, true),
        title: text(input.title, 'Ünvan', 160, false) || null,
        bio: text(input.bio, 'Kısa biyografi', 1000, false) || null,
        photo_media_id: await photoId(input.photoMediaId),
        sort_order: sortOrder(input.sortOrder),
        is_active: input.isActive !== false
      };
    }
  },
  'program-hosts': {
    table: 'program_hosts',
    label: 'Programcı',
    select: `SELECT x.id, x.name, x.program_title, x.schedule_text, x.link_url, x.photo_media_id, x.sort_order, x.is_active,
                    x.slug, x.description, m.storage_key AS photo_key,
                    (SELECT count(*)::int FROM videos v WHERE v.program_host_id = x.id) AS video_count
               FROM program_hosts x LEFT JOIN media_assets m ON m.id = x.photo_media_id`,
    order: 'ORDER BY x.is_active DESC, x.sort_order, x.id',
    async fields(input) {
      return {
        name: text(input.name, 'Programcı adı', 120, true),
        program_title: text(input.programTitle, 'Program adı', 160, true),
        schedule_text: text(input.scheduleText, 'Yayın günü/saati', 120, false) || null,
        link_url: linkUrl(input.linkUrl),
        description: text(input.description, 'Program hakkında', 2000, false) || null,
        photo_media_id: await photoId(input.photoMediaId),
        sort_order: sortOrder(input.sortOrder),
        is_active: input.isActive !== false
      };
    }
  }
};

function slugify(value) {
  const map = { ç: 'c', ğ: 'g', ı: 'i', ö: 'o', ş: 's', ü: 'u', â: 'a', î: 'i', û: 'u' };
  const slug = String(value || '').toLocaleLowerCase('tr-TR').replace(/[çğıöşüâîû]/g, (ch) => map[ch])
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
  return slug || 'program';
}

// Program sayfasının adresi (/program/<slug>): program adından üretilir, çakışırsa sonuna sayı eklenir.
// Kayıt düzenlenirken adres değişmez; paylaşılmış bağlantılar bozulmasın.
async function uniqueProgramSlug(title) {
  const base = slugify(title);
  const { rows } = await pool.query("SELECT slug FROM program_hosts WHERE slug = $1 OR slug LIKE $1 || '-%'", [base]);
  const taken = new Set(rows.map((row) => row.slug));
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base}-${n}`)) n += 1;
  return `${base}-${n}`;
}

function withPhoto(row) {
  return { ...row, photo_url: row.photo_key ? `/media/${row.photo_key}` : null, page_url: row.slug ? `/program/${row.slug}` : null };
}

function uniqueNameError(error) {
  if (error && error.code === '23505' && /program_hosts/.test(error.constraint || '')) return httpError(409, 'Bu adla bir program sayfası zaten var; program adını değiştirip yeniden deneyin.');
  return error && error.code === '23505' ? httpError(409, 'Bu adla kayıtlı bir yazar zaten var.') : error;
}

async function handle(user, req, res, method, pathname, url, ctx) {
  const match = /^\/api\/admin\/(columnists|program-hosts)(?:\/(\d+))?\/?$/.exec(pathname);
  if (!match) return false;
  const resource = RESOURCES[match[1]];
  const id = match[2] ? Number(match[2]) : null;
  try {
    if (!user || !READERS.has(user.role)) throw httpError(403, 'Bu işlem için yetkiniz yok.');
    if (method === 'GET' && !id) {
      const { rows } = await pool.query(`${resource.select} ${resource.order}`);
      sendJson(res, 200, { items: rows.map(withPhoto) });
      return true;
    }
    if (!WRITERS.has(user.role)) throw httpError(403, 'Bu kaydı yalnız yönetici veya genel yayın yönetmeni değiştirebilir.');
    if (ctx && typeof ctx.checkSameOrigin === 'function') ctx.checkSameOrigin(req);

    if (method === 'POST' && !id) {
      const fields = await resource.fields(await readJson(req));
      if (resource.table === 'program_hosts') fields.slug = await uniqueProgramSlug(fields.program_title);
      const keys = Object.keys(fields);
      const { rows } = await pool.query(
        `INSERT INTO ${resource.table} (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
        keys.map((key) => fields[key])
      ).catch((error) => { throw uniqueNameError(error); });
      sendJson(res, 201, { id: rows[0].id });
      return true;
    }
    if (method === 'PATCH' && id) {
      const fields = await resource.fields(await readJson(req));
      const keys = Object.keys(fields);
      const { rowCount } = await pool.query(
        `UPDATE ${resource.table} SET ${keys.map((key, i) => `${key} = $${i + 1}`).join(', ')}, updated_at = NOW()
          WHERE id = $${keys.length + 1}`,
        [...keys.map((key) => fields[key]), id]
      ).catch((error) => { throw uniqueNameError(error); });
      if (!rowCount) throw httpError(404, `${resource.label} bulunamadı.`);
      // Yazar adı değişirse bağlı makalelerde görünen ad da güncellenir.
      if (resource.table === 'columnists') await pool.query('UPDATE columns SET author_name = $1 WHERE columnist_id = $2', [fields.name, id]);
      sendJson(res, 200, { ok: true });
      return true;
    }
    if (method === 'DELETE' && id) {
      const { rowCount } = await pool.query(`DELETE FROM ${resource.table} WHERE id = $1`, [id]);
      if (!rowCount) throw httpError(404, `${resource.label} bulunamadı.`);
      sendJson(res, 200, { ok: true });
      return true;
    }
    throw httpError(405, 'Bu işlem desteklenmiyor.');
  } catch (error) {
    sendJson(res, error.status || 500, { error: error.status ? error.message : 'İşlem tamamlanamadı.' });
    if (!error.status) console.error('[people] işlem hatası:', error.message);
    return true;
  }
}

module.exports = { handle };
