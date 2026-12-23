'use strict';

// Admin tarafından yönetilen modüllerin (galeri, video, köşe yazıları, sayfalar,
// resmi ilanlar, burçlar, ziyaretçi haberleri, yorumlar, footer linkleri) okur tarafı.
// Yazma/moderasyon işlemleri api.js ve ilgili route dosyalarında kalır.

const { loadLeague, loadTurkishEurope, leagueList } = require('./football');
const footballHtml = require('./football-html');
const { youtubeId } = require('./youtube');
const { videoPlayerHtml } = require('./video-serve');
const pool = require('../db/pool');

const NOT_FOUND = Symbol('not-found');
const FOOTER_CACHE_TTL_MS = 60_000;
const ANNOUNCEMENT_VISIBLE_SQL = `
  status = 'published'
  AND (publish_at IS NULL OR publish_at <= NOW())
  AND (ends_at IS NULL OR ends_at > NOW())`;
// Arşiv: yayından kaldırılan (arşivlenen) ya da bitiş tarihi geçen ilanlar sitede "Arşiv" altında kalır.
// Hiç yayına girmemiş taslaklar arşive düşmez.
const ANNOUNCEMENT_ARCHIVE_SQL = `
  (status = 'archived' OR (status = 'published' AND ends_at IS NOT NULL AND ends_at <= NOW()))
  AND (publish_at IS NULL OR publish_at <= NOW())`;

let footerHtml = '';
let footerLoadedAt = 0;

// ---------------------------------------------------------------------------
// Yardımcılar
// ---------------------------------------------------------------------------

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[char]));
}

// Yalnızca https://, http:// veya tek "/" ile başlayan yerel yollar kabul edilir.
// Dönen değer ham (escape edilmemiş) URL'dir; çıktıda esc() ile kullanılmalıdır.
function cleanUrl(value) {
  const raw = String(value ?? '').trim();
  if (!raw || /[\s\u0000-\u001f]/.test(raw)) return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  if (raw.startsWith('/') && !/^\/[/\\]/.test(raw)) return raw;
  return '';
}

// Admin düz metin içerikleri: escape, boş satırla paragraf, tek satır sonu <br>.
function textToHtml(value) {
  const text = String(value ?? '').replace(/\r\n?/g, '\n').trim();
  if (!text) return '';
  return text
    .split(/\n\s*\n+/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => `<p>${esc(block).replace(/\n/g, '<br>')}</p>`)
    .join('');
}

function imageUrls(value) {
  return String(value ?? '')
    .split(/\r?\n/)
    .map((line) => cleanUrl(line))
    .filter(Boolean);
}

function formatDate(value) {
  const date = value ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString('tr-TR', {
    day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/Istanbul'
  });
}

function isoDate(value) {
  const date = value ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return '';
  return date.toISOString();
}

