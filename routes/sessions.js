'use strict';
/* Oturumlar ve parola değişikliği.
   Hesabım (her personel):  POST /api/account/password        → mevcut parolayla yeni parola; diğer cihazlardaki
                                                                oturumlar kapanır, bu oturum açık kalır.
                            GET  /api/account/sessions        → kendi açık oturumları
                            POST /api/account/sessions/revoke-others
   Yönetici:                GET  /api/admin/sessions          → tüm açık oturumlar
                            DELETE /api/admin/sessions/:id    → tek oturumu kapatır
                            POST /api/admin/sessions/user/:id/revoke → kişinin bütün oturumlarını kapatır
   Oturum kimliği getSession'dan gelir (user.session_id). */

const pool = require('../db/pool');
const { hashPassword, verifyPassword } = require('../auth/password');

const MIN_PASSWORD = 6;
const MAX_PASSWORD = 256;

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function readJson(req, limit = 4000) {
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

// Tarayıcı / işletim sistemi: listede "Chrome · Windows" gibi kısa ad.
function deviceLabel(ua) {
  const s = String(ua || '');
  if (!s) return 'Bilinmeyen cihaz';
  const browser = /Edg\//.test(s) ? 'Edge' : /OPR\/|Opera/.test(s) ? 'Opera' : /SamsungBrowser/.test(s) ? 'Samsung İnternet'
    : /Firefox\//.test(s) ? 'Firefox' : /Chrome\//.test(s) ? 'Chrome' : /Safari\//.test(s) ? 'Safari' : 'Tarayıcı';
  const os = /iPhone/.test(s) ? 'iPhone' : /iPad/.test(s) ? 'iPad' : /Android/.test(s) ? 'Android' : /Windows/.test(s) ? 'Windows'
    : /Mac OS X|Macintosh/.test(s) ? 'Mac' : /Linux/.test(s) ? 'Linux' : '';
  return os ? `${browser} · ${os}` : browser;
}

function sessionView(row, currentId) {
  return {
    id: row.id,
    userId: row.user_id,
    displayName: row.display_name,
    email: row.email,
    role: row.role,
    device: deviceLabel(row.user_agent),
    ip: row.ip_address || null,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    expiresAt: row.expires_at,
    current: String(row.id) === String(currentId)
  };
}

const SESSION_SELECT = `SELECT s.id, s.user_id, s.ip_address, s.user_agent, s.created_at, s.last_seen_at, s.expires_at,
                               u.display_name, u.email, u.role
                          FROM user_sessions s JOIN users u ON u.id = s.user_id
                         WHERE s.expires_at > NOW()`;

async function audit(actorId, action, entityId, data) {
  await pool.query(
    `INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, after_data) VALUES ($1, $2, 'user_session', $3, $4::jsonb)`,
    [actorId, action, entityId, JSON.stringify(data || {})]
  ).catch(() => {});
}

async function changeOwnPassword(user, req, res) {
  const input = await readJson(req);
  const current = typeof input.currentPassword === 'string' ? input.currentPassword : '';
  const next = typeof input.newPassword === 'string' ? input.newPassword : '';
  if (!current) throw httpError(400, 'Mevcut parolanızı girin.');
  if (next.length < MIN_PASSWORD || next.length > MAX_PASSWORD) throw httpError(400, `Yeni parola ${MIN_PASSWORD}-${MAX_PASSWORD} karakter olmalı.`);
  if (next === current) throw httpError(400, 'Yeni parola mevcut paroladan farklı olmalı.');
  const { rows } = await pool.query('SELECT password_hash FROM users WHERE id = $1 AND is_active = TRUE', [user.id]);
  if (!rows[0] || current.length > MAX_PASSWORD || !(await verifyPassword(current, rows[0].password_hash))) {
    throw httpError(400, 'Mevcut parola hatalı.');
  }
  const passwordHash = await hashPassword(next);
  const client = await pool.connect();
  let revoked = 0;
  try {
    await client.query('BEGIN');
    await client.query('UPDATE users SET password_hash = $2, updated_at = NOW() WHERE id = $1', [user.id, passwordHash]);
    const del = await client.query('DELETE FROM user_sessions WHERE user_id = $1 AND id <> $2', [user.id, user.session_id]);
    revoked = del.rowCount;
    await client.query('UPDATE password_resets SET used_at = NOW() WHERE user_id = $1 AND used_at IS NULL', [user.id]);
    await client.query(
      `INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, after_data) VALUES ($1, 'auth.password_changed', 'user', $1, $2::jsonb)`,
      [user.id, JSON.stringify({ sessionsRevoked: revoked })]
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  sendJson(res, 200, { ok: true, sessionsRevoked: revoked });
}

async function handleAccount(user, req, res, method, rest) {
  if (!user) throw httpError(401, 'Oturum açmanız gerekiyor.');
  if (rest === '/password' && method === 'POST') return changeOwnPassword(user, req, res);
  if (rest === '/sessions' && method === 'GET') {
    const { rows } = await pool.query(`${SESSION_SELECT} AND s.user_id = $1 ORDER BY s.last_seen_at DESC`, [user.id]);
    return sendJson(res, 200, { sessions: rows.map((r) => sessionView(r, user.session_id)) });
  }
  if (rest === '/sessions/revoke-others' && method === 'POST') {
    const del = await pool.query('DELETE FROM user_sessions WHERE user_id = $1 AND id <> $2', [user.id, user.session_id]);
    await audit(user.id, 'auth.sessions_revoked', null, { scope: 'own-others', count: del.rowCount });
    return sendJson(res, 200, { revoked: del.rowCount });
  }
  return false;
}

async function handleAdmin(user, req, res, method, rest) {
  if (!user) throw httpError(401, 'Oturum açmanız gerekiyor.');
  if (user.role !== 'admin') throw httpError(403, 'Açık oturumları yalnız yönetici görebilir.');
  if ((rest === '' || rest === '/') && method === 'GET') {
    const { rows } = await pool.query(`${SESSION_SELECT} ORDER BY s.last_seen_at DESC LIMIT 500`);
    return sendJson(res, 200, { sessions: rows.map((r) => sessionView(r, user.session_id)) });
  }
  const one = /^\/(\d{1,18})$/.exec(rest);
  if (one && method === 'DELETE') {
    const { rows } = await pool.query('DELETE FROM user_sessions WHERE id = $1 RETURNING user_id', [one[1]]);
    if (!rows[0]) throw httpError(404, 'Oturum bulunamadı ya da zaten kapanmış.');
    await audit(user.id, 'auth.session_revoked', one[1], { userId: rows[0].user_id });
    return sendJson(res, 200, { revoked: 1, current: String(one[1]) === String(user.session_id) });
  }
  const byUser = /^\/user\/(\d{1,18})\/revoke$/.exec(rest);
  if (byUser && method === 'POST') {
    // Kendi hesabı için "tümünü kapat" bu oturumu açık bırakır.
    const keep = String(byUser[1]) === String(user.id) ? user.session_id : null;
    const del = await pool.query('DELETE FROM user_sessions WHERE user_id = $1 AND ($2::bigint IS NULL OR id <> $2)', [byUser[1], keep]);
    await audit(user.id, 'auth.sessions_revoked', null, { userId: byUser[1], count: del.rowCount });
    return sendJson(res, 200, { revoked: del.rowCount });
  }
  return false;
}

async function handle(user, req, res, method, pathname, url, ctx) {
  let result = false;
  try {
    if (pathname.startsWith('/api/account/')) {
      if (method !== 'GET' && ctx && typeof ctx.checkSameOrigin === 'function') ctx.checkSameOrigin(req);
      result = await handleAccount(user, req, res, method, pathname.slice('/api/account'.length));
    } else if (pathname === '/api/admin/sessions' || pathname.startsWith('/api/admin/sessions/')) {
      result = await handleAdmin(user, req, res, method, pathname.slice('/api/admin/sessions'.length));
    } else {
      return false;
    }
  } catch (error) {
    if (error.status) { sendJson(res, error.status, { error: error.message }); return true; }
    throw error;
  }
  return result !== false;
}

module.exports = { handle, deviceLabel };
