'use strict';
/* Web push bildirimleri.
   Okuyucu:  GET  /api/push/key          → sunucunun açık anahtarı (abonelik için)
             POST /api/push/subscribe    → tarayıcı aboneliğini kaydeder
             POST /api/push/unsubscribe  → aboneliği siler
             POST /api/push/click        → bildirime tıklanma sayacı (public/sw.js gönderir)
   Panel:    /api/admin/push             → özet, geçmiş, son haberler, otomatik gönderim ayarı
             POST /api/admin/push/send   → herkese ya da yalnız bu cihaza (test) gönderir
   Gönderim arka planda yürür; geçmişteki sayaçlar ilerledikçe güncellenir. Tarayıcının "abonelik yok"
   dediği (404/410) adresler silinir. Okuyucu hakkında gönderim adresi dışında bilgi tutulmaz. */

const webpush = require('web-push');
const pool = require('../db/pool');

const PUBLIC_BASE = '/api/push';
const ADMIN_BASE = '/api/admin/push';
const SENDERS = ['admin', 'editor_in_chief'];
const AUTO_KEY = 'push.autoBreaking';
const CONCURRENCY = 10;
const TTL_SECONDS = 6 * 60 * 60; // Son dakika 6 saatten sonra cihaza düşmesin.
const MAX_FAILURES = 5;

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function readJson(req, limit = 8000) {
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
  const out = value === undefined || value === null ? '' : String(value).replace(/\s+/g, ' ').trim();
  if (required && !out) throw httpError(400, `${label} zorunludur.`);
  if (out.length > max) throw httpError(400, `${label} en fazla ${max} karakter olabilir.`);
  return out || null;
}

// Bildirim yalnız bu sitenin bir sayfasına gidebilir: /haber/... gibi site içi yol.
function sitePath(value, label) {
  const out = text(value, label, 1000, false);
  if (!out) return null;
  if (!out.startsWith('/') || out.startsWith('//') || /[\s\\<>"']/.test(out)) throw httpError(400, `${label} site içi bir yol olmalı (ör. /haber/...).`);
  return out;
}

// --- Anahtarlar --------------------------------------------------------------------------------
let keysPromise = null;

async function loadKeys() {
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    return { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY };
  }
  const existing = await pool.query('SELECT public_key, private_key FROM push_keys WHERE id = 1');
  if (existing.rows[0]) return { publicKey: existing.rows[0].public_key, privateKey: existing.rows[0].private_key };
  const generated = webpush.generateVAPIDKeys();
  await pool.query('INSERT INTO push_keys (id, public_key, private_key) VALUES (1, $1, $2) ON CONFLICT (id) DO NOTHING',
    [generated.publicKey, generated.privateKey]);
  const { rows } = await pool.query('SELECT public_key, private_key FROM push_keys WHERE id = 1');
  return { publicKey: rows[0].public_key, privateKey: rows[0].private_key };
}

function vapidKeys() {
  if (!keysPromise) keysPromise = loadKeys().catch((error) => { keysPromise = null; throw error; });
  return keysPromise;
}

function vapidSubject() {
  const site = String(process.env.SITE_URL || '').trim();
  return /^https:\/\//i.test(site) ? site.replace(/\/$/, '') : 'mailto:info@artworldtv.com.tr';
}

// --- Abonelik ----------------------------------------------------------------------------------
function subscriptionFields(input) {
  const sub = input && typeof input.subscription === 'object' ? input.subscription : input;
  const endpoint = String(sub && sub.endpoint || '');
  const keys = sub && sub.keys || {};
  let url;
  try { url = new URL(endpoint); } catch { url = null; }
  if (!url || url.protocol !== 'https:' || endpoint.length > 1000) throw httpError(400, 'Geçersiz abonelik.');
  const p256dh = String(keys.p256dh || '');
  const auth = String(keys.auth || '');
  if (!/^[A-Za-z0-9_-]{80,100}={0,2}$/.test(p256dh) || !/^[A-Za-z0-9_-]{16,32}={0,2}$/.test(auth)) throw httpError(400, 'Geçersiz abonelik anahtarı.');
  return { endpoint, p256dh, auth };
}

// Ziyaretçi uç noktaları için IP başına basit sayaç (abonelik isteği seli olmasın).
const hits = new Map();
function rateLimit(req, limit) {
  const ip = String(req.headers['cf-connecting-ip'] || req.socket?.remoteAddress || '');
  const now = Date.now();
  if (hits.size > 5000) for (const [key, value] of hits) if (value.reset < now) hits.delete(key);
  const bucket = hits.get(ip);
  if (!bucket || bucket.reset < now) { hits.set(ip, { count: 1, reset: now + 60 * 60 * 1000 }); return; }
  bucket.count += 1;
  if (bucket.count > limit) throw httpError(429, 'Çok fazla istek gönderildi.');
}

// --- Gönderim ----------------------------------------------------------------------------------
async function deliver(notificationId, payload, subscriptions) {
  const keys = await vapidKeys();
  const options = {
    TTL: TTL_SECONDS,
    urgency: 'high',
    vapidDetails: { subject: vapidSubject(), publicKey: keys.publicKey, privateKey: keys.privateKey },
    timeout: 15000
  };
  const body = JSON.stringify(payload);
  let index = 0;
  async function worker() {
    while (index < subscriptions.length) {
      const sub = subscriptions[index++];
      let sent = 0; let failed = 0; let removed = 0;
      try {
        await webpush.sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, body, options);
        sent = 1;
        await pool.query('UPDATE push_subscriptions SET last_success_at = NOW(), failure_count = 0 WHERE id = $1', [sub.id]);
      } catch (error) {
        if (error && (error.statusCode === 404 || error.statusCode === 410)) {
          removed = 1;
          await pool.query('DELETE FROM push_subscriptions WHERE id = $1', [sub.id]);
        } else {
          failed = 1;
          const { rows } = await pool.query('UPDATE push_subscriptions SET failure_count = failure_count + 1 WHERE id = $1 RETURNING failure_count', [sub.id]);
          if (rows[0] && rows[0].failure_count >= MAX_FAILURES) await pool.query('DELETE FROM push_subscriptions WHERE id = $1', [sub.id]);
          if (error && error.statusCode) console.error(`Bildirim gönderilemedi (${error.statusCode}).`);
          else console.error('Bildirim gönderilemedi:', error && error.message);
        }
      }
      await pool.query(
        'UPDATE push_notifications SET sent_count = sent_count + $2, failed_count = failed_count + $3, removed_count = removed_count + $4 WHERE id = $1',
        [notificationId, sent, failed, removed]
      );
    }
  }
  try {
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, subscriptions.length) }, worker));
  } finally {
    await pool.query("UPDATE push_notifications SET status = 'done', finished_at = NOW() WHERE id = $1", [notificationId]);
  }
}