function normalizePath(pathname) {
  let path = String(pathname || '/');
  while (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
  return path;
}

function decodeSlug(raw) {
  try {
    const slug = decodeURIComponent(raw);
    if (!slug || slug.includes('/')) return null;
    return slug;
  } catch {
    return null;
  }
}

function hrefFor(prefix, slug) {
  return `${prefix}${encodeURIComponent(slug)}`;
}

function crumbs(trail) {
  const items = trail.map((item) => (item.href
    ? `<span>›</span><a href="${esc(item.href)}">${esc(item.label)}</a>`
    : `<span>›</span><span>${esc(item.label)}</span>`)).join('');
  return `<nav class="breadcrumbs" aria-label="Sayfa yolu"><a href="/">Ana sayfa</a>${items}</nav>`;
}

function layout({ trail, kicker, title, inner }) {
  return `<section class="corporate-page">${crumbs(trail)}${kicker ? `<span class="section-kicker">${esc(kicker)}</span>` : ''}<h1>${esc(title)}</h1>${inner}</section>`;
}

function emptyState(message) {
  return `<p class="public-empty">${esc(message)}</p>`;
}

function hpField() {
  return '<div class="hp-field" aria-hidden="true"><label>Web sitesi<input name="website" tabindex="-1" autocomplete="off"></label></div>';
}

function notFoundPage() {
  return NOT_FOUND;
}

// Modül açık mı? Ayar okunamazsa veya yoksa 'on' kabul edilir.
async function moduleOn(key) {
  try {
    const { getSettings } = require('./settings-store');
    const settings = await getSettings();
    return !settings || settings[key] !== 'off';
  } catch {
    return true;
  }
}

// ---------------------------------------------------------------------------
// Footer önbelleği
// ---------------------------------------------------------------------------

function footerColumn(title, links) {
  const items = links
    .map((link) => `<a href="${esc(link.href)}">${esc(link.label)}</a>`)
    .join('');
  return `<div class="footer-column"><b>${esc(String(title).toLocaleUpperCase('tr-TR'))}</b>${items}</div>`;
}

function buildFooterHtml(categories, rows) {
  const links = rows
    .map((row) => ({
      categoryId: row.category_id == null ? null : Number(row.category_id),
      label: String(row.label ?? '').trim(),
      href: cleanUrl(row.url)
    }))
    .filter((link) => link.label && link.href);

  const knownIds = new Set(categories.map((category) => Number(category.id)));
  let html = '';

  for (const category of categories) {
    const items = links.filter((link) => link.categoryId === Number(category.id));
    if (items.length) html += footerColumn(category.name, items);
  }

  const orphans = links.filter((link) => link.categoryId == null || !knownIds.has(link.categoryId));
  if (orphans.length) html += footerColumn('Bağlantılar', orphans);

  return html;
}

async function refreshFooterCache() {
  if (Date.now() - footerLoadedAt < FOOTER_CACHE_TTL_MS) return;
  try {
    const [categories, links] = await Promise.all([
      pool.query('SELECT id, name FROM link_categories ORDER BY sort_order ASC, id ASC'),
      pool.query('SELECT category_id, label, url FROM footer_links ORDER BY sort_order ASC, id ASC')
    ]);
    footerHtml = buildFooterHtml(categories.rows, links.rows);
    footerLoadedAt = Date.now();
  } catch (error) {
    // Hata durumunda eski önbellek korunur; tekrar denemeden önce 60 sn beklenir.
    footerLoadedAt = Date.now();
    console.error('Footer linkleri yenilenemedi, önceki önbellek kullanılıyor:', error.message);
  }
}

function footerLinksHtml() {
  return footerHtml;
}

// ---------------------------------------------------------------------------
// Yorumlar (haber detay sayfası)
// ---------------------------------------------------------------------------

async function renderComments(articleId) {
  const id = Number(articleId);
  if (!Number.isInteger(id) || id <= 0) return '';
  if (!(await moduleOn('module.comments'))) return '';

  let rows = [];
  try {
    const result = await pool.query(
      `SELECT author_name, body, created_at
         FROM comments
        WHERE article_id = $1 AND status = 'approved'
        ORDER BY created_at ASC, id ASC`,
      [id]
    );
    rows = result.rows;
  } catch (error) {
    console.error('Yorumlar yüklenemedi:', error.message);
    rows = [];
  }

  const list = rows.length
    ? `<ol class="comment-list">${rows.map((row) => `<li class="comment"><strong>${esc(row.author_name)}</strong> <time datetime="${esc(isoDate(row.created_at))}">${esc(formatDate(row.created_at))}</time><p>${esc(row.body).replace(/\r?\n/g, '<br>')}</p></li>`).join('')}</ol>`
    : emptyState('Bu habere henüz yorum yapılmamış.');

  return `<section class="article-comments" id="yorumlar"><h2>Yorumlar (${rows.length})</h2>${list}<form data-comment-form data-article-id="${id}" novalidate><label for="comment-name-${id}">Adınız <span aria-hidden="true">*</span></label><input id="comment-name-${id}" name="name" type="text" required maxlength="120" autocomplete="name"><label for="comment-email-${id}">E-posta (isteğe bağlı)</label><input id="comment-email-${id}" name="email" type="email" maxlength="200" autocomplete="email"><small>E-posta adresiniz yayımlanmaz.</small><label for="comment-body-${id}">Yorumunuz <span aria-hidden="true">*</span></label><textarea id="comment-body-${id}" name="body" rows="5" required maxlength="2000"></textarea>${hpField()}<label class="form-consent"><input type="checkbox" name="consent" required> Adımın ve yorumumun yayımlanmasını kabul ediyorum.</label><button type="submit">Yorumu gönder</button><p data-form-status role="status" aria-live="polite"></p><small>Yorumlar editör onayından sonra yayımlanır.</small></form></section>`;
}

// ---------------------------------------------------------------------------
// Sayfa işleyicileri. Dönüş: { title, description, bodyHtml } | NOT_FOUND | null (false)
// ---------------------------------------------------------------------------

async function listGalleries() {
  const { rows } = await pool.query(`
    SELECT g.id, g.title, COALESCE(g.slug, g.id::text) AS slug, g.image_urls, c.name AS category_name
      FROM galleries g
      LEFT JOIN gallery_categories c ON c.id = g.category_id
     WHERE g.status = 'published'
     ORDER BY g.created_at DESC, g.id DESC`);

  const cards = rows.map((row) => {
    const images = imageUrls(row.image_urls);
    const cover = images[0] ? `<img src="${esc(images[0])}" alt="${esc(row.title)}" loading="lazy">` : '';
    const kicker = row.category_name ? `<span class="section-kicker">${esc(row.category_name)}</span>` : '';
    return `<article class="news-card gallery-card"><a href="${esc(hrefFor('/galeri/', row.slug))}">${cover}<div>${kicker}<h2>${esc(row.title)}</h2><p>${images.length} fotoğraf</p></div></a></article>`;
  });

  return {
    title: 'Galeriler',
    description: 'Art World TV foto galerileri.',
    bodyHtml: layout({
      trail: [{ label: 'Galeriler' }],
      kicker: 'FOTOĞRAF',
      title: 'Galeriler',
      inner: cards.length ? `<div class="gallery-grid">${cards.join('')}</div>` : emptyState('Henüz yayımlanmış galeri bulunmuyor.')
    })
  };
}

async function galleryDetail(slug) {
  const { rows } = await pool.query(`
    SELECT g.title, g.description, g.image_urls, c.name AS category_name
      FROM galleries g
      LEFT JOIN gallery_categories c ON c.id = g.category_id
     WHERE g.status = 'published' AND COALESCE(g.slug, g.id::text) = $1
     LIMIT 1`, [slug]);
  const row = rows[0];
  if (!row) return notFoundPage();

  const images = imageUrls(row.image_urls);
  const grid = images.length
    ? `<div class="gallery-grid">${images.map((src) => `<figure><img src="${esc(src)}" alt="${esc(row.title)}" loading="lazy"></figure>`).join('')}</div>`
    : emptyState('Bu galeride henüz fotoğraf yok.');

  return {
    title: row.title,
    description: row.description || '',
    bodyHtml: layout({
      trail: [{ label: 'Galeriler', href: '/galeri' }, { label: row.title }],
      kicker: row.category_name || 'FOTOĞRAF',
      title: row.title,
      inner: `${textToHtml(row.description)}${grid}`
    })
  };
}

function videoCard(row, kickerText) {
  const id = youtubeId(row.youtube_url);
  const thumbSrc = row.poster_key ? `/media/${row.poster_key}` : (id ? `https://i.ytimg.com/vi/${id}/hqdefault.jpg` : '');
  const thumb = thumbSrc ? `<img src="${esc(thumbSrc)}" alt="${esc(row.title)}" loading="lazy">` : '';
  const kicker = kickerText ? `<small>${esc(kickerText)}</small>` : '';
  return `<article class="video-card"><a href="${esc(hrefFor('/video/', row.slug))}">${thumb}<span class="play" aria-hidden="true">▶</span>${kicker}<h2>${esc(row.title)}</h2></a></article>`;
}

async function listVideos() {
  const { rows } = await pool.query(`
    SELECT v.title, COALESCE(v.slug, v.id::text) AS slug, v.youtube_url, c.name AS category_name, pm.storage_key AS poster_key
      FROM videos v
      LEFT JOIN video_categories c ON c.id = v.category_id
      LEFT JOIN video_files vf ON vf.id = v.video_file_id AND vf.is_complete
      LEFT JOIN media_assets pm ON pm.id = vf.poster_media_id
     WHERE v.status = 'published'
     ORDER BY v.created_at DESC, v.id DESC`);

  const cards = rows.map((row) => videoCard(row, row.category_name));

  return {
    title: 'Videolar',
    description: 'Art World TV video arşivi.',
    bodyHtml: layout({
      trail: [{ label: 'Videolar' }],
      kicker: 'VİDEO',
      title: 'Videolar',
      inner: cards.length ? `<div class="video-grid">${cards.join('')}</div>` : emptyState('Henüz yayımlanmış video bulunmuyor.')
    })
  };
}

async function videoDetail(slug) {
  // Sayfa her açıldığında görüntülenme sayısı bir artar (haber sayfasıyla aynı).
  const { rows } = await pool.query(`
    WITH hit AS (
      UPDATE videos SET views_count = views_count + 1
       WHERE id = (SELECT id FROM videos WHERE status = 'published' AND COALESCE(slug, id::text) = $1 LIMIT 1)
       RETURNING id, title, youtube_url, description, category_id, views_count, video_file_id, program_host_id
    )
    SELECT hit.title, hit.youtube_url, hit.description, hit.views_count, c.name AS category_name,
           vf.storage_key AS file_key, pm.storage_key AS poster_key,
           ph.program_title, CASE WHEN ph.is_active THEN ph.slug END AS program_slug
      FROM hit
      LEFT JOIN video_categories c ON c.id = hit.category_id
      LEFT JOIN program_hosts ph ON ph.id = hit.program_host_id
      LEFT JOIN video_files vf ON vf.id = hit.video_file_id AND vf.is_complete
      LEFT JOIN media_assets pm ON pm.id = vf.poster_media_id`, [slug]);
  const row = rows[0];
  if (!row) return notFoundPage();

  const id = youtubeId(row.youtube_url);
  let player = '';
  // Yüklenmiş video dosyası varsa o oynatılır; yoksa YouTube.
  if (row.file_key) {
    player = videoPlayerHtml(row.file_key, row.poster_key ? `/media/${row.poster_key}` : '', row.title);
  } else if (id) {
    player = `<div class="video-embed"><iframe src="https://www.youtube-nocookie.com/embed/${esc(id)}" title="${esc(row.title)}" allowfullscreen loading="lazy" referrerpolicy="strict-origin-when-cross-origin"></iframe></div>`;
  } else {
    const link = cleanUrl(row.youtube_url);
    if (link) {
      player = `<p><a class="text-link" href="${esc(link)}" target="_blank" rel="noopener noreferrer">Videoyu YouTube'da izle</a></p>`;
    }
  }

  return {
    title: row.title,
    description: row.description || '',
    bodyHtml: layout({
      trail: row.program_slug
        ? [{ label: 'Programlar', href: '/programlar' }, { label: row.program_title, href: hrefFor('/program/', row.program_slug) }, { label: row.title }]
        : [{ label: 'Videolar', href: '/video' }, { label: row.title }],
      kicker: row.program_title || row.category_name || 'VİDEO',
      title: row.title,
      inner: `${player}${Number(row.views_count) > 0 ? `<p class="meta">${esc(Number(row.views_count).toLocaleString('tr-TR'))} görüntülenme</p>` : ''}${textToHtml(row.description)}`
    })
  };
}

// ---------------------------------------------------------------------------
// Programlar: ana sayfadaki programcı kartlarının açtığı sayfalar
// ---------------------------------------------------------------------------

function programPhoto(row, name) {
  return row.storage_key
    ? `<img class="author-photo" src="/media/${esc(row.storage_key)}" alt="${esc(name)}" loading="lazy">`
    : `<span class="author-photo author-initial" aria-hidden="true">${esc(String(name || '?').trim().charAt(0).toLocaleUpperCase('tr-TR'))}</span>`;
}

async function listPrograms() {
  const { rows } = await pool.query(`
    SELECT ph.slug, ph.name, ph.program_title, ph.schedule_text, m.storage_key,
           (SELECT count(*)::int FROM videos v WHERE v.program_host_id = ph.id AND v.status = 'published') AS video_count
      FROM program_hosts ph LEFT JOIN media_assets m ON m.id = ph.photo_media_id
     WHERE ph.is_active AND ph.slug IS NOT NULL
     ORDER BY ph.sort_order, ph.id`);
  const html = rows.map((row) => `<a class="program-tile" href="${esc(hrefFor('/program/', row.slug))}">${programPhoto(row, row.name)}<span><strong>${esc(row.program_title)}</strong><small>${esc(row.name)}${row.schedule_text ? ` · ${esc(row.schedule_text)}` : ''}</small><small>${row.video_count ? `${row.video_count} bölüm` : 'Yakında'}</small></span></a>`).join('');
  return {
    title: 'Programlar',
    description: 'Art World TV programları ve yayın akışı.',
    bodyHtml: layout({
      trail: [{ label: 'Programlar' }],
      kicker: 'ART WORLD TV',
      title: 'Programlar',
      inner: html ? `<div class="program-tiles">${html}</div>` : emptyState('Henüz program eklenmedi.')
    })
  };
}

async function programDetail(slug) {
  const { rows } = await pool.query(`
    SELECT ph.id, ph.name, ph.program_title, ph.schedule_text, ph.description, ph.link_url, m.storage_key
      FROM program_hosts ph LEFT JOIN media_assets m ON m.id = ph.photo_media_id
     WHERE ph.is_active AND ph.slug = $1`, [slug]);
  const program = rows[0];
  if (!program) return notFoundPage();

  const { rows: videos } = await pool.query(`
    SELECT v.title, COALESCE(v.slug, v.id::text) AS slug, v.youtube_url, pm.storage_key AS poster_key,
           COALESCE(v.published_at, v.created_at) AS published_at
      FROM videos v
      LEFT JOIN video_files vf ON vf.id = v.video_file_id AND vf.is_complete
      LEFT JOIN media_assets pm ON pm.id = vf.poster_media_id
     WHERE v.program_host_id = $1 AND v.status = 'published'
     ORDER BY COALESCE(v.published_at, v.created_at) DESC, v.id DESC
     LIMIT 120`, [program.id]);

  const link = cleanUrl(program.link_url);
  const schedule = program.schedule_text ? `<p class="author-role">${esc(program.schedule_text)}</p>` : '';
  const head = `<div class="author-head program-head">${programPhoto(program, program.name)}<div><h2>${esc(program.name)}</h2>${schedule}</div></div>`;
  const about = program.description ? textToHtml(program.description) : '';
  const button = link ? `<p><a class="program-link" href="${esc(link)}"${/^https?:/i.test(link) ? ' target="_blank" rel="noopener noreferrer"' : ''}>Programa git</a></p>` : '';
  const cards = videos.map((row) => videoCard(row, formatDate(row.published_at)));
  const list = cards.length
    ? `<h2 class="program-episodes-title">Bölümler</h2><div class="video-grid">${cards.join('')}</div>`
    : emptyState('Bu programın henüz yayımlanmış bölümü yok.');

  return {
    title: program.program_title,
    description: program.description ? String(program.description).slice(0, 160) : `${program.program_title} — ${program.name}`,
    bodyHtml: layout({
      trail: [{ label: 'Programlar', href: '/programlar' }, { label: program.program_title }],
      kicker: 'PROGRAM',
      title: program.program_title,
      inner: `${head}${about}${button}${list}`
    })
  };
}

// ---------------------------------------------------------------------------
// Seri ilanlar: gazete sayfası gibi sütunlu küçük ilanlar (panelden girilir: routes/classifieds.js)
// ---------------------------------------------------------------------------

async function listClassifieds() {
  if (!(await moduleOn('module.classifieds'))) return null;
  const { CATEGORIES } = require('./classifieds');
  const { rows } = await pool.query(`
    SELECT ca.id, ca.category, ca.title, ca.body, ca.phone, ca.price, ca.location, ca.is_featured, m.storage_key
      FROM classified_ads ca LEFT JOIN media_assets m ON m.id = ca.photo_media_id
     WHERE ca.status = 'published'
       AND (ca.starts_at IS NULL OR ca.starts_at <= NOW())
       AND (ca.ends_at IS NULL OR ca.ends_at > NOW())
     ORDER BY ca.is_featured DESC, COALESCE(ca.starts_at, ca.created_at) DESC, ca.id DESC`);

  const groups = Object.keys(CATEGORIES).map((key) => ({ key, label: CATEGORIES[key], items: rows.filter((row) => row.category === key) }))
    .filter((group) => group.items.length);
  const ad = (row) => {
    const tel = String(row.phone || '').replace(/[^\d+]/g, '');
    const photo = row.storage_key ? `<img src="/media/${esc(row.storage_key)}?w=480" alt="" loading="lazy">` : '';
    const meta = [row.price ? `<b>${esc(row.price)}</b>` : '', row.location ? esc(row.location) : ''].filter(Boolean).join(' · ');
    return `<article class="cl-ad${row.is_featured ? ' cl-ad--featured' : ''}" id="ilan-${row.id}"><h3>${esc(row.title)}</h3>${photo}${row.body ? `<p>${esc(row.body)}</p>` : ''}${meta ? `<p class="cl-meta">${meta}</p>` : ''}${tel ? `<a class="cl-phone" href="tel:${esc(tel)}">☎ ${esc(row.phone)}</a>` : ''}</article>`;
  };
  const today = new Date().toLocaleDateString('tr-TR', { day: 'numeric', month: 'long', year: 'numeric', weekday: 'long', timeZone: 'Europe/Istanbul' });
  const chips = groups.map((group) => `<a href="#${group.key}">${esc(group.label)} <small>${group.items.length}</small></a>`).join('');
  const columns = groups.map((group) => `<section class="cl-cat"><h2 id="${group.key}">${esc(group.label)}</h2>${group.items.map(ad).join('')}</section>`).join('');

  return {
    title: 'Seri İlanlar',
    description: 'Art World TV seri ilanlar: emlak, vasıta, iş ilanları, satılık ve kiralık, hizmet ve diğer küçük ilanlar.',
    bodyHtml: layout({
      trail: [{ label: 'Seri İlanlar' }],
      kicker: 'İLAN',
      title: 'Seri İlanlar',
      inner: `<div class="cl-paper"><div class="cl-masthead"><span>${esc(today)}</span><span>${rows.length} ilan</span></div>${chips ? `<nav class="cl-cats" aria-label="İlan kategorileri">${chips}</nav>` : ''}${columns ? `<div class="cl-columns">${columns}</div>` : emptyState('Şu anda yayında seri ilan bulunmuyor.')}<p class="cl-note">İlan vermek için bize ulaşın: <a href="/iletisim">İletişim</a></p></div>`
    })
  };
}

async function listAuthors() {
  // Yazar profilleri (fotoğraf, ünvan, kısa biyografi) ve yazıları; profile bağlı olmayan eski yazılar yazar adına göre.
  const [{ rows: profiles }, { rows }] = await Promise.all([
    pool.query(`
      SELECT cs.id, cs.name, cs.title, cs.bio, m.storage_key
        FROM columnists cs LEFT JOIN media_assets m ON m.id = cs.photo_media_id
       WHERE cs.is_active
       ORDER BY cs.sort_order, lower(cs.name), cs.id`),
    pool.query(`
      SELECT title, COALESCE(slug, id::text) AS slug, author_name, columnist_id,
             COALESCE(published_at, created_at) AS published_at
        FROM columns
       WHERE status = 'published'
       ORDER BY COALESCE(published_at, created_at) DESC NULLS LAST, id DESC`)
  ]);

  const groups = new Map();
  for (const profile of profiles) groups.set(`p${profile.id}`, { profile, name: profile.name, items: [] });
  for (const row of rows) {
    const key = row.columnist_id && groups.has(`p${row.columnist_id}`) ? `p${row.columnist_id}` : `n${String(row.author_name).toLocaleLowerCase('tr-TR')}`;
    if (!groups.has(key)) groups.set(key, { profile: null, name: row.author_name, items: [] });
    groups.get(key).items.push(row);
  }

  const html = [...groups.values()].map(({ profile, name, items }) => {
    const photo = profile && profile.storage_key
      ? `<img class="author-photo" src="/media/${esc(profile.storage_key)}" alt="${esc(name)}" loading="lazy">`
      : `<span class="author-photo author-initial" aria-hidden="true">${esc(String(name).trim().charAt(0).toLocaleUpperCase('tr-TR'))}</span>`;
    const role = profile && profile.title ? `<p class="author-role">${esc(profile.title)}</p>` : '';
    const bio = profile && profile.bio ? `<p class="author-bio">${esc(profile.bio)}</p>` : '';
    const list = items.length
      ? `<ul class="author-articles">${items.map((item) => {
        const date = formatDate(item.published_at);
        return `<li><a class="text-link" href="${esc(hrefFor('/yazi/', item.slug))}">${esc(item.title)}</a>${date ? ` <span class="meta">${esc(date)}</span>` : ''}</li>`;
      }).join('')}</ul>`
      : '<p class="meta">Henüz yayımlanmış yazısı yok.</p>';
    return `<section class="author-group"${profile ? ` id="yazar-${profile.id}"` : ''}><div class="author-head">${photo}<div><h2>${esc(name)}</h2>${role}</div></div>${bio}${list}</section>`;
  }).join('');

  return {
    title: 'Yazarlar',
    description: 'Art World TV köşe yazarları ve yazıları.',
    bodyHtml: layout({
      trail: [{ label: 'Yazarlar' }],
      kicker: 'KÖŞE YAZILARI',
      title: 'Yazarlar',
      inner: html || emptyState('Henüz yayımlanmış yazı bulunmuyor.')
    })
  };
}

async function columnDetail(slug) {
  // Sayfa her açıldığında görüntülenme sayısı bir artar (haber sayfasıyla aynı).
  const { rows } = await pool.query(`
    UPDATE columns SET views_count = views_count + 1
     WHERE id = (SELECT id FROM columns WHERE status = 'published' AND COALESCE(slug, id::text) = $1 LIMIT 1)
     RETURNING title, author_name, summary, body, COALESCE(published_at, created_at) AS published_at, views_count`, [slug]);
  const row = rows[0];
  if (!row) return notFoundPage();

  const date = formatDate(row.published_at);
  const views = Number(row.views_count) > 0 ? `<i>·</i>${esc(Number(row.views_count).toLocaleString('tr-TR'))} görüntülenme` : '';
  const meta = `<p class="meta">${esc(row.author_name)}${date ? `<i>·</i>${esc(date)}` : ''}${views}</p>`;
  const summary = row.summary ? `<p class="lead">${esc(row.summary)}</p>` : '';

  return {
    title: row.title,
    description: row.summary || '',
    bodyHtml: layout({
      trail: [{ label: 'Yazarlar', href: '/yazarlar' }, { label: row.title }],
      kicker: 'KÖŞE YAZISI',
      title: row.title,
      inner: `${meta}${summary}<article class="column-body">${textToHtml(row.body)}</article>`
    })
  };
}

function staticPageResult(row, trailLabel, trailHref) {
  return {
    title: row.title,
    description: '',
    bodyHtml: layout({
      trail: [{ label: trailLabel, href: trailHref }, { label: row.title }],
      kicker: '',
      title: row.title,
      inner: `<article class="static-body">${textToHtml(row.content) || emptyState('Bu sayfanın içeriği henüz eklenmemiş.')}</article>`
    })
  };
}

async function staticDetail(slug) {
  const { rows } = await pool.query(`
    SELECT title, content
      FROM static_pages
     WHERE status = 'published' AND COALESCE(slug, id::text) = $1
     LIMIT 1`, [slug]);
  if (!rows[0]) return notFoundPage();
  return staticPageResult(rows[0], 'Sayfalar', null);
}

// /hakkimizda: yayımlanmış 'hakkimizda' sayfası yoksa null döner (kurumsal sayfa devreye girer).
async function aboutPage() {
  const { rows } = await pool.query(`
    SELECT title, content
      FROM static_pages
     WHERE slug = 'hakkimizda' AND status = 'published'
     LIMIT 1`);
  if (!rows[0]) return null;
  return staticPageResult(rows[0], 'Kurumsal', null);
}

async function listAnnouncements() {
  // Modül Ayarları → Resmi İlanlar pasifse sayfa yok (null → serve false → 404).
  if (!(await moduleOn('module.announcements'))) return null;
  const { rows } = await pool.query(`
    SELECT title, COALESCE(slug, id::text) AS slug, ilan_no,
           COALESCE(publish_at, created_at) AS dated
      FROM announcements
     WHERE ${ANNOUNCEMENT_VISIBLE_SQL}
     ORDER BY COALESCE(publish_at, created_at) DESC, id DESC`);

  const { rows: archived } = await pool.query(`
    SELECT title, COALESCE(slug, id::text) AS slug, ilan_no,
           COALESCE(publish_at, created_at) AS dated, ends_at
      FROM announcements
     WHERE ${ANNOUNCEMENT_ARCHIVE_SQL}
     ORDER BY COALESCE(ends_at, updated_at) DESC, id DESC
     LIMIT 200`);

  const card = (row, ended) => {
    const date = formatDate(row.dated);
    const end = ended && row.ends_at ? ` <i>·</i> Bitiş: ${esc(formatDate(row.ends_at))}` : '';
    return `<article class="news-card"><div><h2><a href="${esc(hrefFor('/resmi-ilanlar/', row.slug))}">${esc(row.title)}</a></h2><p class="meta">${row.ilan_no ? `İlan No: ${esc(row.ilan_no)}` : ''}${row.ilan_no && date ? '<i>·</i>' : ''}${esc(date)}${end}</p></div></article>`;
  };
  const items = rows.map((row) => card(row, false));
  const archive = archived.length
    ? `<section class="announcement-archive" id="arsiv"><h2>Arşiv</h2><p class="meta">Yayın süresi sona eren ya da yayından kaldırılan ilanlar.</p><div class="news-list">${archived.map((row) => card(row, true)).join('')}</div></section>`
    : '';

  return {
    title: 'Resmi ilanlar',
    description: 'Resmi ilan ve duyurular.',
    bodyHtml: layout({
      trail: [{ label: 'Resmi ilanlar' }],
      kicker: 'RESMİ İLANLAR',
      title: 'Resmi ilanlar',
      inner: (items.length ? `<div class="news-list">${items.join('')}</div>` : emptyState('Şu anda yayında resmi ilan bulunmuyor.')) + archive
    })
  };
}

async function announcementDetail(slug) {
  if (!(await moduleOn('module.announcements'))) return null;
  const { rows } = await pool.query(`
    SELECT title, ilan_no, body, attachment_url, publish_at, created_at, ends_at,
           NOT (${ANNOUNCEMENT_VISIBLE_SQL}) AS is_archived
      FROM announcements
     WHERE ((${ANNOUNCEMENT_VISIBLE_SQL}) OR (${ANNOUNCEMENT_ARCHIVE_SQL}))
       AND COALESCE(slug, id::text) = $1
     LIMIT 1`, [slug]);
  const row = rows[0];
  if (!row) return notFoundPage();

  const date = formatDate(row.publish_at || row.created_at);
  const ended = row.ends_at ? ` Bitiş: ${esc(formatDate(row.ends_at))}.` : '';
  const meta = `<p class="meta">${row.ilan_no ? `İlan No: ${esc(row.ilan_no)}` : ''}${row.ilan_no && date ? '<i>·</i>' : ''}${esc(date)}</p>`
    + (row.is_archived ? `<p class="announcement-archived-note">Bu ilan arşivdedir; yayın süresi sona ermiştir.${ended}</p>` : '');
  const attachment = cleanUrl(row.attachment_url);
  const attachmentLink = attachment
    ? `<p><a class="text-link" href="${esc(attachment)}" target="_blank" rel="noopener noreferrer">Ek dosyayı aç</a></p>`
    : '';

  return {
    title: row.title,
    description: '',
    bodyHtml: layout({
      trail: [{ label: 'Resmi ilanlar', href: '/resmi-ilanlar' }, ...(row.is_archived ? [{ label: 'Arşiv', href: '/resmi-ilanlar#arsiv' }] : []), { label: row.title }],
      kicker: row.is_archived ? 'RESMİ İLAN · ARŞİV' : 'RESMİ İLAN',
      title: row.title,
      inner: `${meta}<article class="announcement-body">${textToHtml(row.body)}</article>${attachmentLink}`
    })
  };
}

async function listHoroscopes() {
  if (!(await moduleOn('module.horoscope'))) return null;

  const { rows } = await pool.query(`
    SELECT sign_name, date_range, symbol, daily_text, updated_at
      FROM horoscopes
     ORDER BY sort_order ASC, sign_name ASC`);

  const cards = rows.map((row) => `<article class="news-card horoscope-card"><div><span class="horoscope-symbol" aria-hidden="true">${esc(row.symbol)}</span><h2>${esc(row.sign_name)}</h2><p class="section-kicker">${esc(row.date_range)}</p>${textToHtml(row.daily_text) || emptyState('Bugün için yorum henüz eklenmedi.')}</div></article>`);

  return {
    title: 'Burçlar',
    description: 'Günlük burç yorumları.',
    bodyHtml: layout({
      trail: [{ label: 'Burçlar' }],
      kicker: 'BURÇLAR',
      title: 'Burçlar',
      inner: cards.length ? `<div class="horoscope-grid">${cards.join('')}</div>` : emptyState('Burç bilgileri henüz eklenmemiş.')
    })
  };
}

// ---------------------------------------------------------------------------
// Puan durumu ve fikstür (Süper Lig, kaynak ESPN)

// /puan-durumu (Süper Lig), /puan-durumu/<lig> ve /puan-durumu/turk-takimlari (Türk takımları Avrupa'da).
async function standingsPage(rawKey = 'super-lig') {
  if (!(await moduleOn('module.standings'))) return null;
  const key = String(rawKey || '').replace(/\/+$/, '') || 'super-lig';
  const leagues = leagueList();
  const isEurope = key === footballHtml.EUROPE_KEY;
  const league = leagues.find((l) => l.key === key);
  if (!isEurope && !league) return null;
  const [data, europe] = await Promise.all([isEurope ? null : loadLeague(key), isEurope ? loadTurkishEurope() : null]);
  const heading = isEurope ? 'Türk Takımları Avrupa’da' : `${league.name} Puan Durumu ve Fikstür`;
  return {
    title: heading,
    description: isEurope
      ? 'Türk takımlarının Şampiyonlar Ligi, Avrupa Ligi ve Konferans Ligi maçları, sonuçları ve gruptaki yerleri.'
      : `${league.name} güncel puan durumu, maç programı ve son sonuçlar.`,
    bodyHtml: layout({
      trail: [{ label: 'Spor Merkezi', href: '/puan-durumu' }, { label: isEurope ? 'Türk Takımları Avrupa’da' : league.short }],
      kicker: 'SPOR MERKEZİ',
      title: heading,
      inner: footballHtml.pageBlock({ leagues, activeKey: key, data, europe })
    })
  };
}

// ---------------------------------------------------------------------------
// Vizyondaki filmler
// ---------------------------------------------------------------------------

// Film adresi: /film/<id>-<ad>. Sayfa numarayla bulunur; ad kısmı okunabilirlik içindir.
function movieSlug(title) {
  return String(title || '').toLocaleLowerCase('tr-TR')
    .replaceAll('ı', 'i').replaceAll('ğ', 'g').replaceAll('ü', 'u')
    .replaceAll('ş', 's').replaceAll('ö', 'o').replaceAll('ç', 'c')
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80);
}

