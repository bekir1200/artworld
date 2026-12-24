require('./config/env');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { handleApi, isAuthenticated } = require('./routes/api');
const { servePublicPage, sendNotFound } = require('./routes/public-pages');
const { serveMedia } = require('./routes/media');
const { serveVideoFile } = require('./routes/video-serve');
const { cspHeaders } = require('./routes/security-headers');
const { runScheduledTasks, publishDueContentThrottled } = require('./routes/scheduled-tasks');

// İstek işleyicisi: hem yerel sunucu (server.js) hem Vercel (api/index.js) bunu kullanır.
const publicDir = path.join(__dirname, 'public');
const contentTypes = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json; charset=utf-8'
};

function sendText(res, status, text) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(text);
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function serveStatic(req, res, pathname) {
  let requested;
  if (pathname === '/yonetim' || pathname === '/yonetim/') {
    if (!await isAuthenticated(req)) {
      res.writeHead(302, { Location: '/giris', 'Cache-Control': 'no-store' });
      return res.end();
    }
    requested = 'yonetim.html';
  } else if (pathname === '/yonetim.html') {
    if (!await isAuthenticated(req)) {
      res.writeHead(302, { Location: '/giris', 'Cache-Control': 'no-store' });
      return res.end();
    }
    requested = 'yonetim.html';
  } else if (pathname === '/giris' || pathname === '/giris/') {
    if (await isAuthenticated(req)) {
      res.writeHead(302, { Location: '/yonetim', 'Cache-Control': 'no-store' });
      return res.end();
    }
    requested = 'giris.html';
  } else if (pathname === '/sifremi-unuttum') {
    // Sayfa göreli yollar (styles.css, password-reset.js) kullandığı için yalnız eğik çizgisiz adres eşlenir.
    requested = 'sifremi-unuttum.html';
  } else if (pathname === '/sifre-sifirla') {
    requested = 'sifre-sifirla.html';
  } else {
    requested = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  }

  const file = path.resolve(publicDir, requested);
  if (!file.startsWith(publicDir + path.sep)) return sendText(res, 403, 'Erişim reddedildi.');
  // CSS/JS/görsel dosyaları için ETag: tarayıcı her ziyarette dosyayı yeniden indirmez, değişmediyse 304 alır.
  const stat = await fs.promises.stat(file).catch(() => null);
  const etag = stat && stat.isFile() ? `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"` : '';
  const cacheable = !pathname.startsWith('/yonetim') && !pathname.startsWith('/giris') && path.extname(file) !== '.html';
  if (etag && cacheable && req.headers['if-none-match'] === etag) {
    res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache' });
    return res.end();
  }
  fs.readFile(file, (error, data) => {
    if (error) {
      // Dosya istekleri (.css, .png …) düz metin; sayfa adresleri site iskeletli bulunamadı sayfası alır.
      if (!/\.[a-z0-9]+$/i.test(pathname) && req.method === 'GET') return sendNotFound(res);
      return sendText(res, 404, 'Sayfa bulunamadı.');
    }
    res.writeHead(200, {
      'Content-Type': contentTypes[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': pathname.startsWith('/yonetim') || pathname.startsWith('/giris') ? 'no-store' : 'no-cache',
      ...(etag && cacheable ? { ETag: etag } : {}),
      'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'strict-origin-when-cross-origin',
      ...(path.extname(file) === '.html' ? cspHeaders('DENY') : {})
    });
    res.end(data);
  });
}

// Zamanlanmış işler (planlı yayın, içerik botları). Vercel'de dış bir zamanlayıcı bu adresi çağırır.
// Yetki: Authorization: Bearer <CRON_SECRET>. Vercel Cron bu başlığı kendisi ekler.
async function handleCron(req, res) {
  const secret = process.env.CRON_SECRET || '';
  if (!secret || req.headers.authorization !== `Bearer ${secret}`) return sendText(res, 401, 'Yetkisiz.');
  const result = await runScheduledTasks();
  return sendJson(res, 200, { ok: true, ...result });
}

// Vercel yönlendirmesi (vercel.json) istekleri /api/index?path=<yol> adresine çevirir; gerçek yol burada geri yüklenir.
function restoreVercelPath(req) {
  const url = new URL(req.url, 'http://vercel.local');
  if (url.pathname !== '/api/index') return;
  const original = url.searchParams.get('path') || '';
  url.searchParams.delete('path');
  req.url = `/${original}${url.search}`;
}

// Metin yanıtları (HTML, CSS, JS, JSON, SVG) sıkıştırılır. Vercel bunu kendisi yaptığı için yalnız kendi sunucumuzda açık.
const COMPRESSIBLE = /^(text\/|application\/(json|javascript|xml|rss\+xml|manifest\+json)|image\/svg\+xml)/i;
function enableCompression(req, res) {
  if (process.env.VERCEL || req.method === 'HEAD') return;
  const accept = String(req.headers['accept-encoding'] || '');
  const encoding = /\bbr\b/.test(accept) ? 'br' : /\bgzip\b/.test(accept) ? 'gzip' : '';
  if (!encoding) return;
  const originalWriteHead = res.writeHead;
  const originalWrite = res.write;
  const originalEnd = res.end;
  let stream = null;
  res.writeHead = function writeHead(status, ...rest) {
    const headers = rest.find((item) => item && typeof item === 'object' && !Array.isArray(item)) || {};
    for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
    const type = String(res.getHeader('content-type') || '');
    if (status === 200 && COMPRESSIBLE.test(type) && !res.getHeader('content-encoding')) {
      res.removeHeader('content-length');
      res.setHeader('Content-Encoding', encoding);
      res.setHeader('Vary', 'Accept-Encoding');
      stream = encoding === 'br'
        ? zlib.createBrotliCompress({ params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } })
        : zlib.createGzip({ level: 6 });
      stream.on('data', (chunk) => originalWrite.call(res, chunk));
      stream.on('end', () => originalEnd.call(res));
      stream.on('error', () => res.destroy());
    }
    return originalWriteHead.call(res, status);
  };
  res.write = function write(chunk, ...rest) {
    if (!res.headersSent) res.writeHead(res.statusCode || 200);
    return stream ? stream.write(chunk, ...rest.filter((item) => typeof item === 'string')) : originalWrite.call(res, chunk, ...rest);
  };
  res.end = function end(chunk, ...rest) {
    if (typeof chunk === 'function') { rest.unshift(chunk); chunk = undefined; }
    if (!res.headersSent) res.writeHead(res.statusCode || 200);
    if (!stream) return originalEnd.call(res, chunk, ...rest);
    if (chunk !== undefined && chunk !== null) stream.end(chunk);
    else stream.end();
    return res;
  };
}

async function handleRequest(req, res) {
  try {
    restoreVercelPath(req);
    enableCompression(req, res);
    const requestUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (requestUrl.pathname === '/api/cron/run') return await handleCron(req, res);
    if (requestUrl.pathname.startsWith('/api/')) return await handleApi(req, res, requestUrl.pathname, requestUrl);
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(res, 405, 'Bu istek yöntemi desteklenmiyor.');
    let pathname;
    try { pathname = decodeURIComponent(requestUrl.pathname); } catch { return sendText(res, 400, 'Adres biçimi geçersiz.'); }
    if (await serveMedia(req, res, pathname, requestUrl.searchParams)) return;
    if (await serveVideoFile(req, res, pathname, isAuthenticated)) return;
    // Zamanı gelmiş planlı haber/içerik varsa sayfa çizilmeden önce yayına alınır (dakikada en fazla bir kontrol).
    await publishDueContentThrottled();
    if (await servePublicPage(req, res, pathname, requestUrl)) return;
    await serveStatic(req, res, pathname);
  } catch (error) {
    console.error('Sunucu hatası:', error.message);
    if (!res.headersSent) sendText(res, 500, 'Sunucu isteği tamamlayamadı.');
  }
}

module.exports = { handleRequest };
