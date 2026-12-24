// Web push aboneliği için ortak yardımcı: sitedeki zil düğmesi (bsx.js) ve yönetim paneli (admin-push.js) kullanır.
(function () {
  'use strict';

  function supported() {
    return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window && window.isSecureContext;
  }
  function isIos() {
    var ua = navigator.userAgent || '';
    return /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  }
  function standalone() {
    try { if (window.matchMedia('(display-mode: standalone)').matches) return true; } catch (e) { /* yok */ }
    return navigator.standalone === true;
  }
  function keyBytes(base64) {
    var padded = (base64 + '='.repeat((4 - base64.length % 4) % 4)).replace(/-/g, '+').replace(/_/g, '/');
    var raw = atob(padded);
    var out = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }
  function post(path, body) {
    return fetch(path, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      .then(function (res) {
        if (!res.ok) return res.json().catch(function () { return {}; }).then(function (data) { throw new Error(data.error || 'İstek başarısız.'); });
        return res;
      });
  }
  // Abonelik hatasını anlaşılır hale getirir; asıl hata metni de sona eklenir (sorun giderirken gerekir).
  function friendlyError(error) {
    var detail = error ? [error.name, error.message].filter(Boolean).join(': ') : '';
    var pushServiceOff = error && (error.name === 'AbortError' || /push service|registration failed/i.test(error.message || ''));
    if (typeof console !== 'undefined') console.warn('Bildirim aboneliği oluşturulamadı:', error);
    if (navigator.brave && pushServiceOff) {
      return new Error('Brave\'de bildirim servisi kapalı görünüyor. brave://settings/privacy adresinde "Use Google services for push messaging" seçeneğini açın, Brave\'i tamamen kapatıp açın ve zile tekrar basın. (' + detail + ')');
    }
    return new Error('Bildirim aboneliği oluşturulamadı' + (detail ? ' (' + detail + ')' : '') + '.');
  }
  // Eski bir anahtarla kalmış abonelik varsa (InvalidStateError) onu silip yeniden dener.
  function createSubscription(reg, key) {
    var options = { userVisibleOnly: true, applicationServerKey: keyBytes(key) };
    return reg.pushManager.subscribe(options).catch(function (error) {
      if (!error || error.name !== 'InvalidStateError') throw error;
      return reg.pushManager.getSubscription()
        .then(function (old) { return old ? old.unsubscribe() : null; })
        .then(function () { return reg.pushManager.subscribe(options); });
    });
  }
  function registration() {
    return navigator.serviceWorker.register('/sw.js', { scope: '/' }).then(function () { return navigator.serviceWorker.ready; });
  }
  function getSubscription() {
    if (!supported()) return Promise.resolve(null);
    return navigator.serviceWorker.getRegistration('/').then(function (reg) { return reg ? reg.pushManager.getSubscription() : null; });
  }
  // İzin ister, aboneliği oluşturur ve sunucuya kaydeder. Abonelik nesnesini döner.
  function subscribe() {
    if (!supported()) return Promise.reject(new Error('Bu tarayıcı bildirimleri desteklemiyor.'));
    return Notification.requestPermission().then(function (permission) {
      if (permission !== 'granted') throw new Error(permission === 'denied'
        ? 'Bildirim izni engellenmiş. Tarayıcı ayarlarından bu site için bildirimlere izin verin.'
        : 'Bildirim izni verilmedi.');
      return Promise.all([registration(), fetch('/api/push/key', { credentials: 'same-origin' }).then(function (r) { return r.json(); })]);
    }).then(function (parts) {
      var reg = parts[0];
      var key = parts[1] && parts[1].publicKey;
      if (!key) throw new Error('Bildirim anahtarı alınamadı.');
      return reg.pushManager.getSubscription().then(function (existing) {
        return existing || createSubscription(reg, key).catch(function (error) { throw friendlyError(error); });
      });
    }).then(function (sub) {
      return post('/api/push/subscribe', { subscription: sub.toJSON() }).then(function () { return sub; });
    });
  }
  function unsubscribe() {
    return getSubscription().then(function (sub) {
      if (!sub) return;
      var endpoint = sub.endpoint;
      return sub.unsubscribe().then(function () { return post('/api/push/unsubscribe', { endpoint: endpoint }); });
    });
  }

  window.awPush = {
    supported: supported, isIos: isIos, standalone: standalone,
    getSubscription: getSubscription, subscribe: subscribe, unsubscribe: unsubscribe
  };
})();
