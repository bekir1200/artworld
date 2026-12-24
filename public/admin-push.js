/* Bildirimler (Yönetim > İçerik > Bildirimler). Okuyuculara web push gönderir; sunucu: routes/push.js.
   Haber listesindeki "Bildirim" düğmesi bu sekmeyi o haberle doldurulmuş açar (aw:push-article olayı). */
(function () {
  'use strict';

  var panel = document.querySelector('.admin-content[data-panel="bildirimler"]');
  if (!panel) return;

  var API = '/api/admin/push';
  var ui = {};
  var state = { articles: [], autoBreaking: false, loaded: false, pendingArticle: null };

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
    if (!response.ok) { var error = new Error(data.error || 'İşlem başarısız.'); error.status = response.status; throw error; }
    return data;
  }

  function json(method, body) {
    return { method: method, headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) };
  }

  function setFeedback(message, isError) {
    ui.feedback.textContent = message || '';
    ui.feedback.classList.toggle('is-error', Boolean(isError));
  }

  function formatDate(value) {
    if (!value) return '—';
    var date = new Date(value);
    return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('tr-TR', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
  }

  function buildShell() {
    panel.textContent = '';
    panel.appendChild(el('div', { className: 'panel-intro' }, [
      el('div', null, [
        el('span', { className: 'section-kicker', text: 'WEB PUSH' }),
        el('h3', { text: 'Bildirimler' }),
        el('p', { text: 'Sitedeki zil düğmesiyle abone olan okuyuculara anlık bildirim gönderin. Bildirime tıklayan okuyucu seçtiğiniz habere gider. iPhone kullanıcıları bildirimi, siteyi "Ana Ekrana Ekle" ile ekledikten sonra alır.' })
      ])
    ]));
    ui.stats = el('div', { className: 'workflow' });
    panel.appendChild(ui.stats);

    // Bu cihaz: test için panelin açık olduğu tarayıcıyı abone yapar.
    ui.deviceText = el('span', { text: 'Bu cihaz kontrol ediliyor…' });
    ui.deviceBtn = el('button', { type: 'button', className: 'secondary-action', text: 'Bu cihazda bildirimleri aç', hidden: 'hidden' });
    ui.auto = el('input', { type: 'checkbox', name: 'autoBreaking' });
    panel.appendChild(el('div', { className: 'admin-form-grid' }, [
      el('div', { className: 'form-wide' }, [el('h4', { text: 'Bu cihaz ve otomatik gönderim' })]),
      el('div', { className: 'form-wide push-device-row' }, [ui.deviceText, ui.deviceBtn]),
      el('label', { className: 'article-check-option form-wide' }, [ui.auto, ' "Son dakika" işaretli haber yayına girince bildirimi otomatik gönder'])
    ]));

    ui.article = el('select', { name: 'articleId' });
    ui.fields = {
      title: el('input', { name: 'title', maxlength: '120', required: 'required', placeholder: 'Bildirim başlığı' }),
      body: el('textarea', { name: 'body', rows: '3', maxlength: '240', placeholder: 'Kısa açıklama (isteğe bağlı)' }),
      url: el('input', { name: 'url', maxlength: '1000', placeholder: '/haber/...' }),
      imageUrl: el('input', { name: 'imageUrl', maxlength: '1000', placeholder: '/media/... (isteğe bağlı)' })
    };
    ui.preview = el('div', { className: 'push-preview', 'aria-hidden': 'true' }, [
      el('img', { src: '/icons/icon-192.png', alt: '', width: '40', height: '40' }),
      el('div', null, [el('strong', { text: 'Bildirim başlığı' }), el('span', { text: '' })])
    ]);
    ui.feedback = el('p', { className: 'form-feedback', role: 'status' });
    ui.test = el('button', { type: 'button', className: 'secondary-action', text: 'Bu cihaza test gönder' });
    ui.send = el('button', { type: 'submit', className: 'primary-action', text: 'Tüm abonelere gönder' });
    ui.form = el('form', { className: 'admin-form-grid', novalidate: 'novalidate' });
    ui.form.appendChild(el('div', { className: 'form-wide' }, [el('h4', { text: 'Yeni bildirim' })]));
    ui.form.appendChild(el('label', { className: 'form-wide' }, ['Haber (seçince alanlar dolar)', ui.article]));
    ui.form.appendChild(el('label', { className: 'form-wide' }, ['Başlık', ui.fields.title]));
    ui.form.appendChild(el('label', { className: 'form-wide' }, ['Metin', ui.fields.body]));
    ui.form.appendChild(el('label', null, ['Açılacak sayfa', ui.fields.url]));
    ui.form.appendChild(el('label', null, ['Görsel', ui.fields.imageUrl]));
    ui.form.appendChild(el('div', { className: 'form-wide' }, [ui.preview]));
    ui.form.appendChild(el('div', { className: 'form-wide dialog-actions' }, [ui.test, ui.send]));
    ui.form.appendChild(ui.feedback);
    panel.appendChild(ui.form);

    ui.count = el('span', { text: '' });
    ui.refresh = el('button', { type: 'button', className: 'secondary-action', text: 'Yenile' });
    ui.list = el('div', { className: 'admin-managed-list', 'aria-live': 'polite' });
    panel.appendChild(el('div', { className: 'admin-table' }, [
      el('div', { className: 'table-heading' }, [el('strong', { text: 'Gönderilen bildirimler' }), ui.count, ui.refresh]),
      ui.list
    ]));

    ui.article.addEventListener('change', function () { pickArticle(ui.article.value); });
    ['title', 'body'].forEach(function (key) { ui.fields[key].addEventListener('input', renderPreview); });
    ui.auto.addEventListener('change', saveAuto);
    ui.deviceBtn.addEventListener('click', toggleDevice);
    ui.test.addEventListener('click', function () { send(true); });
    ui.refresh.addEventListener('click', function () { load(); });
    ui.form.addEventListener('submit', function (event) { event.preventDefault(); send(false); });
  }

  function renderPreview() {
    var strong = ui.preview.querySelector('strong');
    var span = ui.preview.querySelector('span');
    strong.textContent = ui.fields.title.value.trim() || 'Bildirim başlığı';
    span.textContent = ui.fields.body.value.trim();
  }

  function renderStats(data) {
    var last = (data.history || []).find(function (h) { return !h.is_test; });
    var stats = [
      ['Abone', data.subscribers],
      ['Son 7 günde yeni', data.subscribersWeek],
      ['Son bildirim', last ? formatDate(last.created_at) : '—'],
      ['Son bildirim tıklanma', last ? String(last.click_count) : '—']
    ];
    ui.stats.textContent = '';
    stats.forEach(function (s) { ui.stats.appendChild(el('div', null, [el('span', { text: s[0] }), el('b', { text: String(s[1]) })])); });
  }

  function renderArticles() {
    var current = ui.article.value;
    ui.article.textContent = '';
    ui.article.appendChild(el('option', { value: '', text: '— Haber seçin ya da alanları elle doldurun —' }));
    state.articles.forEach(function (a) {
      var mark = (a.is_breaking ? 'SON DAKİKA · ' : '') + (a.notified ? '✓ bildirildi · ' : '');
      ui.article.appendChild(el('option', { value: String(a.id), text: mark + a.headline }));
    });
    ui.article.value = current;
  }

  function renderHistory(history) {
    ui.count.textContent = history.length ? history.length + ' kayıt' : '';
    ui.list.textContent = '';
    if (!history.length) {
      ui.list.appendChild(el('div', { className: 'admin-managed-row' }, [el('p', { text: 'Henüz bildirim gönderilmedi.' })]));
      return;
    }
    history.forEach(function (h) {
      var kind = h.is_test ? 'Test' : (h.is_auto ? 'Otomatik' : 'Elle');
      var progress = h.status === 'sending' ? 'Gönderiliyor ' + h.sent_count + '/' + h.target_count : h.sent_count + '/' + h.target_count + ' iletildi';
      var detail = [formatDate(h.created_at), kind, h.sent_by_name || '', progress,
        h.click_count + ' tıklama', h.removed_count ? h.removed_count + ' eski abone silindi' : '', h.failed_count ? h.failed_count + ' hata' : '']
        .filter(Boolean).join(' · ');
      ui.list.appendChild(el('div', { className: 'push-history-row' }, [
        el('div', { className: 'managed-identity' }, [el('strong', { text: h.title }), el('small', { text: detail })]),
        el('span', { className: 'pill ' + (h.status === 'sending' ? 'review-pill' : (h.is_test ? 'draft-pill' : 'live-pill')), text: h.status === 'sending' ? 'Gönderiliyor' : kind })
      ]));
    });
  }

  async function pickArticle(id) {
    if (!id) return;
    try {
      var data = await request(API + '/article/' + encodeURIComponent(id));
      ui.article.value = String(id);
      ui.fields.title.value = data.title || '';
      ui.fields.body.value = data.body || '';
      ui.fields.url.value = data.url || '';
      ui.fields.imageUrl.value = data.imageUrl || '';
      renderPreview();
      setFeedback('');
    } catch (error) {
      setFeedback(error.message, true);
    }
  }

  function payload(test, force) {
    return {
      articleId: ui.article.value || null,
      title: ui.fields.title.value.trim(),
      body: ui.fields.body.value.trim(),
      url: ui.fields.url.value.trim(),
      imageUrl: ui.fields.imageUrl.value.trim(),
      test: test, force: Boolean(force)
    };
  }

  async function send(test, force) {
    var body = payload(test, force);
    if (!body.title) { setFeedback('Başlık zorunludur.', true); return; }
    if (!body.url) { setFeedback('Bildirimin açacağı sayfayı seçin.', true); return; }
    if (test) {
      var sub = window.awPush ? await window.awPush.getSubscription().catch(function () { return null; }) : null;
      if (!sub) { setFeedback('Önce "Bu cihazda bildirimleri aç" düğmesine basın.', true); return; }
      body.endpoint = sub.endpoint;
    } else if (!force && !window.confirm('Bu bildirim tüm abonelere gönderilecek. Emin misiniz?')) {
      return;
    }
    ui.send.disabled = true; ui.test.disabled = true;
    setFeedback('Gönderiliyor…');
    try {
      var result = await request(API + '/send', json('POST', body));
      setFeedback(test ? 'Test bildirimi bu cihaza gönderildi.' : result.targetCount + ' aboneye gönderiliyor. İlerleme aşağıdaki listede görünür.');
      if (!test) { ui.form.reset(); renderPreview(); }
      await load();
      setTimeout(load, 4000);
    } catch (error) {
      if (error.status === 409 && !test && window.confirm(error.message + '\n\nYine de gönderilsin mi?')) {
        ui.send.disabled = false; ui.test.disabled = false;
        return send(false, true);
      }
      setFeedback(error.message, true);
    } finally {
      ui.send.disabled = false; ui.test.disabled = false;
    }
  }

  async function saveAuto() {
    try {
      var data = await request(API + '/settings', json('PUT', { autoBreaking: ui.auto.checked }));
      setFeedback(data.autoBreaking ? 'Son dakika haberleri yayına girince bildirim otomatik gidecek.' : 'Otomatik bildirim kapatıldı.');
    } catch (error) {
      ui.auto.checked = !ui.auto.checked;
      setFeedback(error.message, true);
    }
  }

  async function refreshDevice() {
    var api = window.awPush;
    if (!api || !api.supported()) {
      ui.deviceText.textContent = api && api.isIos() && !api.standalone()
        ? 'Bu iPhone\'da test için siteyi "Ana Ekrana Ekle" ile ekleyip paneli oradan açın.'
        : 'Bu tarayıcı bildirimleri desteklemiyor.';
      ui.deviceBtn.hidden = true;
      return;
    }
    var sub = await api.getSubscription().catch(function () { return null; });
    ui.deviceText.textContent = sub ? 'Bu cihaz bildirim alıyor.' : 'Bu cihaz bildirim almıyor.';
    ui.deviceBtn.textContent = sub ? 'Bu cihazda bildirimleri kapat' : 'Bu cihazda bildirimleri aç';
    ui.deviceBtn.hidden = false;
  }

  async function toggleDevice() {
    var api = window.awPush;
    ui.deviceBtn.disabled = true;
    try {
      var sub = await api.getSubscription();
      if (sub) await api.unsubscribe(); else await api.subscribe();
      await refreshDevice();
      await load();
    } catch (error) {
      setFeedback(error.message, true);
    } finally {
      ui.deviceBtn.disabled = false;
    }
  }

  async function load() {
    try {
      var data = await request(API);
      state.articles = data.articles || [];
      state.autoBreaking = Boolean(data.autoBreaking);
      state.loaded = true;
      ui.auto.checked = state.autoBreaking;
      renderStats(data);
      renderArticles();
      renderHistory(data.history || []);
      if (state.pendingArticle) { var id = state.pendingArticle; state.pendingArticle = null; pickArticle(id); }
    } catch (error) {
      if (error.status !== 403) setFeedback(error.message, true);
    }
  }

  document.addEventListener('aw:push-article', function (event) {
    var id = event.detail && event.detail.id;
    if (!id) return;
    if (state.loaded) pickArticle(id); else state.pendingArticle = id;
    panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  buildShell();
  renderPreview();
  refreshDevice();
  load();
})();
