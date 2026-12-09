'use strict';
/* Haber metni içindeki görseller. Yönetim panelindeki "Metne görsel ekle" düğmesi görseli yükler ve metne
   kendi satırında [görsel:ANAHTAR] ya da [görsel:ANAHTAR|Açıklama] ekler. Sitede bu satır <figure> olarak çizilir;
   geri kalan metin eskisi gibi paragraf (satır sonları <br>) olarak kalır. */

const MARKER = /^\s*\[görsel:([a-f0-9]{40}\.(?:jpg|png|webp|gif))(?:\|([^\]\r\n]{0,300}))?\]\s*$/i;
const MARKER_GLOBAL = /\[görsel:([a-f0-9]{40}\.(?:jpg|png|webp|gif))(?:\|[^\]\r\n]{0,300})?\]/gi;

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[char]));
}

// Bir metin bloğunu paragraf ve görsellere ayırarak HTML üretir.
function paragraphWithImages(text) {
  const out = [];
  let buffer = [];
  const flush = () => {
    const paragraph = buffer.join('\n').replace(/^\s*\n|\n\s*$/g, '');
    if (paragraph.trim()) out.push(`<p>${escapeHtml(paragraph.trim()).replace(/\r?\n/g, '<br>')}</p>`);
    buffer = [];
  };
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const match = line.match(MARKER);
    if (!match) { buffer.push(line); continue; }
    flush();
    const caption = (match[2] || '').trim();
    out.push(`<figure class="article-inline-image"><img src="/media/${escapeHtml(match[1].toLowerCase())}" alt="${escapeHtml(caption)}" loading="lazy" decoding="async">${caption ? `<figcaption>${escapeHtml(caption)}</figcaption>` : ''}</figure>`);
  }
  flush();
  return out.join('');
}

// Metindeki görsel anahtarları (yayın görünürlüğü için article_body_media tablosu).
function bodyMediaKeys(text) {
  return [...new Set([...String(text ?? '').matchAll(MARKER_GLOBAL)].map((match) => match[1].toLowerCase()))];
}

// Okunma süresi ve özetler için görsel satırları çıkarılmış düz metin.
function stripMarkers(text) {
  return String(text ?? '').replace(MARKER_GLOBAL, ' ');
}

module.exports = { paragraphWithImages, bodyMediaKeys, stripMarkers };
