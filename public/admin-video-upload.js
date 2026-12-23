/* Panelde video dosyası yükleme. Dosya parçalarla gönderilir (Vercel'de 3 MB, kendi sunucumuzda 8 MB), ilerleme yüzdesi
   gösterilir ve videonun bir karesi küçük resim olarak yüklenir. Kullanım:
     ArtworldVideoUpload.mount(kutu, { onChange(file) {} })  → { set(file), clear(), value() }
   file = { id, url, name } ya da null. Sunucu: routes/video-files.js. */
(function () {
  'use strict';

  var TYPES = ['video/mp4', 'video/webm', 'video/quicktime'];

  async function request(url, options) {
    var response = await fetch(url, Object.assign({ credentials: 'same-origin' }, options));
    var data = {};
    try { data = await response.json(); } catch (ignore) { data = {}; }
    if (!response.ok) throw new Error(data.error || 'Video yüklenemedi.');
    return data;
  }

  function json(method, body) {
    return { method: method, headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body || {}) };
  }

  // Videodan bir kare alıp JPEG olarak yükler. Tarayıcı videoyu çözemezse (ör. bazı MOV'lar) sessizce atlanır.
  function capturePoster(file) {
    return new Promise(function (resolve) {
      var url = URL.createObjectURL(file);
      var video = document.createElement('video');
      var done = false;
      function finish(value) { if (done) return; done = true; URL.revokeObjectURL(url); resolve(value); }
      video.muted = true;
      video.playsInline = true;
      video.preload = 'auto';
      video.onloadedmetadata = function () { video.currentTime = Math.min(1, (video.duration || 2) / 2); };
      video.onseeked = function () {
        try {
          var scale = Math.min(1, 1280 / (video.videoWidth || 1280));
          var canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
          canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
          canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
          finish(canvas.toDataURL('image/jpeg', 0.82));
        } catch (ignore) { finish(null); }
      };
      video.onerror = function () { finish(null); };
      setTimeout(function () { finish(null); }, 15000);
      video.src = url;
    });
  }

  // Sunucunun kabul ettiği en büyük boyut (Vercel'de 150 MB, kendi sunucumuzda 2 GB).
  var limitPromise = null;
  function limit() {
    if (!limitPromise) {
      limitPromise = request('/api/admin/video-files', { headers: { Accept: 'application/json' } })
        .catch(function () { limitPromise = null; return { maxBytes: 150 * 1024 * 1024, label: '150 MB' }; });
    }
    return limitPromise;
  }

  // Yükleme sürerken sayfadan çıkılırsa tarayıcı uyarır.
  var uploading = 0;
  window.addEventListener('beforeunload', function (event) {
    if (!uploading) return;
    event.preventDefault();
    event.returnValue = '';
  });

  async function upload(file, onProgress) {
    if (TYPES.indexOf(file.type) === -1) throw new Error('Video MP4, WebM ya da MOV olmalı.');
    var max = await limit();
    if (file.size > max.maxBytes) throw new Error('Video en fazla ' + max.label + ' olabilir. Daha düşük çözünürlükte dışa aktarıp yeniden deneyin.');
    uploading += 1;
    try { return await sendFile(file, onProgress); } finally { uploading -= 1; }
  }

  async function sendFile(file, onProgress) {
    var started = await request('/api/admin/video-files', json('POST', { originalName: file.name, mimeType: file.type, byteSize: file.size }));
    for (var index = 0; index < started.chunkCount; index += 1) {
      var part = file.slice(index * started.chunkSize, Math.min(file.size, (index + 1) * started.chunkSize));
      var attempt = 0;
      for (;;) {
        try {
          await request('/api/admin/video-files/' + started.id + '/chunks/' + index, {
            method: 'PUT', headers: { 'Content-Type': 'application/octet-stream', Accept: 'application/json' }, body: part
          });
          break;
        } catch (error) {
          attempt += 1;
          if (attempt >= 3) throw error;
        }
      }
      if (onProgress) onProgress(Math.round(((index + 1) / started.chunkCount) * 100));
    }
    var posterMediaId = null;
    var poster = await capturePoster(file);
    if (poster) {
      try {
        var media = await request('/api/media', json('POST', { originalName: file.name.replace(/\.[^.]+$/, '') + '-kapak.jpg', dataUrl: poster }));
        posterMediaId = media.media && media.media.id;
      } catch (ignore) { posterMediaId = null; }
    }
    var done = await request('/api/admin/video-files/' + started.id + '/complete', json('POST', { posterMediaId: posterMediaId }));
    return { id: done.id, url: done.url, name: done.name };
  }

  function mount(root, options) {
    options = options || {};
    var current = null;
    root.classList.add('video-upload');
    root.innerHTML = '<input type="file" accept="video/mp4,video/webm,video/quicktime" class="video-upload-input">'
      + '<div class="video-upload-current" hidden><span class="video-upload-name"></span>'
      + '<a class="video-upload-open" target="_blank" rel="noopener">İzle</a>'
      + '<button type="button" class="secondary-action video-upload-remove">Videoyu kaldır</button></div>'
      + '<progress class="video-upload-progress" max="100" value="0" hidden></progress>'
      + '<span class="video-upload-status form-help" role="status" aria-live="polite"></span>';
    var input = root.querySelector('.video-upload-input');
    var box = root.querySelector('.video-upload-current');
    var name = root.querySelector('.video-upload-name');
    var open = root.querySelector('.video-upload-open');
    var progress = root.querySelector('.video-upload-progress');
    var status = root.querySelector('.video-upload-status');

    function render() {
      box.hidden = !current;
      input.hidden = Boolean(current);
      if (current) { name.textContent = current.name || 'Yüklenen video'; open.href = current.url; }
    }
    function set(file, silent) {
      current = file && file.id ? file : null;
      render();
      if (!silent && options.onChange) options.onChange(current);
    }

    root.querySelector('.video-upload-remove').addEventListener('click', function () { set(null); status.textContent = ''; });
    input.addEventListener('change', async function () {
      var file = input.files && input.files[0];
      if (!file) return;
      input.disabled = true;
      progress.hidden = false;
      progress.value = 0;
      status.textContent = 'Video yükleniyor… %0';
      try {
        var uploaded = await upload(file, function (percent) { progress.value = percent; status.textContent = 'Video yükleniyor… %' + percent; });
        set(uploaded);
        status.textContent = 'Video yüklendi. Kaydetmeyi unutmayın.';
      } catch (error) {
        status.textContent = error.message || 'Video yüklenemedi.';
      } finally {
        input.value = '';
        input.disabled = false;
        progress.hidden = true;
      }
    });
    render();
    return {
      set: function (file) { set(file, true); status.textContent = ''; },
      clear: function () { set(null, true); status.textContent = ''; },
      value: function () { return current; }
    };
  }

  window.ArtworldVideoUpload = { mount: mount, upload: upload, limit: limit };
})();