function movieHref(id, title) {
  const slug = movieSlug(title);
  return `/film/${Number(id)}${slug ? `-${slug}` : ''}`;
}

function formatDay(value) {
  const text = String(value ?? '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return '';
  return new Date(`${text}T12:00:00Z`).toLocaleDateString('tr-TR', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
}

const MOVIE_FIELDS = `id, title, genre, duration_min, to_char(release_date, 'YYYY-MM-DD') AS release_date,
  rating::float8 AS rating, poster_url, summary, source`;

function moviePoster(row, cls) {
  const url = cleanUrl(row.poster_url);
  return url
    ? `<img class="${cls}" src="${esc(url)}" alt="${esc(row.title)} afişi" loading="lazy">`
    : `<div class="${cls} movie-poster-empty" aria-hidden="true">${esc(row.title)}</div>`;
}

function movieMeta(row) {
  return [
    row.genre,
    row.duration_min ? `${Number(row.duration_min)} dk` : '',
    formatDay(row.release_date) ? `Vizyon: ${formatDay(row.release_date)}` : ''
  ].filter(Boolean).map(esc).join(' · ');
}

function movieCard(row) {
  const rating = Number(row.rating);
  const ratingHtml = Number.isFinite(rating) && rating > 0 ? `<span class="movie-rating">★ ${rating.toFixed(1)}</span>` : '';
  const meta = movieMeta(row);
  return `<article class="movie-card"><a href="${esc(movieHref(row.id, row.title))}"><div class="movie-card-poster">${moviePoster(row, 'movie-poster')}${ratingHtml}</div><h2>${esc(row.title)}</h2>${meta ? `<p>${meta}</p>` : ''}</a></article>`;
}

const TMDB_NOTE = '<p class="movie-source">Film bilgileri ve afişler <a href="https://www.themoviedb.org/" target="_blank" rel="noopener noreferrer">TMDB</a> kaynaklıdır. Bu ürün TMDB API\'sini kullanır ancak TMDB tarafından onaylanmamış veya sertifikalandırılmamıştır.</p>';

async function listMovies() {
  if (!(await moduleOn('module.movies'))) return null;
  const { rows } = await pool.query(`
    SELECT ${MOVIE_FIELDS} FROM movies
     WHERE status = 'published'
     ORDER BY release_date DESC NULLS LAST, id DESC
     LIMIT 120`);
  const fromTmdb = rows.some((row) => row.source === 'tmdb');
  return {
    title: 'Vizyondaki filmler',
    description: 'Sinemalarda vizyondaki filmler: tür, süre, vizyon tarihi ve konu özetleri.',
    bodyHtml: layout({
      trail: [{ label: 'Vizyondaki filmler' }],
      kicker: 'SİNEMA',
      title: 'Vizyondaki filmler',
      inner: rows.length
        ? `<div class="movie-grid">${rows.map(movieCard).join('')}</div>${fromTmdb ? TMDB_NOTE : ''}`
        : emptyState('Vizyondaki film bilgisi henüz yok.')
    })
  };
}

async function movieDetail(slug) {
  if (!(await moduleOn('module.movies'))) return null;
  const match = /^(\d{1,9})(?:-[a-z0-9-]*)?$/.exec(slug);
  if (!match) return notFoundPage();
  const { rows } = await pool.query(
    `SELECT ${MOVIE_FIELDS} FROM movies WHERE id = $1 AND status = 'published'`, [Number(match[1])]
  );
  const row = rows[0];
  if (!row) return notFoundPage();

  const { rows: others } = await pool.query(`
    SELECT ${MOVIE_FIELDS} FROM movies
     WHERE status = 'published' AND id <> $1
     ORDER BY release_date DESC NULLS LAST, id DESC
     LIMIT 8`, [row.id]);

  const rating = Number(row.rating);
  const facts = [
    ['Tür', row.genre],
    ['Süre', row.duration_min ? `${Number(row.duration_min)} dakika` : ''],
    ['Vizyon tarihi', formatDay(row.release_date)],
    ['Puan', Number.isFinite(rating) && rating > 0 ? `${rating.toFixed(1)} / 10${row.source === 'tmdb' ? ' (TMDB)' : ''}` : '']
  ].filter(([, value]) => value)
    .map(([label, value]) => `<div><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`).join('');

  const summary = textToHtml(row.summary) || '<p class="public-empty">Bu film için özet henüz eklenmedi.</p>';
  const othersHtml = others.length
    ? `<section class="movie-others"><h2>Vizyondaki diğer filmler</h2><div class="movie-grid movie-grid--compact">${others.map(movieCard).join('')}</div><p><a class="text-link" href="/filmler">Tüm vizyondaki filmler ›</a></p></section>`
    : '';

  return {
    title: row.title,
    description: String(row.summary || `${row.title} filmi hakkında bilgiler.`).slice(0, 300),
    bodyHtml: layout({
      trail: [{ label: 'Vizyondaki filmler', href: '/filmler' }, { label: row.title }],
      kicker: 'VİZYONDA',
      title: row.title,
      inner: `<div class="movie-detail"><div class="movie-detail-poster">${moviePoster(row, 'movie-poster')}</div><div class="movie-detail-body">${facts ? `<dl class="movie-facts">${facts}</dl>` : ''}<h2>Konusu</h2>${summary}</div></div>${row.source === 'tmdb' ? TMDB_NOTE : ''}${othersHtml}`
    })
  };
}

async function visitorPostForm() {
  if (!(await moduleOn('module.visitorPosts'))) return null;

  return {
    title: 'Haber gönderin',
    description: 'Okurlarımızdan haber ve bilgi kabul ediyoruz.',
    bodyHtml: layout({
      trail: [{ label: 'Haber gönderin' }],
      kicker: 'OKUR KATKISI',
      title: 'Haber gönderin',
      inner: `<p class="lead">Yerel bir olayı, duyuruyu ya da okurumuzu ilgilendiren konuyu bize iletebilirsiniz. Gönderiler editör ekibi tarafından incelenir; yayımlanması garanti değildir.</p><form data-visitor-post-form novalidate><label for="visitor-name">Adınız <span aria-hidden="true">*</span></label><input id="visitor-name" name="name" type="text" required maxlength="120" autocomplete="name"><label for="visitor-email">E-posta (isteğe bağlı)</label><input id="visitor-email" name="email" type="email" maxlength="200" autocomplete="email"><small>E-posta adresiniz yayımlanmaz.</small><label for="visitor-title">Başlık <span aria-hidden="true">*</span></label><input id="visitor-title" name="title" type="text" required maxlength="200"><label for="visitor-body">Haber metni <span aria-hidden="true">*</span></label><textarea id="visitor-body" name="body" rows="8" required maxlength="5000"></textarea>${hpField()}<label class="form-consent"><input type="checkbox" name="consent" required> Gönderdiğim bilgilerin haber değerlendirmesi için işlenmesini kabul ediyorum.</label><button type="submit">Gönder</button><p data-form-status role="status" aria-live="polite"></p></form>`
    })
  };
}

// ---------------------------------------------------------------------------
// Rota eşleştirme
// ---------------------------------------------------------------------------

const EXACT_ROUTES = {
  '/galeri': listGalleries,
  '/video': listVideos,
  '/programlar': listPrograms,
  '/seri-ilanlar': listClassifieds,
  '/yazarlar': listAuthors,
  '/resmi-ilanlar': listAnnouncements,
  '/burclar': listHoroscopes,
  '/puan-durumu': () => standingsPage('super-lig'),
  '/filmler': listMovies,
  '/haber-gonder': visitorPostForm,
  '/hakkimizda': aboutPage
};

const PREFIX_ROUTES = [
  ['/galeri/', galleryDetail],
  ['/video/', videoDetail],
  ['/program/', programDetail],
  ['/film/', movieDetail],
  ['/yazi/', columnDetail],
  ['/sayfa/', staticDetail],
  ['/resmi-ilanlar/', announcementDetail],
  ['/puan-durumu/', standingsPage]
];

async function serve(req, res, pathname, url, helpers) {
  const method = String(req?.method || '').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return false;

  const path = normalizePath(pathname);
  let handler = null;
  let rawSlug = null;

  if (Object.prototype.hasOwnProperty.call(EXACT_ROUTES, path)) {
    handler = EXACT_ROUTES[path];
  } else {
    for (const [prefix, fn] of PREFIX_ROUTES) {
      if (path.startsWith(prefix)) {
        handler = fn;
        rawSlug = path.slice(prefix.length);
        break;
      }
    }
  }
  if (!handler) return false;

  let page;
  try {
    if (rawSlug === null) {
      page = await handler();
    } else {
      const slug = decodeSlug(rawSlug);
      page = slug === null ? NOT_FOUND : await handler(slug);
    }
  } catch (error) {
    // Tablo yoksa ya da sorgu hatasında rota devre dışı kalır; sunucu çökmez.
    console.error(`Modül sayfası işlenemedi (${path}):`, error.message);
    return false;
  }

  if (page === null) return false;

  if (page === NOT_FOUND) {
    helpers.sendHtml(res, 404, helpers.renderShell({
      title: 'Bulunamadı',
      description: '',
      path: pathname,
      bodyHtml: '<section class="corporate-page"><h1>İçerik bulunamadı</h1><p><a href="/">Ana sayfaya dön</a></p></section>'
    }));
    return true;
  }

  helpers.sendHtml(res, 200, helpers.renderShell({
    title: page.title,
    description: page.description,
    path: pathname,
    bodyHtml: page.bodyHtml
  }));
  return true;
}

module.exports = { serve, renderComments, refreshFooterCache, footerLinksHtml, movieHref };
