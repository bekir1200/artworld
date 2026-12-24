/* Hesabım (her personel): parola değiştirme + kendi açık oturumları.
   Kullanıcılar sekmesi (yalnız yönetici): bütün açık oturumlar, tek tek ya da kişi bazında kapatma.
   Sunucu: routes/sessions.js. */
(function () {
  'use strict';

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
    return { method: method, headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body || {}) };
  }
  function when(value) {
    if (!value) return '—';
    var date = new Date(value);
    var diff = Date.now() - date.getTime();
    if (diff < 2 * 60 * 1000) return 'şimdi';
    if (diff < 60 * 60 * 1000) return Math.round(diff / 60000) + ' dk önce';
    return date.toLocaleString('tr-TR', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
  }
  var ROLE_LABELS = { admin: 'Yönetici', editor_in_chief: 'Yazı işleri müdürü', editor: 'Editör', reporter: 'Muhabir', ad_sales: 'Reklam satış', crm_manager: 'CRM sorumlusu' };

  function sessionRow(s, actions, showUser) {
    var title = showUser ? (s.displayName + ' · ' + (ROLE_LABELS[s.role] || s.role)) : s.device;
    var detail = [showUser ? s.device : '', s.ip ? 'IP ' + s.ip : '', 'Giriş: ' + when(s.createdAt), 'Son görülme: ' + when(s.lastSeenAt)]
      .filter(Boolean).join(' · ');
    return el('div', { className: 'session-row' }, [
      el('div', { className: 'managed-identity' }, [el('strong', { text: title }), el('small', { text: detail })]),
      el('div', { className: 'session-actions' }, [s.current ? el('span', { className: 'pill live-pill', text: 'Bu oturum' }) : null].concat(actions))
    ]);
  }

  // ---------------------------------------------------------------- Hesabım
  var account = document.querySelector('.admin-content[data-panel="hesabim"]');
  if (account) {
    var a = {};
    account.textContent = '';
    account.appendChild(el('div', { className: 'panel-intro' }, [el('div', null, [
      el('span', { className: 'section-kicker', text: 'HESABIM' }),
      el('h3', { text: 'Parola ve oturumlar' }),
      el('p', { text: 'Parolanızı değiştirdiğinizde diğer cihazlardaki oturumlarınız kapanır; bu cihazda oturumunuz açık kalır.' })
    ])]));
    a.current = el('input', { type: 'password', name: 'currentPassword', autocomplete: 'current-password', required: 'required', maxlength: '256' });
    a.next = el('input', { type: 'password', name: 'newPassword', autocomplete: 'new-password', required: 'required', minlength: '6', maxlength: '256' });
    a.confirm = el('input', { type: 'password', name: 'confirmPassword', autocomplete: 'new-password', required: 'required', minlength: '6', maxlength: '256' });
    a.feedback = el('p', { className: 'form-feedback', role: 'status', 'aria-live': 'polite' });
    a.submit = el('button', { type: 'submit', className: 'primary-action', text: 'Parolamı değiştir' });
    a.form = el('form', { className: 'admin-form-grid', novalidate: 'novalidate' }, [
      el('div', { className: 'form-wide' }, [el('h4', { text: 'Parolamı değiştir' })]),
      el('label', { className: 'form-wide' }, ['Mevcut parola', a.current]),
      el('label', null, ['Yeni parola (en az 6 karakter)', a.next]),
      el('label', null, ['Yeni parola (tekrar)', a.confirm]),
      el('div', { className: 'form-wide dialog-actions' }, [a.submit]),
      a.feedback
    ]);
    account.appendChild(a.form);

    a.others = el('button', { type: 'button', className: 'secondary-action', text: 'Diğer oturumlarımı kapat' });
    a.list = el('div', { className: 'admin-managed-list', 'aria-live': 'polite' });
    a.listFeedback = el('p', { className: 'form-feedback', role: 'status' });
    account.appendChild(el('div', { className: 'admin-table' }, [
      el('div', { className: 'table-heading' }, [el('strong', { text: 'Açık oturumlarım' }), a.others]),
      a.list, a.listFeedback
    ]));

    var loadOwn = async function () {
      try {
        var data = await request('/api/account/sessions');
        a.list.textContent = '';
        (data.sessions || []).forEach(function (s) { a.list.appendChild(sessionRow(s, [], false)); });
        a.others.style.display = (data.sessions || []).some(function (s) { return !s.current; }) ? '' : 'none';
      } catch (error) { a.listFeedback.textContent = error.message; }
    };

    a.form.addEventListener('submit', async function (event) {
      event.preventDefault();
      a.feedback.classList.remove('is-error');
      if (a.next.value !== a.confirm.value) { a.feedback.textContent = 'Yeni parolalar aynı değil.'; return; }
      if (a.next.value.length < 6) { a.feedback.textContent = 'Yeni parola en az 6 karakter olmalı.'; return; }
      a.submit.disabled = true;
      a.feedback.textContent = 'Kaydediliyor…';
      try {
        var result = await request('/api/account/password', json('POST', { currentPassword: a.current.value, newPassword: a.next.value }));
        a.form.reset();
        a.feedback.textContent = 'Parolanız değiştirildi.' + (result.sessionsRevoked ? ' Diğer cihazlardaki ' + result.sessionsRevoked + ' oturum kapatıldı.' : '');
        loadOwn();
      } catch (error) {
        a.feedback.textContent = error.message;
      } finally {
        a.submit.disabled = false;
      }
    });
    a.others.addEventListener('click', async function () {
      if (!window.confirm('Bu cihaz dışındaki bütün oturumlarınız kapatılsın mı?')) return;
      try {
        var r = await request('/api/account/sessions/revoke-others', json('POST'));
        a.listFeedback.textContent = r.revoked + ' oturum kapatıldı.';
        loadOwn();
      } catch (error) { a.listFeedback.textContent = error.message; }
    });
    loadOwn();
  }

  // ---------------------------------------------------- Yönetici: açık oturumlar
  var users = document.querySelector('.admin-content[data-panel="kullanicilar"]');
  if (users) {
    var u = {};
    u.refresh = el('button', { type: 'button', text: 'Yenile' });
    u.count = el('span', { text: '' });
    u.list = el('div', { className: 'admin-managed-list', 'aria-live': 'polite' });
    u.feedback = el('p', { className: 'form-feedback', role: 'status' });
    var card = el('div', { className: 'admin-table', id: 'admin-sessions' }, [
      el('div', { className: 'table-heading' }, [el('strong', { text: 'Açık oturumlar' }), u.count, u.refresh]),
      u.list, u.feedback
    ]);
    card.style.display = 'none';
    users.appendChild(card);

    var loadAll = async function () {
      try {
        var data = await request('/api/admin/sessions');
        card.style.display = '';
        var sessions = data.sessions || [];
        var people = {};
        sessions.forEach(function (s) { people[s.userId] = (people[s.userId] || 0) + 1; });
        u.count.textContent = sessions.length + ' oturum · ' + Object.keys(people).length + ' kişi';
        u.list.textContent = '';
        if (!sessions.length) { u.list.appendChild(el('p', { className: 'dialog-empty', text: 'Açık oturum yok.' })); return; }
        var shown = {};
        sessions.forEach(function (s) {
          var close = el('button', { type: 'button', className: 'secondary-action', text: 'Kapat' });
          close.addEventListener('click', async function () {
            if (!window.confirm(s.current ? 'Bu, şu an kullandığınız oturum. Kapatırsanız çıkış yapılır. Devam edilsin mi?' : s.displayName + ' kişisinin bu oturumu kapatılsın mı?')) return;
            try {
              var r = await request('/api/admin/sessions/' + encodeURIComponent(s.id), { method: 'DELETE', headers: { Accept: 'application/json' } });
              if (r.current) { window.location.href = '/giris'; return; }
              u.feedback.textContent = 'Oturum kapatıldı.';
              loadAll();
            } catch (error) { u.feedback.textContent = error.message; }
          });
          var actions = [close];
          if (people[s.userId] > 1 && !shown[s.userId]) {
            shown[s.userId] = true;
            var all = el('button', { type: 'button', className: 'secondary-action', text: 'Tümünü kapat (' + people[s.userId] + ')' });
            all.addEventListener('click', async function () {
              if (!window.confirm(s.displayName + ' kişisinin bütün oturumları kapatılsın mı?' + (s.current ? ' (Sizin bu oturumunuz açık kalır.)' : ''))) return;
              try {
                var r = await request('/api/admin/sessions/user/' + encodeURIComponent(s.userId) + '/revoke', json('POST'));
                u.feedback.textContent = r.revoked + ' oturum kapatıldı.';
                loadAll();
              } catch (error) { u.feedback.textContent = error.message; }
            });
            actions.push(all);
          }
          u.list.appendChild(sessionRow(s, actions, true));
        });
      } catch (error) {
        if (error.status !== 403 && error.status !== 401) { card.style.display = ''; u.feedback.textContent = error.message; }
      }
    };
    u.refresh.addEventListener('click', loadAll);
    loadAll();
  }
})();
