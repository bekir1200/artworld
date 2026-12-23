/* Seri ilanlar (Yönetim > İçerik > Seri İlanlar). Form + liste; sunucu: routes/classifieds.js.
   Fotoğraf tarayıcıda en fazla 1200 px genişliğe küçültülüp JPEG olarak /api/media'ya yüklenir. */
(function () {
  'use strict';

  var panel = document.querySelector('.admin-content[data-panel="seri-ilanlar"]');
  if (!panel) return;

  var API = '/api/admin/classifieds';
  var STATUS_LABELS = { draft: 'Taslak', published: 'Yayında', archived: 'Arşiv' };
  var STATUS_PILL = { draft: 'draft-pill', published: 'live-pill', archived: 'pill' };
  var categories = {};
  var items = [];
  var editingId = null;
  var photoMediaId = null;
  var ui = {};

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (key) {
      if (key === 'text') node.textContent = attrs[key];
      else if (key === 'className') node.className = attrs[key];
      else node.setAttribute(key, attrs[key]);
    });
    (children || []).forEach(function (child) { if (child) node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child); });
    return node;
  }

  async function request(path, options) {
    var response = await fetch(path, Object.assign({ credentials: 'same-origin', headers: { Accept: 'application/json' } }, options || {}));
    var data = {};
    try { data = await response.json(); } catch (ignore) { data = {}; }
    if (!response.ok) throw new Error(data.error || 'İşlem başarısız.');
    return data;
  }

  function json(method, body) {
    return { method: method, headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) };
  }

  function toLocalInput(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    var p = function (n) { return String(n).padStart(2, '0'); };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + 'T' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function toIso(local) {
    if (!local) return null;
    var d = new Date(local);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }

  function shortDate(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('tr-TR', { day: '2-digit', month: 'short', year: 'numeric' });
  }

  // Fotoğrafı en fazla 1200 px genişliğe küçültür (oran korunur), JPEG'e çevirir.
  function resizePhoto(file) {
    return new Promise(function (resolve, reject) {
      if (!/^image\/(jpeg|png|webp)$/.test(file.type)) { reject(new Error('Fotoğraf JPG, PNG veya WebP olmalı.')); return; }
      if (file.size > 15 * 1024 * 1024) { reject(new Error('Fotoğraf en fazla 15 MB olabilir.')); return; }
      var url = URL.createObjectURL(file);
      var image = new Image();
      image.onload = function () {
        var scale = Math.min(1, 1200 / image.naturalWidth);
        var canvas = document.createElement('canvas');
        canvas.width = Math.round(image.naturalWidth * scale);
        canvas.height = Math.round(image.naturalHeight * scale);
        canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
        URL.revokeObjectURL(url);
        resolve(canvas.toDataURL('image/jpeg', 0.85));
      };
      image.onerror = function () { URL.revokeObjectURL(url); reject(new Error('Fotoğraf açılamadı.')); };
      image.src = url;
    });
  }

  function setFeedback(message) { ui.feedback.textContent = message || ''; }

  function showPhoto(src) {
    ui.photoPreview.hidden = !src;
    ui.photoRemove.hidden = !src;
    if (src) ui.photoPreview.src = src; else ui.photoPreview.removeAttribute('src');
  }

  function fillCategories() {
    var current = ui.fields.category.value;
    ui.fields.category.textContent = '';
    ui.fields.category.appendChild(el('option', { value: '', text: 'Kategori seçin' }));
    Object.keys(categories).forEach(function (key) { ui.fields.category.appendChild(el('option', { value: key, text: categories[key] })); });
    ui.fields.category.value = current;
  }

  function resetForm() {
    ui.form.reset();
    editingId = null;
    photoMediaId = null;
    showPhoto(null);
    ui.title.textContent = 'Yeni seri ilan';
    ui.submit.textContent = 'İlanı kaydet';
    ui.cancel.hidden = true;
    // Varsayılan: 30 gün sonra yayından kalksın.
    var end = new Date(Date.now() + 30 * 24 * 3600 * 1000);
    end.setHours(23, 59, 0, 0);
    ui.fields.endsAt.value = toLocalInput(end.toISOString());
  }

  function startEdit(item) {
    editingId = item.id;
    ui.fields.category.value = item.category;
    ui.fields.title.value = item.title || '';
    ui.fields.body.value = item.body || '';
    ui.fields.phone.value = item.phone || '';
    ui.fields.price.value = item.price || '';
    ui.fields.location.value = item.location || '';
    ui.fields.startsAt.value = toLocalInput(item.starts_at);
    ui.fields.endsAt.value = toLocalInput(item.ends_at);
    ui.fields.status.value = item.status;
    ui.fields.isFeatured.checked = Boolean(item.is_featured);
    photoMediaId = item.photo_media_id || null;
    showPhoto(item.photo_url);
    ui.title.textContent = 'Düzenle: ' + item.title;
    ui.submit.textContent = 'Değişiklikleri kaydet';
    ui.cancel.hidden = false;
    setFeedback('');
    ui.form.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function buildShell() {
    panel.textContent = '';
    panel.appendChild(el('div', { className: 'panel-intro' }, [
      el('div', null, [
        el('span', { className: 'section-kicker', text: 'GAZETE İLANLARI' }),
        el('h3', { text: 'Seri ilanlar' }),
        el('p', { text: 'Emlak, vasıta, iş, satılık ve diğer küçük ilanlar. Sitede /seri-ilanlar sayfasında gazete gibi sütunlar halinde görünür; bitiş tarihi gelen ilan kendiliğinden kalkar.' })
      ])
    ]));
    ui.stats = el('div', { className: 'workflow' });
    panel.appendChild(ui.stats);

    ui.fields = {
      category: el('select', { name: 'category', required: 'required' }),
      title: el('input', { name: 'title', maxlength: '160', required: 'required', placeholder: 'Örn. Satılık 3+1 daire' }),
      body: el('textarea', { name: 'body', rows: '4', maxlength: '2000', placeholder: 'İlan metni' }),
      phone: el('input', { name: 'phone', maxlength: '40', type: 'tel', placeholder: '0532 000 00 00' }),
      price: el('input', { name: 'price', maxlength: '60', placeholder: 'Örn. 4.250.000 TL' }),
      location: el('input', { name: 'location', maxlength: '120', placeholder: 'Örn. Muratpaşa / Antalya' }),
      startsAt: el('input', { name: 'startsAt', type: 'datetime-local' }),
      endsAt: el('input', { name: 'endsAt', type: 'datetime-local' }),
      status: el('select', { name: 'status' }, Object.keys(STATUS_LABELS).map(function (key) { return el('option', { value: key, text: STATUS_LABELS[key] }); })),
      isFeatured: el('input', { type: 'checkbox', name: 'isFeatured' })
    };
    ui.title = el('h4', { text: 'Yeni seri ilan' });
    ui.form = el('form', { className: 'admin-form-grid', novalidate: 'novalidate' });
    ui.form.appendChild(el('div', { className: 'form-wide' }, [ui.title]));
    ui.form.appendChild(el('label', null, ['Kategori', ui.fields.category]));
    ui.form.appendChild(el('label', null, ['Başlık', ui.fields.title]));
    ui.form.appendChild(el('label', { className: 'form-wide' }, ['İlan metni', ui.fields.body]));
    ui.form.appendChild(el('label', null, ['Telefon (isteğe bağlı)', ui.fields.phone]));
    ui.form.appendChild(el('label', null, ['Fiyat (isteğe bağlı)', ui.fields.price]));
    ui.form.appendChild(el('label', null, ['Konum (isteğe bağlı)', ui.fields.location]));
    ui.form.appendChild(el('label', null, ['Durum', ui.fields.status]));
    ui.form.appendChild(el('label', null, ['Yayın başlangıcı (boşsa hemen)', ui.fields.startsAt]));
    ui.form.appendChild(el('label', null, ['Yayın bitişi (boşsa süresiz)', ui.fields.endsAt]));
    ui.form.appendChild(el('label', { className: 'article-check-option form-wide' }, [ui.fields.isFeatured, ' Öne çıkan ilan (çerçeveli ve kategorisinin en üstünde)']));

    ui.photoInput = el('input', { type: 'file', accept: 'image/jpeg,image/png,image/webp' });
    ui.photoPreview = el('img', { className: 'people-photo-preview', alt: 'Fotoğraf önizlemesi', hidden: 'hidden' });
    ui.photoRemove = el('button', { type: 'button', className: 'secondary-action', text: 'Fotoğrafı kaldır', hidden: 'hidden' });
    ui.form.appendChild(el('label', { className: 'form-wide' }, ['Fotoğraf (isteğe bağlı)', ui.photoInput]));
    ui.form.appendChild(el('div', { className: 'form-wide people-photo-row' }, [ui.photoPreview, ui.photoRemove]));

    ui.feedback = el('p', { className: 'form-feedback', role: 'status' });
    ui.submit = el('button', { className: 'primary-action', type: 'submit', text: 'İlanı kaydet' });
    ui.cancel = el('button', { className: 'secondary-action', type: 'button', text: 'Vazgeç', hidden: 'hidden' });
    ui.form.appendChild(el('div', { className: 'form-wide dialog-actions' }, [ui.cancel, ui.submit]));
    ui.form.appendChild(ui.feedback);
    panel.appendChild(ui.form);

    ui.count = el('span', { text: '' });
    ui.filter = el('select', { 'aria-label': 'Kategoriye göre süz' });
    ui.list = el('div', { className: 'admin-managed-list', 'aria-live': 'polite' });
    panel.appendChild(el('div', { className: 'admin-table' }, [
      el('div', { className: 'table-heading' }, [el('strong', { text: 'İlan listesi' }), ui.filter, ui.count]),
      ui.list
    ]));

    ui.photoInput.addEventListener('change', async function () {
      var file = ui.photoInput.files && ui.photoInput.files[0];
      if (!file) return;
      ui.photoInput.disabled = true;
      setFeedback('Fotoğraf yükleniyor…');
      try {
        var dataUrl = await resizePhoto(file);
        var uploaded = await request('/api/media', json('POST', { originalName: file.name, dataUrl: dataUrl }));
        photoMediaId = uploaded.media.id;
        showPhoto(dataUrl);
        setFeedback('Fotoğraf hazır; kaydetmeyi unutmayın.');
      } catch (error) {
        setFeedback(error.message);
      } finally {
        ui.photoInput.value = '';
        ui.photoInput.disabled = false;
      }
    });
    ui.photoRemove.addEventListener('click', function () { photoMediaId = null; showPhoto(null); });
    ui.cancel.addEventListener('click', function () { resetForm(); setFeedback(''); });
    ui.filter.addEventListener('change', renderList);

    ui.form.addEventListener('submit', async function (event) {
      event.preventDefault();
      var f = ui.fields;
      if (!f.category.value) { setFeedback('Kategori seçin.'); return; }
      if (!f.title.value.trim()) { setFeedback('Başlık zorunludur.'); return; }
      var payload = {
        category: f.category.value,
        title: f.title.value.trim(),
        body: f.body.value.trim(),
        phone: f.phone.value.trim(),
        price: f.price.value.trim(),
        location: f.location.value.trim(),
        status: f.status.value,
        startsAt: toIso(f.startsAt.value),
        endsAt: toIso(f.endsAt.value),
        isFeatured: f.isFeatured.checked,
        photoMediaId: photoMediaId
      };
      ui.submit.disabled = true;
      setFeedback('Kaydediliyor…');
      try {
        if (editingId) await request(API + '/' + encodeURIComponent(editingId), json('PATCH', payload));
        else await request(API, json('POST', payload));
        var wasEdit = Boolean(editingId);
        resetForm();
        setFeedback(wasEdit ? 'İlan güncellendi.' : 'İlan kaydedildi.');
        await load();
      } catch (error) {
        setFeedback(error.message);
      } finally {
        ui.submit.disabled = false;
      }
    });
  }

  function renderStats() {
    var now = Date.now();
    var live = items.filter(function (i) { return i.status === 'published' && (!i.ends_at || new Date(i.ends_at).getTime() > now); }).length;
    var expired = items.filter(function (i) { return i.status === 'published' && i.ends_at && new Date(i.ends_at).getTime() <= now; }).length;
    var stats = [['Toplam', items.length], ['Sitede', live], ['Süresi doldu', expired], ['Taslak', items.filter(function (i) { return i.status === 'draft'; }).length]];
    ui.stats.textContent = '';
    stats.forEach(function (s) { ui.stats.appendChild(el('div', null, [el('span', { text: s[0] }), el('b', { text: String(s[1]) })])); });
  }

  function renderFilter() {
    var current = ui.filter.value;
    ui.filter.textContent = '';
    ui.filter.appendChild(el('option', { value: '', text: 'Tüm kategoriler' }));
    Object.keys(categories).forEach(function (key) { ui.filter.appendChild(el('option', { value: key, text: categories[key] })); });
    ui.filter.value = current;
  }

  async function change(item, body, button) {
    button.disabled = true;
    try {
      await request(API + '/' + encodeURIComponent(item.id), json('PATCH', body));
      await load();
    } catch (error) {
      setFeedback(error.message);
      button.disabled = false;
    }
  }

  async function remove(item, button) {
    if (!window.confirm('"' + item.title + '" ilanı kalıcı olarak silinsin mi? Bu işlem geri alınamaz.')) return;
    button.disabled = true;
    try {
      await request(API + '/' + encodeURIComponent(item.id), { method: 'DELETE' });
      if (editingId === item.id) resetForm();
      setFeedback('İlan silindi.');
      await load();
    } catch (error) {
      setFeedback(error.message);
      button.disabled = false;
    }
  }

  function renderList() {
    var shown = ui.filter.value ? items.filter(function (i) { return i.category === ui.filter.value; }) : items;
    ui.count.textContent = shown.length + ' ilan';
    ui.list.textContent = '';
    if (!shown.length) {
      ui.list.appendChild(el('div', { className: 'admin-managed-row' }, [el('p', { text: 'Henüz seri ilan yok.' })]));
      return;
    }
    var now = Date.now();
    shown.forEach(function (item) {
      var expired = item.status === 'published' && item.ends_at && new Date(item.ends_at).getTime() <= now;
      var label = expired ? 'Süresi doldu' : (STATUS_LABELS[item.status] || item.status);
      var detail = [item.category_label, item.price, item.phone, item.ends_at ? 'Bitiş: ' + shortDate(item.ends_at) : 'Süresiz', item.is_featured ? 'Öne çıkan' : '']
        .filter(Boolean).join(' · ');
      var photo = item.photo_url
        ? el('img', { className: 'people-thumb', src: item.photo_url, alt: '' })
        : el('span', { className: 'people-thumb people-thumb-empty', text: (item.category_label || '?').charAt(0) });
      var toggle = el('button', { type: 'button', className: 'secondary-action', text: item.status === 'published' ? 'Taslağa al' : 'Yayınla' });
      toggle.addEventListener('click', function () { change(item, { status: item.status === 'published' ? 'draft' : 'published' }, toggle); });
      var edit = el('button', { type: 'button', className: 'secondary-action', text: 'Düzenle' });
      edit.addEventListener('click', function () { startEdit(item); });
      var del = el('button', { type: 'button', className: 'secondary-action destructive-action', text: 'Sil' });
      del.addEventListener('click', function () { remove(item, del); });
      ui.list.appendChild(el('div', { className: 'admin-managed-row' }, [
        photo,
        el('div', { className: 'managed-identity' }, [el('strong', { text: item.title }), el('small', { text: detail })]),
        el('span', { className: 'pill ' + (expired ? 'draft-pill' : (STATUS_PILL[item.status] || '')), text: label }),
        el('div', { className: 'shell-actions' }, [toggle, edit, del])
      ]));
    });
  }

  async function load() {
    try {
      var data = await request(API);
      categories = data.categories || {};
      items = Array.isArray(data.items) ? data.items : [];
      fillCategories();
      renderFilter();
      renderStats();
      renderList();
    } catch (error) {
      setFeedback(error.message);
    }
  }

  buildShell();
  resetForm();
  load();
})();