// Bildirimi kaydeder ve gönderimi arka planda başlatır. onlyEndpoint verilirse yalnız o cihaza (test).
async function createAndSend({ articleId = null, title, body, url, imageUrl, userId = null, onlyEndpoint = null, isAuto = false }) {
  const subs = onlyEndpoint
    ? (await pool.query('SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE endpoint = $1', [onlyEndpoint])).rows
    : (await pool.query('SELECT id, endpoint, p256dh, auth FROM push_subscriptions ORDER BY id')).rows;
  if (onlyEndpoint && !subs.length) throw httpError(400, 'Bu cihaz bildirimlere abone değil. Önce "Bu cihazda bildirimleri aç" düğmesine basın.');
  if (!subs.length) throw httpError(400, 'Henüz bildirim abonesi yok.');
  const { rows } = await pool.query(
    `INSERT INTO push_notifications (article_id, title, body, url, image_url, is_test, is_auto, target_count, sent_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
    [articleId, title, body, url, imageUrl, Boolean(onlyEndpoint), isAuto, subs.length, userId]
  );
  const id = rows[0].id;
  const payload = { id: String(id), title, body: body || '', url, image: imageUrl || '', tag: articleId ? `haber-${articleId}` : `bildirim-${id}` };
  deliver(id, payload, subs).catch((error) => console.error('Bildirim gönderimi yarıda kaldı:', error && error.message));
  return { id, targetCount: subs.length };
}

async function articleForPush(articleId) {
  const { rows } = await pool.query(
    `SELECT a.id, a.slug, a.headline, a.standfirst, a.status, m.storage_key
       FROM articles a LEFT JOIN media_assets m ON m.id = a.cover_media_id
      WHERE a.id = $1`, [articleId]);
  return rows[0] || null;
}

function articleDefaults(article) {
  return {
    title: String(article.headline || '').slice(0, 120),
    body: String(article.standfirst || '').replace(/\s+/g, ' ').trim().slice(0, 240),
    url: `/haber/${encodeURIComponent(article.slug)}`,
    imageUrl: article.storage_key ? `/media/${article.storage_key}?w=720` : null
  };
}

async function autoBreakingEnabled() {
  const { rows } = await pool.query('SELECT setting_value FROM site_settings WHERE setting_key = $1', [AUTO_KEY]);
  return rows[0] ? rows[0].setting_value === 'on' : false;
}

// Zamanlanmış işler her dakika çağırır: ayar açıksa son 30 dakikada yayına giren ve daha önce
// bildirimi gitmemiş "son dakika" haberleri için bildirim gönderir.
async function sendDueBreaking() {
  if (!(await autoBreakingEnabled())) return 0;
  const { rows } = await pool.query(
    `SELECT a.id FROM articles a
      WHERE a.status = 'published' AND a.is_breaking AND a.published_at > NOW() - INTERVAL '30 minutes' AND a.published_at <= NOW()
        AND NOT EXISTS (SELECT 1 FROM push_notifications p WHERE p.article_id = a.id AND NOT p.is_test)
      ORDER BY a.published_at LIMIT 3`);
  let count = 0;
  for (const row of rows) {
    const article = await articleForPush(row.id);
    if (!article) continue;
    const d = articleDefaults(article);
    try {
      await createAndSend({ articleId: article.id, title: `Son dakika: ${d.title}`.slice(0, 120), body: d.body, url: d.url, imageUrl: d.imageUrl, isAuto: true });
      count += 1;
    } catch (error) {
      if (error.status !== 400) throw error; // Abone yoksa sessizce geç.
    }
  }
  return count;
}

// --- İstekler ----------------------------------------------------------------------------------
async function handlePublic(req, res, method, pathname, ctx) {
  if (method === 'GET' && pathname === `${PUBLIC_BASE}/key`) {
    const keys = await vapidKeys();
    sendJson(res, 200, { publicKey: keys.publicKey });
    return true;
  }
  if (method !== 'POST') return false;
  if (ctx && typeof ctx.checkSameOrigin === 'function') ctx.checkSameOrigin(req);
  if (pathname === `${PUBLIC_BASE}/subscribe`) {
    rateLimit(req, 30);
    const f = subscriptionFields(await readJson(req));
    await pool.query(
      `INSERT INTO push_subscriptions (endpoint, p256dh, auth) VALUES ($1, $2, $3)
       ON CONFLICT (endpoint) DO UPDATE SET p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth, failure_count = 0`,
      [f.endpoint, f.p256dh, f.auth]);
    sendJson(res, 201, { ok: true });
    return true;
  }
  if (pathname === `${PUBLIC_BASE}/unsubscribe`) {
    rateLimit(req, 30);
    const input = await readJson(req);
    await pool.query('DELETE FROM push_subscriptions WHERE endpoint = $1', [String(input.endpoint || '')]);
    sendJson(res, 200, { ok: true });
    return true;
  }
  if (pathname === `${PUBLIC_BASE}/click`) {
    rateLimit(req, 120);
    const input = await readJson(req);
    const id = Number(input.id);
    if (Number.isSafeInteger(id) && id > 0) {
      await pool.query('UPDATE push_notifications SET click_count = click_count + 1 WHERE id = $1 AND click_count < target_count', [id]);
    }
    res.writeHead(204, { 'Cache-Control': 'no-store' });
    res.end();
    return true;
  }
  return false;
}

async function handleAdmin(user, req, res, method, pathname) {
  if (!user || !SENDERS.includes(user.role)) throw httpError(403, 'Bildirim göndermek yalnız yönetici veya genel yayın yönetmeninin yetkisinde.');
  const rest = pathname.slice(ADMIN_BASE.length);

  if ((rest === '' || rest === '/') && method === 'GET') {
    const [subs, history, articles, auto] = await Promise.all([
      pool.query('SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL \'7 days\')::int AS week FROM push_subscriptions'),
      pool.query(`SELECT p.id, p.title, p.body, p.url, p.is_test, p.is_auto, p.status, p.target_count, p.sent_count, p.failed_count,
                         p.removed_count, p.click_count, p.created_at, u.display_name AS sent_by_name
                    FROM push_notifications p LEFT JOIN users u ON u.id = p.sent_by
                   ORDER BY p.created_at DESC LIMIT 50`),
      pool.query(`SELECT a.id, a.headline, a.published_at, a.is_breaking,
                         EXISTS (SELECT 1 FROM push_notifications p WHERE p.article_id = a.id AND NOT p.is_test) AS notified
                    FROM articles a WHERE a.status = 'published' ORDER BY a.published_at DESC LIMIT 40`),
      autoBreakingEnabled()
    ]);
    sendJson(res, 200, {
      subscribers: subs.rows[0].total,
      subscribersWeek: subs.rows[0].week,
      autoBreaking: auto,
      history: history.rows,
      articles: articles.rows
    });
    return true;
  }

  const articleMatch = /^\/article\/(\d+)$/.exec(rest);
  if (articleMatch && method === 'GET') {
    const article = await articleForPush(Number(articleMatch[1]));
    if (!article) throw httpError(404, 'Haber bulunamadı.');
    sendJson(res, 200, { ...articleDefaults(article), articleId: article.id, published: article.status === 'published' });
    return true;
  }

  if (rest === '/send' && method === 'POST') {
    const input = await readJson(req);
    const title = text(input.title, 'Başlık', 120, true);
    const body = text(input.body, 'Metin', 240, false);
    let url = sitePath(input.url, 'Bağlantı');
    let imageUrl = sitePath(input.imageUrl, 'Görsel');
    if (imageUrl && !/^\/media\/[A-Za-z0-9._-]+(\?w=\d+)?$/.test(imageUrl)) throw httpError(400, 'Görsel, yüklenmiş bir medya dosyası olmalı.');
    let articleId = null;
    if (input.articleId !== undefined && input.articleId !== null && input.articleId !== '') {
      const article = await articleForPush(Number(input.articleId));
      if (!article) throw httpError(404, 'Haber bulunamadı.');
      if (article.status !== 'published') throw httpError(400, 'Yalnız yayındaki haber için bildirim gönderilebilir.');
      articleId = article.id;
      url = url || articleDefaults(article).url;
    }
    if (!url) throw httpError(400, 'Bildirimin açacağı sayfayı seçin.');
    const onlyEndpoint = input.test ? String(input.endpoint || '') : null;
    if (input.test && !onlyEndpoint) throw httpError(400, 'Test için bu cihazda bildirimleri açın.');
    if (!input.test && articleId) {
      const dup = await pool.query(
        "SELECT 1 FROM push_notifications WHERE article_id = $1 AND NOT is_test AND created_at > NOW() - INTERVAL '6 hours'", [articleId]);
      if (dup.rows[0] && input.force !== true) throw httpError(409, 'Bu haber için son 6 saatte bildirim gönderildi. Yine de göndermek için onaylayın.');
    }
    const result = await createAndSend({ articleId: input.test ? null : articleId, title, body, url, imageUrl, userId: user.id, onlyEndpoint });
    if (!input.test) {
      await pool.query(`INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, after_data) VALUES ($1, 'push.sent', 'push_notifications', $2, $3::jsonb)`,
        [user.id, String(result.id), JSON.stringify({ title, url, targetCount: result.targetCount })]).catch(() => {});
    }
    sendJson(res, 202, result);
    return true;
  }

  if (rest === '/settings' && method === 'PUT') {
    const input = await readJson(req);
    const value = input.autoBreaking === true ? 'on' : 'off';
    await pool.query(
      `INSERT INTO site_settings (setting_key, setting_value, updated_by) VALUES ($1, $2, $3)
       ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
      [AUTO_KEY, value, user.id]);
    sendJson(res, 200, { autoBreaking: value === 'on' });
    return true;
  }
  return false;
}

async function handle(user, req, res, method, pathname, url, ctx) {
  const isPublic = pathname === PUBLIC_BASE || pathname.startsWith(`${PUBLIC_BASE}/`);
  const isAdmin = pathname === ADMIN_BASE || pathname.startsWith(`${ADMIN_BASE}/`);
  if (!isPublic && !isAdmin) return false;
  try {
    return isPublic ? await handlePublic(req, res, method, pathname, ctx) : await handleAdmin(user, req, res, method, pathname);
  } catch (error) {
    if (error.status) { sendJson(res, error.status, { error: error.message }); return true; }
    throw error;
  }
}

module.exports = { handle, sendDueBreaking };
