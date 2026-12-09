/* Haber metnine görsel ekleme. Seçilen görsel yüklenir ve metne, imlecin bulunduğu yere kendi satırında
   [görsel:ANAHTAR|Açıklama] olarak eklenir; sitede routes/article-body.js bu satırı görsele çevirir.
   JPG/PNG/WebP en fazla 1600px genişliğe küçültülüp JPEG olarak gönderilir (Vercel istek sınırının altında kalsın);
   hareketli GIF olduğu gibi, en fazla 3 MB. */
(function () {
  'use strict';

  var MAX_WIDTH = 1600;
  var MAX_GIF = 3 * 1024 * 1024;

  function readDataUrl(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { resolve(reader.result); };
      reader.onerror = function () { reject(new Error('Görsel okunamadı.')); };
      reader.readAsDataURL(file);
    });
  }

  function shrink(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var image = new Image();
      image.onload = function () {
        var scale = Math.min(1, MAX_WIDTH / image.naturalWidth);
        var canvas = document.createElement('canvas');
        canvas.width = Math.round(image.naturalWidth * scale);
        canvas.height = Math.round(image.naturalHeight * scale);
        var ctx = canvas.getContext('2d');
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
        URL.revokeObjectURL(url);
        resolve(canvas.toDataURL('image/jpeg', 0.86));
      };
      image.onerror = function () { URL.revokeObjectURL(url); reject(new Error('Görsel açılamadı.')); };
      image.src = url;
    });
  }

  function insertLine(textarea, line) {
    var start = textarea.selectionStart != null ? textarea.selectionStart : textarea.value.length;
    var end = textarea.selectionEnd != null ? textarea.selectionEnd : start;
    var before = textarea.value.slice(0, start);
    var after = textarea.value.slice(end);
    var prefix = before && !/\n$/.test(before) ? '\n' : '';
    var suffix = after && !/^\n/.test(after) ? '\n' : '';
    var inserted = prefix + line + suffix;
    textarea.value = before + inserted + after;
    var caret = before.length + inserted.length;
    textarea.focus();
    textarea.setSelectionRange(caret, caret);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function init() {
    var button = document.getElementById('article-body-image');
    var input = document.getElementById('article-body-image-file');
    var textarea = document.getElementById('article-body');
    var status = document.getElementById('article-body-image-status');
    if (!button || !input || !textarea) return;

    button.addEventListener('click', function () {
      if (textarea.disabled) { status.textContent = 'Bu haberi şu an düzenleyemezsiniz.'; return; }
      input.click();
    });

    input.addEventListener('change', async function () {
      var file = input.files && input.files[0];
      input.value = '';
      if (!file) return;
      var isGif = file.type === 'image/gif';
      if (!/^image\/(jpeg|png|webp|gif)$/.test(file.type)) { status.textContent = 'JPG, PNG, WebP veya GIF seçin.'; return; }
      if (isGif && file.size > MAX_GIF) { status.textContent = 'Hareketli GIF en fazla 3 MB olabilir.'; return; }
      if (!isGif && file.size > 25 * 1024 * 1024) { status.textContent = 'Görsel en fazla 25 MB olabilir.'; return; }
      button.disabled = true;
      status.textContent = 'Görsel yükleniyor…';
      try {
        var dataUrl = isGif ? await readDataUrl(file) : await shrink(file);
        var response = await fetch('/api/media', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ originalName: file.name, dataUrl: dataUrl })
        });
        var data = {};
        try { data = await response.json(); } catch (ignore) { data = {}; }
        if (!response.ok) throw new Error(data.error || 'Görsel yüklenemedi.');
        var caption = (window.prompt('Görsel altında görünecek açıklama (isteğe bağlı):', '') || '')
          .replace(/[\]\r\n|]/g, ' ').trim().slice(0, 300);
        insertLine(textarea, '[görsel:' + data.media.storage_key + (caption ? '|' + caption : '') + ']');
        status.textContent = 'Görsel metne eklendi. Kaydetmeyi unutmayın.';
      } catch (error) {
        status.textContent = error.message || 'Görsel yüklenemedi.';
      } finally {
        button.disabled = false;
      }
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
