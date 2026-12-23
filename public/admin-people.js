/* Köşe yazarı profilleri ve programcılar (Yönetim > İçerik). İkisi de aynı düzende: fotoğraflı form + liste.
   Fotoğraf tarayıcıda kare kırpılıp 400×400 JPEG olarak /api/media'ya yüklenir. Kayıtları yalnız yönetici ve
   genel yayın yönetmeni değiştirir; editör listeyi görür. app.js'teki currentAdminRole kullanılır. */
(function () {
  'use strict';

  var RESOURCES = [
    {
      panel: 'yazarlar',
      api: '/api/admin/columnists',
      kicker: 'KÖŞE YAZILARI',
      heading: 'Köşe yazarları',
      intro: 'Yazarın adı, ünvanı ve fotoğrafı ana sayfadaki Köşe Yazarları bölümünde ve Yazarlar sayfasında görünür. Makale eklerken yazar buradan seçilir.',
      noun: 'yazar',
      fields: [
        { name: 'name', label: 'Yazar adı', max: 120, required: true },
        { name: 'title', label: 'Ünvan (isteğe bağlı)', max: 160, placeholder: 'Örn. Gazeteci, Ekonomist' },
        { name: 'bio', label: 'Kısa biyografi (isteğe bağlı)', max: 1000, textarea: true, wide: true }
      ],
      toPayload: function (v) { return { name: v.name, title: v.title, bio: v.bio }; },
      fromItem: function (item) { return { name: item.name, title: item.title || '', bio: item.bio || '' }; },
      describe: function (item) { return [item.title, item.column_count ? item.column_count + ' yazı' : 'Henüz yazısı yok'].filter(Boolean).join(' · '); }
    },
    {
      panel: 'programcilar',
      api: '/api/admin/program-hosts',
      kicker: 'ANA SAYFA',
      heading: 'Programcılar',
      intro: 'Ana sayfada 5’li manşetin hemen altında küçük kartlar halinde görünür; karta tıklanınca programın kendi sayfası açılır. Programın bölümlerini Videolar bölümünden yükleyip “Program” olarak bu programı seçin; o sayfada listelenir.',
      noun: 'programcı',
      fields: [
        { name: 'programTitle', label: 'Program adı', max: 160, required: true },
        { name: 'name', label: 'Programcı adı', max: 120, required: true },
        { name: 'scheduleText', label: 'Yayın günü / saati (isteğe bağlı)', max: 120, placeholder: 'Örn. Hafta içi 10:00' },
        { name: 'linkUrl', label: 'Ek bağlantı (isteğe bağlı; program sayfasında düğme olur)', max: 500, placeholder: '/canli-yayin ya da https://…' },
        { name: 'description', label: 'Program hakkında (isteğe bağlı; program sayfasında görünür)', max: 2000, textarea: true, wide: true }
      ],
      toPayload: function (v) { return { name: v.name, programTitle: v.programTitle, scheduleText: v.scheduleText, linkUrl: v.linkUrl, description: v.description }; },
      fromItem: function (item) { return { name: item.name, programTitle: item.program_title, scheduleText: item.schedule_text || '', linkUrl: item.link_url || '', description: item.description || '' }; },
      describe: function (item) { return [item.name, item.schedule_text, (item.video_count || 0) + ' video', item.page_url].filter(Boolean).join(' · '); },
      title: function (item) { return item.program_title; }
    }
  ];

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

  function canWrite() {
    return typeof currentAdminRole === 'string' && (currentAdminRole === 'admin' || currentAdminRole === 'editor_in_chief');
  }

  async function request(path, options) {
    var response = await fetch(path, Object.assign({ credentials: 'same-origin', headers: { Accept: 'application/json' } }, options || {}));
    var data = {};
    try { data = await response.json(); } catch (ignore) { data = {}; }
    if (!response.ok) throw new Error(data.error || 'İşlem başarısız.');
    return data;
  }

  function jsonOptions(method, body) {
    return { method: method, headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) };
  }

  // Fotoğrafı ortadan kare kırpar, 400×400 JPEG'e çevirir.
  function squarePhoto(file) {
    return new Promise(function (resolve, reject) {
      if (!/^image\/(jpeg|png|webp)$/.test(file.type)) { reject(new Error('Fotoğraf JPG, PNG veya WebP olmalı.')); return; }
      if (file.size > 15 * 1024 * 1024) { reject(new Error('Fotoğraf en fazla 15 MB olabilir.')); return; }
      var url = URL.createObjectURL(file);
      var image = new Image();
      image.onload = function () {
        var side = Math.min(image.naturalWidth, image.naturalHeight);
        var canvas = document.createElement('canvas');
        canvas.width = 400;
        canvas.height = 400;
        canvas.getContext('2d').drawImage(image, (image.naturalWidth - side) / 2, (image.naturalHeight - side) / 2, side, side, 0, 0, 400, 400);
        URL.revokeObjectURL(url);
        resolve(canvas.toDataURL('image/jpeg', 0.88));
      };
      image.onerror = function () { URL.revokeObjectURL(url); reject(new Error('Fotoğraf açılamadı.')); };
      image.src = url;
    });
  }

  function setup(config) {
    var panel = document.querySelector('.admin-content[data-panel="' + config.panel + '"]');
    if (!panel) return;
    var items = [];
    var editingId = null;
    var photoMediaId = null;

    panel.textContent = '';
    panel.appendChild(el('div', { className: 'panel-intro' }, [
      el('div', null, [
        el('span', { className: 'section-kicker', text: config.kicker }),
        el('h3', { text: config.heading }),
        el('p', { text: config.intro })
      ])
    ]));

    var form = el('form', { className: 'admin-form-grid', novalidate: 'novalidate' });
    var formTitle = el('h4', { text: 'Yeni ' + config.noun + ' ekle' });
    form.appendChild(el('div', { className: 'form-wide' }, [formTitle]));
    var inputs = {};
    config.fields.forEach(function (field) {
      var input = field.textarea
        ? el('textarea', { name: field.name, rows: '3', maxlength: String(field.max) })
        : el('input', { name: field.name, maxlength: String(field.max) });
      if (field.placeholder) input.setAttribute('placeholder', field.placeholder);
      inputs[field.name] = input;
      form.appendChild(el('label', field.wide ? { className: 'form-wide' } : null, [field.label, input]));
    });
    var sortInput = el('input', { name: 'sortOrder', type: 'number', min: '0', max: '9999', value: '0' });
    form.appendChild(el('label', null, ['Sıra (küçük olan önce)', sortInput]));
    var activeInput = el('input', { type: 'checkbox', name: 'isActive', checked: 'checked' });
    form.appendChild(el('label', { className: 'article-check-option' }, [activeInput, ' Sitede göster']));

    var photoInput = el('input', { type: 'file', accept: 'image/jpeg,image/png,image/webp' });
    var photoPreview = el('img', { className: 'people-photo-preview', alt: 'Fotoğraf önizlemesi', hidden: 'hidden' });
    var photoRemove = el('button', { type: 'button', className: 'secondary-action', text: 'Fotoğrafı kaldır', hidden: 'hidden' });
    var photoNote = el('small', { className: 'form-help', text: 'Kare kırpılır; yüz ortada olacak şekilde seçin.' });
    form.appendChild(el('label', { className: 'form-wide' }, ['Fotoğraf', photoInput, photoNote]));
    form.appendChild(el('div', { className: 'form-wide people-photo-row' }, [photoPreview, photoRemove]));

    var feedback = el('p', { className: 'form-feedback', role: 'status' });
    var submit = el('button', { className: 'primary-action', type: 'submit', text: 'Kaydet' });
    var cancel = el('button', { className: 'secondary-action', type: 'button', text: 'Vazgeç', hidden: 'hidden' });
    form.appendChild(el('div', { className: 'form-wide dialog-actions' }, [cancel, submit]));
    form.appendChild(feedback);
    panel.appendChild(form);

    var list = el('div', { className: 'admin-managed-list', 'aria-live': 'polite' });
    var count = el('span', { text: '' });
    panel.appendChild(el('div', { className: 'admin-table' }, [
      el('div', { className: 'table-heading' }, [el('strong', { text: config.heading }), count]),
      list
    ]));

    function showPhoto(src) {
      photoPreview.hidden = !src;
      photoRemove.hidden = !src;
      if (src) photoPreview.src = src; else photoPreview.removeAttribute('src');
    }

    function resetForm() {
      form.reset();
      editingId = null;
      photoMediaId = null;
      showPhoto(null);
      sortInput.value = '0';
      activeInput.checked = true;
      formTitle.textContent = 'Yeni ' + config.noun + ' ekle';
      cancel.hidden = true;
    }

    function edit(item) {
      var values = config.fromItem(item);
      Object.keys(values).forEach(function (key) { if (inputs[key]) inputs[key].value = values[key]; });
      sortInput.value = String(item.sort_order || 0);
      activeInput.checked = item.is_active !== false;
      photoMediaId = item.photo_media_id || null;
      showPhoto(item.photo_url);
      editingId = item.id;
      formTitle.textContent = 'Düzenle: ' + (config.title ? config.title(item) : item.name);
      cancel.hidden = false;
      feedback.textContent = '';
      form.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }

    function render() {
      count.textContent = items.length + ' kayıt';
      list.textContent = '';
      if (!items.length) {
        list.appendChild(el('div', { className: 'admin-managed-row' }, [el('p', { text: 'Henüz kayıt yok.' })]));
        return;
      }
      items.forEach(function (item) {
        var photo = item.photo_url
          ? el('img', { className: 'people-thumb', src: item.photo_url, alt: '' })
          : el('span', { className: 'people-thumb people-thumb-empty', text: String(item.name || '?').trim().charAt(0).toLocaleUpperCase('tr-TR') });
        var actions = el('div', { className: 'shell-actions' });
        if (canWrite()) {
          var editButton = el('button', { type: 'button', className: 'secondary-action', text: 'Düzenle' });
          editButton.addEventListener('click', function () { edit(item); });
          var deleteButton = el('button', { type: 'button', className: 'secondary-action destructive-action', text: 'Sil' });
          deleteButton.addEventListener('click', function () { remove(item, deleteButton); });
          actions.append(editButton, deleteButton);
        }
        list.appendChild(el('div', { className: 'admin-managed-row' }, [
          photo,
          el('div', { className: 'managed-identity' }, [
            el('strong', { text: config.title ? config.title(item) : item.name }),
            el('small', { text: config.describe(item) || '' })
          ]),
          el('span', { className: 'pill', text: item.is_active ? 'SİTEDE' : 'GİZLİ' }),
          actions
        ]));
      });
    }

    async function load() {
      try {
        var data = await request(config.api);
        items = Array.isArray(data.items) ? data.items : [];
        render();
      } catch (error) {
        feedback.textContent = error.message;
      }
    }

    async function remove(item, button) {
      if (!window.confirm('"' + (config.title ? config.title(item) : item.name) + '" silinsin mi?')) return;
      button.disabled = true;
      try {
        await request(config.api + '/' + encodeURIComponent(item.id), { method: 'DELETE' });
        if (editingId === item.id) resetForm();
        feedback.textContent = 'Silindi.';
        await load();
      } catch (error) {
        feedback.textContent = error.message;
        button.disabled = false;
      }
    }

    photoInput.addEventListener('change', async function () {
      var file = photoInput.files && photoInput.files[0];
      if (!file) return;
      photoInput.disabled = true;
      feedback.textContent = 'Fotoğraf yükleniyor…';
      try {
        var dataUrl = await squarePhoto(file);
        var uploaded = await request('/api/media', jsonOptions('POST', { originalName: file.name, dataUrl: dataUrl }));
        photoMediaId = uploaded.media.id;
        showPhoto(dataUrl);
        feedback.textContent = 'Fotoğraf hazır; kaydetmeyi unutmayın.';
      } catch (error) {
        feedback.textContent = error.message;
      } finally {
        photoInput.value = '';
        photoInput.disabled = false;
      }
    });
    photoRemove.addEventListener('click', function () { photoMediaId = null; showPhoto(null); });
    cancel.addEventListener('click', function () { resetForm(); feedback.textContent = ''; });

    form.addEventListener('submit', async function (event) {
      event.preventDefault();
      var values = {};
      Object.keys(inputs).forEach(function (key) { values[key] = inputs[key].value.trim(); });
      var missing = config.fields.filter(function (field) { return field.required && !values[field.name]; });
      if (missing.length) { feedback.textContent = missing.map(function (f) { return f.label; }).join(', ') + ' zorunlu.'; return; }
      var payload = Object.assign(config.toPayload(values), {
        photoMediaId: photoMediaId, sortOrder: Number(sortInput.value) || 0, isActive: activeInput.checked
      });
      submit.disabled = true;
      feedback.textContent = 'Kaydediliyor…';
      try {
        if (editingId) await request(config.api + '/' + encodeURIComponent(editingId), jsonOptions('PATCH', payload));
        else await request(config.api, jsonOptions('POST', payload));
        resetForm();
        feedback.textContent = 'Kaydedildi. Ana sayfaya en geç 30 saniye içinde yansır.';
        await load();
        document.dispatchEvent(new CustomEvent('people:changed', { detail: { panel: config.panel } }));
      } catch (error) {
        feedback.textContent = error.message;
      } finally {
        submit.disabled = false;
      }
    });

    function applyRole() { form.hidden = !canWrite(); render(); }
    // Oturum bilgisi app.js'te sonradan gelir; rol belli olunca form görünürlüğü ayarlanır.
    var tries = 0;
    (function waitRole() {
      if (typeof currentAdminRole === 'string' && currentAdminRole) { applyRole(); return; }
      if (tries++ < 50) setTimeout(waitRole, 200);
    })();
    load();
  }

  function init() { RESOURCES.forEach(setup); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
