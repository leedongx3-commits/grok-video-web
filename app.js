/*!
 * grok-video-web — 🎬 Grok 영상 스튜디오
 *
 * 정적 프런트엔드입니다. 공개 저장소(GitHub Pages)에 올라가므로
 * 개인정보 · API 키 · 비밀값은 이 파일에 두지 않습니다.
 *  · 로그인: Google Identity Services ID 토큰 → POST /api/auth/google → 24시간 세션 토큰
 *  · 세션 토큰은 sessionStorage 에만 보관하고, API 가 401 이면 즉시 로그아웃합니다.
 *  · 영상 생성/조회: 인증된 ai-office-relay /api/grok-video/* (xAI 키는 서버에만 있음)
 *  · 최근 생성 기록: 이 브라우저 localStorage 에만 저장
 */
(function () {
  'use strict';

  // ─────────────────────────────────────────────────────────────────── 설정
  var RAW_CONFIG = window.GROK_VIDEO_CONFIG || {};
  var SESSION_KEY = 'grok-video.session';
  var THEME_KEY = 'grok-video.theme';
  var RECENT_KEY = 'grok-video.recent.v1';
  var RECENT_MAX = 30;
  var POLL_INTERVAL_MS = 5000;
  var POLL_MAX_ATTEMPTS = 180; // 5초 × 180 = 15분
  var AUTH_RETRY_DELAY_MS = 1500;
  var AUTH_MAX_RETRIES = 1;

  // xAI 공식 단가 (USD / 생성 영상 1초, 2026-12 docs.x.ai 기준)
  var PRICES = {
    'grok-imagine-video-1.5-lite': { '480p': 0.02, '720p': 0.03, '1080p': 0.14 },
    'grok-imagine-video': { '480p': 0.05, '720p': 0.07 },
    'grok-imagine-video-1.5': { '480p': 0.08, '720p': 0.14, '1080p': 0.25 }
  };

  // 사진 첨부(Image-to-Video) 설정
  var PHOTO_MAX_LONG_SIDE = 1280;
  var PHOTO_JPEG_QUALITY = 0.85;
  var PHOTO_MAX_SOURCE_BYTES = 25 * 1024 * 1024; // 원본 파일 상한 (메모리 보호)
  var PHOTO_MAX_OUTPUT_BYTES = 5 * 1024 * 1024;  // 서버(grok_video.MAX_IMAGE_BYTES)와 동일
  var PHOTO_TYPES = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'];
  // xAI 공식 단가: 이미지 입력 비용 (USD / 장, 2026-12 docs.grok.com)
  var IMAGE_PRICE = {
    'grok-imagine-video-1.5-lite': 0.01,
    'grok-imagine-video': 0.002,
    'grok-imagine-video-1.5': 0.01
  };

  var MODELS = [
    {
      id: 'grok-imagine-video-1.5-lite',
      name: 'Video 1.5 Lite',
      tag: '기본 · 최저가',
      desc: '480p 초 $0.02 · 720p 초 $0.03 · 10초면 $0.20부터'
    },
    {
      id: 'grok-imagine-video',
      name: 'Video (편집·확장용)',
      tag: '표준',
      desc: '480p 초 $0.05 · 720p 초 $0.07 · 최대 720p'
    },
    {
      id: 'grok-imagine-video-1.5',
      name: 'Video 1.5',
      tag: '고화질',
      desc: '480p 초 $0.08 · 720p 초 $0.14 · 참조·음성·프레임 고정'
    }
  ];

  var STATUS_LABEL = {
    pending: '생성 중',
    done: '완료',
    failed: '실패',
    expired: '만료'
  };

  var state = {
    session: null,
    model: 'grok-imagine-video-1.5-lite',
    duration: 5,
    resolution: '480p',
    aspect: '16:9',
    recent: [],
    activeId: null,
    timers: {},
    attempts: {},
    googleAttempts: 0,
    googleTimer: 0,
    toastTimer: 0,
    elapsedTimer: 0,
    submitting: false,
    photo: null,
    photoDragDepth: 0
  };

  // ──────────────────────────────────────────────────────────────── 작은 도구
  function $(id) { return document.getElementById(id); }

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function pad2(n) { return n < 10 ? '0' + n : String(n); }

  function genId(prefix) {
    return (prefix || 'id') + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  }

  function fmtDateTime(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  function money(usd) {
    var n = Number(usd);
    if (!isFinite(n)) return '-';
    return '$' + n.toFixed(2);
  }

  function moneyFine(usd) {
    var n = Number(usd);
    if (!isFinite(n)) return '-';
    if (n > 0 && n < 0.01) return '$' + n.toFixed(3);
    return '$' + n.toFixed(2);
  }

  function fmtBytes(n) {
    n = Number(n) || 0;
    if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(n >= 10 * 1024 * 1024 ? 0 : 1) + 'MB';
    if (n >= 1024) return Math.round(n / 1024) + 'KB';
    return n + 'B';
  }

  function dataUrlBytes(dataUrl) {
    var s = String(dataUrl || '');
    var i = s.indexOf(',');
    if (i < 0) return 0;
    var b64 = s.slice(i + 1);
    var pad = 0;
    if (b64.slice(-1) === '=') pad += 1;
    if (b64.slice(-2, -1) === '=') pad += 1;
    return Math.floor(b64.length * 3 / 4) - pad;
  }

  function isPlaceholder(value) {
    var v = String(value || '').trim();
    if (!v) return true;
    return /YOUR_|your-relay|example\.com|^GOOGLE_CLIENT_ID$|^RELAY_BASE_URL$/i.test(v);
  }

  function googleClientId() {
    var v = String(RAW_CONFIG.GOOGLE_CLIENT_ID || '').trim();
    return isPlaceholder(v) ? '' : v;
  }

  function relayBaseUrl() {
    var v = String(RAW_CONFIG.RELAY_BASE_URL || '').trim().replace(/\/+$/, '');
    return isPlaceholder(v) ? '' : v;
  }

  function safeUrl(url) {
    return (typeof url === 'string' && /^https:\/\//i.test(url)) ? url : '';
  }

  // ───────────────────────────────────────────────────── 세션 (sessionStorage)
  function writeSession() {
    try { sessionStorage.setItem(SESSION_KEY, JSON.stringify(state.session)); } catch (err) { /* noop */ }
  }

  function readSession() {
    try {
      var raw = sessionStorage.getItem(SESSION_KEY);
      if (!raw) return null;
      var s = JSON.parse(raw);
      if (!s || !s.token) return null;
      if (s.exp && Date.now() > Number(s.exp)) return null;
      return s;
    } catch (err) {
      return null;
    }
  }

  function clearSessionStorage() {
    try { sessionStorage.removeItem(SESSION_KEY); } catch (err) { /* noop */ }
  }

  // ───────────────────────────────────────────────────── 최근 생성 (localStorage)
  function loadRecent() {
    try {
      var raw = localStorage.getItem(RECENT_KEY);
      var parsed = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(function (it) { return it && typeof it === 'object' && it.id; });
    } catch (err) {
      return [];
    }
  }

  function saveRecent() {
    try { localStorage.setItem(RECENT_KEY, JSON.stringify(state.recent)); } catch (err) { /* 저장 공간 초과·차단 시 무시 */ }
  }

  function findItem(id) {
    for (var i = 0; i < state.recent.length; i += 1) {
      if (state.recent[i].id === id) return state.recent[i];
    }
    return null;
  }

  function isFinished(item) {
    return item && (item.status === 'done' || item.status === 'failed' || item.status === 'expired');
  }

  // ───────────────────────────────────────────────────────────────── 테마
  var THEME_ORDER = ['auto', 'light', 'dark'];
  var THEME_LABEL = { auto: '🖥 자동', light: '☀️ 라이트', dark: '🌙 다크' };

  function currentTheme() {
    try {
      var v = localStorage.getItem(THEME_KEY);
      return THEME_ORDER.indexOf(v) >= 0 ? v : 'auto';
    } catch (err) { return 'auto'; }
  }

  function applyTheme() {
    var t = currentTheme();
    if (t === 'auto') document.documentElement.removeAttribute('data-theme');
    else document.documentElement.setAttribute('data-theme', t);
    var btn = $('theme-btn');
    if (btn) {
      btn.textContent = THEME_LABEL[t];
      btn.title = '테마: ' + THEME_LABEL[t] + ' (누르면 바뀜)';
    }
  }

  function cycleTheme() {
    var cur = currentTheme();
    var next = THEME_ORDER[(THEME_ORDER.indexOf(cur) + 1) % THEME_ORDER.length];
    try { localStorage.setItem(THEME_KEY, next); } catch (err) { /* noop */ }
    applyTheme();
  }

  // ────────────────────────────────────────────────────────────────── API
  function ApiError(status, message, detail) {
    this.status = status;
    this.message = message || '';
    this.detail = detail || '';
  }

  function api(method, path, body) {
    var base = relayBaseUrl();
    if (!base) return Promise.reject(new ApiError(0, 'RELAY_BASE_URL 이 설정되지 않았어요.'));
    var headers = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (state.session && state.session.token) headers.Authorization = 'Bearer ' + state.session.token;
    return fetch(base + path, {
      method: method,
      headers: headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      cache: 'no-store'
    }).then(function (res) {
      if (res.status === 401) throw new ApiError(401, '세션이 만료됐어요.');
      if (!res.ok) {
        return res.json().then(function (b) {
          var detail = '';
          if (b && b.detail != null) detail = typeof b.detail === 'string' ? b.detail : JSON.stringify(b.detail);
          throw new ApiError(res.status, '요청을 처리하지 못했어요 (' + res.status + ')', detail);
        }, function () {
          throw new ApiError(res.status, '요청을 처리하지 못했어요 (' + res.status + ')');
        });
      }
      return res.json();
    }, function () {
      throw new ApiError(0, '서버에 연결하지 못했어요.');
    });
  }

  // ─────────────────────────────────────────────────────── 비용 계산 · 표시
  function currentRate() {
    var table = PRICES[state.model] || {};
    return Number(table[state.resolution]) || 0;
  }

  function currentImageCost() {
    if (!state.photo) return 0;
    var extra = Number(IMAGE_PRICE[state.model]);
    return isFinite(extra) ? extra : 0;
  }

  function currentCost() {
    return currentRate() * Number(state.duration) + currentImageCost();
  }

  function updateCost() {
    var rate = currentRate();
    var base = rate * Number(state.duration);
    var img = currentImageCost();
    var cost = base + img;
    $('cost-value').textContent = '약 ' + money(cost);
    var detail = state.model + ' · ' + state.resolution + ' · ' + state.duration + '초 → ' +
      money(rate) + '/초 × ' + state.duration + '초 = ' + money(base);
    if (state.photo) detail += ' + 사진 입력 ' + moneyFine(img);
    $('cost-detail').textContent = detail;
    $('gen-btn').textContent = '🎬 영상 생성 · 약 ' + money(cost);
  }

  function renderModelList() {
    var host = $('model-list');
    host.textContent = '';
    MODELS.forEach(function (m) {
      var active = m.id === state.model;
      var btn = el('button', 'model-option' + (active ? ' is-active' : ''));
      btn.type = 'button';
      btn.setAttribute('role', 'radio');
      btn.setAttribute('aria-checked', active ? 'true' : 'false');
      btn.setAttribute('data-model', m.id);
      var top = el('span', 'model-top');
      top.appendChild(el('strong', 'model-name', m.name));
      top.appendChild(el('span', 'model-tag', m.tag));
      btn.appendChild(top);
      btn.appendChild(el('span', 'model-id', m.id));
      btn.appendChild(el('span', 'model-desc', m.desc));
      btn.addEventListener('click', function () {
        state.model = m.id;
        renderModelList();
        updateCost();
      });
      host.appendChild(btn);
    });
  }

  function syncPills() {
    var pills = document.querySelectorAll('.pill[data-group]');
    Array.prototype.forEach.call(pills, function (p) {
      var group = p.getAttribute('data-group');
      var value = p.getAttribute('data-value');
      var current = group === 'duration' ? String(state.duration) : (group === 'resolution' ? state.resolution : state.aspect);
      var on = value === current;
      p.classList.toggle('is-active', on);
      p.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }

  // ─────────────────────────────────────────────── 사진 첨부 (Image-to-Video)
  function showPhotoError(text) {
    var errEl = $('photo-error');
    if (!errEl) return;
    errEl.textContent = text;
    errEl.hidden = false;
  }

  function clearPhotoError() {
    var errEl = $('photo-error');
    if (errEl) errEl.hidden = true;
  }

  function renderPhoto() {
    var photo = state.photo;
    var drop = $('photo-drop');
    var empty = $('photo-empty');
    var preview = $('photo-preview');
    var thumb = $('photo-thumb');
    var input = $('photo-input');
    var promptHint = $('prompt-hint');
    var promptEl = $('prompt');
    var optionalTag = $('prompt-optional');
    var aspectNote = $('aspect-note');
    var aspectPills = document.querySelectorAll('#aspect-pills .pill');

    if (photo) {
      drop.classList.add('has-photo');
      empty.hidden = true;
      preview.hidden = false;
      if (thumb.getAttribute('src') !== photo.dataUrl) thumb.setAttribute('src', photo.dataUrl);
      $('photo-name').textContent = photo.name;
      var resized = photo.width !== photo.origWidth || photo.height !== photo.origHeight;
      var meta = photo.width + '×' + photo.height + ' · ' + fmtBytes(photo.outBytes);
      if (resized) meta += ' (원본 ' + photo.origWidth + '×' + photo.origHeight + ' · ' + fmtBytes(photo.origBytes) + '에서 축소)';
      else meta += ' (원본 ' + fmtBytes(photo.origBytes) + ')';
      $('photo-meta').textContent = meta;
      if (input) input.setAttribute('aria-label', '다른 사진으로 바꾸기');
    } else {
      drop.classList.remove('has-photo', 'is-dragover');
      empty.hidden = false;
      preview.hidden = true;
      if (thumb.getAttribute('src')) thumb.removeAttribute('src');
      if (input) input.setAttribute('aria-label', '사진 고르기');
    }

    if (promptHint) {
      promptHint.textContent = photo
        ? '사진에서 어떤 움직임을 만들지 적어 주세요 — 비워 두면 사진만으로 자연스럽게 움직여요'
        : '영상으로 만들 장면·움직임을 적어 주세요 (사진을 첨부하면 비워 두어도 돼요)';
    }
    if (promptEl) {
      promptEl.placeholder = photo
        ? '예: 사진 속 인물이 천천히 뒤돌아 미소 짓고, 카메라가 부드럽게 다가간다'
        : '예: 새벽 안개가 낀 호수 위로 해가 떠오르고, 카메라가 천천히 뒤로 빠진다';
    }
    if (optionalTag) optionalTag.hidden = !photo;
    if (aspectNote) aspectNote.hidden = !photo;
    Array.prototype.forEach.call(aspectPills, function (pill) {
      if (photo) {
        pill.classList.add('is-overridden');
        pill.setAttribute('aria-disabled', 'true');
      } else {
        pill.classList.remove('is-overridden');
        pill.removeAttribute('aria-disabled');
      }
    });
  }

  function clearPhoto() {
    state.photo = null;
    var input = $('photo-input');
    if (input) input.value = '';
    clearPhotoError();
    renderPhoto();
    updateCost();
  }

  function compressPhoto(img, file) {
    var origW = img.naturalWidth || img.width;
    var origH = img.naturalHeight || img.height;
    if (!origW || !origH) {
      showPhotoError('사진 크기를 읽지 못했어요. 다른 사진을 골라 주세요.');
      return;
    }
    var scale = Math.min(1, PHOTO_MAX_LONG_SIDE / Math.max(origW, origH));
    var w = Math.max(1, Math.round(origW * scale));
    var h = Math.max(1, Math.round(origH * scale));
    var canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    var ctx = canvas.getContext('2d');
    if (!ctx) {
      showPhotoError('이 브라우저에서는 사진을 줄이지 못해요. 다른 브라우저에서 시도해 주세요.');
      return;
    }
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, w, h);
    var quality = PHOTO_JPEG_QUALITY;
    var dataUrl = canvas.toDataURL('image/jpeg', quality);
    var tries = 0;
    while (dataUrlBytes(dataUrl) > PHOTO_MAX_OUTPUT_BYTES && tries < 5) {
      tries += 1;
      quality = Math.max(0.45, quality - 0.12);
      w = Math.max(1, Math.round(w * 0.85));
      h = Math.max(1, Math.round(h * 0.85));
      canvas.width = w;
      canvas.height = h;
      ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);
      dataUrl = canvas.toDataURL('image/jpeg', quality);
    }
    if (dataUrlBytes(dataUrl) > PHOTO_MAX_OUTPUT_BYTES) {
      showPhotoError('사진을 5MB 이하로 줄이지 못했어요. 더 작은 사진을 골라 주세요.');
      return;
    }
    state.photo = {
      dataUrl: dataUrl,
      width: w,
      height: h,
      outBytes: dataUrlBytes(dataUrl),
      origWidth: origW,
      origHeight: origH,
      origBytes: file.size,
      name: file.name || '사진'
    };
    renderPhoto();
    updateCost();
  }

  function readPhotoFile(file) {
    if (!file) return;
    clearPhotoError();
    var type = String(file.type || '').toLowerCase();
    var name = String(file.name || '');
    if (type === 'image/heic' || type === 'image/heif' || /\.(heic|heif)$/i.test(name)) {
      showPhotoError('HEIC 사진은 브라우저에서 열 수 없어요. 사진 앱에서 JPEG로 내보내거나, 아이폰 설정 → 카메라 → 포맷을 "높은 호환성"으로 바꾼 뒤 다시 골라 주세요.');
      return;
    }
    if (PHOTO_TYPES.indexOf(type) < 0) {
      showPhotoError('JPG · PNG · WebP 사진만 첨부할 수 있어요.');
      return;
    }
    if (file.size > PHOTO_MAX_SOURCE_BYTES) {
      showPhotoError('원본 사진이 너무 커요 (' + fmtBytes(file.size) + '). 25MB 이하 사진을 골라 주세요.');
      return;
    }
    var objectUrl;
    try {
      objectUrl = URL.createObjectURL(file);
    } catch (err) {
      showPhotoError('사진을 읽지 못했어요. 다른 사진을 골라 주세요.');
      return;
    }
    var img = new Image();
    img.onload = function () {
      try { URL.revokeObjectURL(objectUrl); } catch (err) { /* noop */ }
      compressPhoto(img, file);
    };
    img.onerror = function () {
      try { URL.revokeObjectURL(objectUrl); } catch (err) { /* noop */ }
      showPhotoError('사진을 불러오지 못했어요. 손상되지 않은 JPG · PNG · WebP 사진을 골라 주세요.');
    };
    img.src = objectUrl;
  }

  // ───────────────────────────────────────────────────── 진행 상태 · 결과
  function stopTimer(id) {
    if (state.timers[id]) {
      window.clearTimeout(state.timers[id]);
      delete state.timers[id];
    }
  }

  function stopAllTimers() {
    Object.keys(state.timers).forEach(stopTimer);
  }

  function elapsedSeconds(item) {
    var start = new Date(item.createdAt).getTime();
    if (isNaN(start)) return 0;
    return Math.max(0, Math.round((Date.now() - start) / 1000));
  }

  function renderStatusCard() {
    var card = $('status-card');
    var item = state.activeId ? findItem(state.activeId) : null;
    if (!item) {
      card.hidden = true;
      window.clearInterval(state.elapsedTimer);
      state.elapsedTimer = 0;
      return;
    }
    card.hidden = false;

    var status = item.status || 'pending';
    var title = $('status-title');
    var badge = $('status-badge');
    badge.className = 'status-badge is-' + status;
    badge.textContent = STATUS_LABEL[status] || status;

    if (status === 'pending') title.textContent = '⏳ 영상 만드는 중';
    else if (status === 'done') title.textContent = '✅ 영상 완성';
    else if (status === 'expired') title.textContent = '⌛ 결과 만료';
    else title.textContent = '⚠️ 생성 실패';

    var promptLabel = item.prompt || (item.hasImage ? '사진만으로 만들기' : '');
    $('status-prompt').textContent = (item.hasImage ? '📷 ' : '') + '“' + truncate(promptLabel, 160) + '”';

    var bar = $('progress-bar');
    var progress = typeof item.progress === 'number' ? item.progress : null;
    if (status === 'done') {
      bar.style.width = '100%';
      bar.classList.remove('is-indeterminate');
    } else if (status === 'pending') {
      if (progress !== null && progress > 0) {
        bar.style.width = Math.max(3, Math.min(99, progress)) + '%';
        bar.classList.remove('is-indeterminate');
      } else {
        bar.style.width = '30%';
        bar.classList.add('is-indeterminate');
      }
    } else {
      bar.style.width = '100%';
      bar.classList.remove('is-indeterminate');
    }

    var statusText = $('status-text');
    if (status === 'pending') {
      var parts = [];
      if (progress !== null && progress > 0) parts.push('생성 ' + progress + '%');
      else parts.push('생성 대기 중… (보통 30초~2분 걸려요)');
      parts.push('경과 ' + elapsedSeconds(item) + '초');
      if (item.networkError) parts.push('연결 재시도 중…');
      statusText.textContent = parts.join(' · ');
    } else if (status === 'done') {
      var done = ['완료'];
      if (item.costUsd !== null && item.costUsd !== undefined) done.push('실제 과금 ' + money(item.costUsd));
      if (item.videoDuration) done.push(item.videoDuration + '초 영상');
      done.push(fmtDateTime(item.updatedAt || item.createdAt) + ' 생성');
      statusText.textContent = done.join(' · ');
    } else if (status === 'expired') {
      statusText.textContent = item.error || '결과 보관 시간이 지나 영상을 받을 수 없어요. 다시 생성해 주세요.';
    } else {
      statusText.textContent = item.error || '영상 생성에 실패했어요.';
    }

    var wrap = $('result-video-wrap');
    var video = $('result-video');
    var url = safeUrl(item.videoUrl);
    if (status === 'done' && url) {
      wrap.hidden = false;
      if (video.getAttribute('src') !== url) video.setAttribute('src', url);
      $('result-open').href = url;
      var dl = $('result-download');
      dl.href = url;
      dl.setAttribute('download', 'grok-video-' + (item.requestId || item.id) + '.mp4');
    } else {
      wrap.hidden = true;
      if (video.getAttribute('src')) {
        try { video.pause(); } catch (err) { /* noop */ }
        video.removeAttribute('src');
        video.load();
      }
    }

    // 진행 중이면 경과 시간을 1초마다 새로 그린다
    if (status === 'pending' && !state.elapsedTimer) {
      state.elapsedTimer = window.setInterval(function () {
        var cur = state.activeId ? findItem(state.activeId) : null;
        if (!cur || cur.status !== 'pending') {
          window.clearInterval(state.elapsedTimer);
          state.elapsedTimer = 0;
          return;
        }
        renderStatusCard();
      }, 1000);
    } else if (status !== 'pending' && state.elapsedTimer) {
      window.clearInterval(state.elapsedTimer);
      state.elapsedTimer = 0;
    }
  }

  function truncate(text, max) {
    var s = String(text || '');
    return s.length > max ? s.slice(0, max - 1) + '…' : s;
  }

  // ───────────────────────────────────────────────── 최근 생성 목록 그리기
  function renderRecent() {
    var host = $('recent-list');
    host.textContent = '';
    $('recent-count').textContent = state.recent.length + '개';
    $('recent-empty').hidden = state.recent.length > 0;

    state.recent.forEach(function (item) {
      var card = el('div', 'recent-item' + (item.id === state.activeId ? ' is-active' : ''));
      card.setAttribute('data-item', item.id);

      var main = el('button', 'recent-main');
      main.type = 'button';
      main.setAttribute('aria-label', '이 생성 결과 보기');
      main.addEventListener('click', function () {
        state.activeId = item.id;
        renderStatusCard();
        renderRecent();
        $('status-card').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      });

      var head = el('span', 'recent-head');
      var badge = el('span', 'status-badge is-' + (item.status || 'pending'), STATUS_LABEL[item.status] || item.status || '생성 중');
      head.appendChild(badge);
      if (item.hasImage) head.appendChild(el('span', 'photo-badge', '📷 사진 첨부'));
      var aspectLabel = item.aspectRatio === 'auto' ? '사진 비율' : item.aspectRatio;
      head.appendChild(el('span', 'recent-meta', item.model + ' · ' + item.resolution + ' · ' + item.duration + '초 · ' + aspectLabel));
      main.appendChild(head);
      main.appendChild(el('span', 'recent-prompt', (item.hasImage ? '📷 ' : '') + (item.prompt || (item.hasImage ? '사진만으로 만들기' : ''))));
      var footText = fmtDateTime(item.createdAt);
      if (item.status === 'done' && item.costUsd !== null && item.costUsd !== undefined) footText += ' · 실제 ' + money(item.costUsd);
      if (item.status === 'pending') {
        if (typeof item.progress === 'number' && item.progress > 0) footText += ' · ' + item.progress + '%';
      }
      if (item.status === 'failed' || item.status === 'expired') {
        footText += ' · ' + truncate(item.error || STATUS_LABEL[item.status], 60);
      }
      main.appendChild(el('span', 'recent-foot', footText));
      card.appendChild(main);

      var tools = el('div', 'recent-tools');
      if (item.status === 'done' && safeUrl(item.videoUrl)) {
        var open = el('a', 'tool-link', '↗');
        open.href = safeUrl(item.videoUrl);
        open.target = '_blank';
        open.rel = 'noopener noreferrer';
        open.title = '새 탭에서 열기';
        open.setAttribute('aria-label', '새 탭에서 열기');
        tools.appendChild(open);
      }
      var del = el('button', 'tool-btn is-del', '×');
      del.type = 'button';
      del.title = '목록에서 삭제';
      del.setAttribute('aria-label', '이 기록 삭제');
      del.addEventListener('click', function () { removeItem(item.id); });
      tools.appendChild(del);
      card.appendChild(tools);

      host.appendChild(card);
    });
  }

  function removeItem(id) {
    stopTimer(id);
    delete state.attempts[id];
    var idx = -1;
    for (var i = 0; i < state.recent.length; i += 1) {
      if (state.recent[i].id === id) { idx = i; break; }
    }
    if (idx < 0) return;
    var removed = state.recent.splice(idx, 1)[0];
    if (!isFinished(removed)) {
      // 진행 중 항목을 지워도 xAI 쪽 생성은 계속될 수 있음(이미 요청됨)
      stopTimer(id);
    }
    if (state.activeId === id) {
      state.activeId = state.recent.length ? state.recent[0].id : null;
    }
    saveRecent();
    renderRecent();
    renderStatusCard();
    showToast('기록을 삭제했어요.');
  }

  // ───────────────────────────────────────────────────────────── 상태 조회
  function schedulePoll(id, delay) {
    var item = findItem(id);
    if (!item || !item.requestId) return;
    if (isFinished(item)) return;
    stopTimer(id);
    state.timers[id] = window.setTimeout(function () {
      delete state.timers[id];
      pollOnce(id);
    }, typeof delay === 'number' ? delay : POLL_INTERVAL_MS);
  }

  function applyStatus(item, res) {
    var status = res && res.status ? String(res.status) : 'pending';
    if (status === 'done') {
      item.status = 'done';
      item.progress = 100;
      item.videoUrl = safeUrl(res.video_url) || null;
      item.videoDuration = res.video_duration || null;
      item.costUsd = (typeof res.cost_usd === 'number') ? res.cost_usd : null;
      item.error = null;
      item.networkError = null;
      item.updatedAt = new Date().toISOString();
      delete state.attempts[item.id];
      stopTimer(item.id);
    } else if (status === 'failed') {
      item.status = 'failed';
      item.error = (res && res.error && res.error.message) ? String(res.error.message) : '영상 생성에 실패했어요.';
      item.networkError = null;
      item.updatedAt = new Date().toISOString();
      delete state.attempts[item.id];
      stopTimer(item.id);
    } else if (status === 'expired') {
      item.status = 'expired';
      item.error = (res && res.error && res.error.message) ? String(res.error.message) : '결과 보관 시간이 지나 영상을 받을 수 없어요.';
      item.networkError = null;
      item.updatedAt = new Date().toISOString();
      delete state.attempts[item.id];
      stopTimer(item.id);
    } else {
      item.status = 'pending';
      if (typeof res.progress === 'number') item.progress = res.progress;
      if (res.model) item.reportedModel = res.model;
      item.networkError = null;
      item.updatedAt = new Date().toISOString();
    }
  }

  function pollOnce(id) {
    var item = findItem(id);
    if (!item || !item.requestId || isFinished(item)) return;
    state.attempts[id] = (state.attempts[id] || 0) + 1;
    if (state.attempts[id] > POLL_MAX_ATTEMPTS) {
      item.status = 'failed';
      item.error = '시간이 너무 오래 걸려 확인을 멈췄어요. xAI 콘솔에서 상태를 확인해 주세요.';
      item.updatedAt = new Date().toISOString();
      saveRecent();
      renderRecent();
      renderStatusCard();
      return;
    }
    api('GET', '/api/grok-video/status/' + encodeURIComponent(item.requestId)).then(function (res) {
      applyStatus(item, res);
      saveRecent();
      renderRecent();
      renderStatusCard();
      if (!isFinished(item)) schedulePoll(id, POLL_INTERVAL_MS);
    }, function (err) {
      if (err && err.status === 401) { handleUnauthorized(); return; }
      if (err && (err.status === 404 || err.status === 400)) {
        item.status = 'failed';
        item.error = err.detail || 'xAI 에서 이 요청을 찾을 수 없어요.';
        item.updatedAt = new Date().toISOString();
        saveRecent(); renderRecent(); renderStatusCard();
        return;
      }
      // 일시적 오류(네트워크·502·503·429)는 계속 5초 간격으로 재시도한다
      item.networkError = (err && err.detail) || (err && err.message) || '연결 재시도 중…';
      saveRecent();
      renderRecent();
      renderStatusCard();
      schedulePoll(id, POLL_INTERVAL_MS);
    });
  }

  function resumePendingPolls() {
    state.recent.forEach(function (item) {
      if (item.status === 'pending' && item.requestId && !state.timers[item.id]) {
        schedulePoll(item.id, 1200);
      }
    });
  }

  // ───────────────────────────────────────────────────────── 생성 제출
  function submitGenerate(e) {
    e.preventDefault();
    if (state.submitting) return;
    var promptEl = $('prompt');
    var prompt = String(promptEl.value || '').trim();
    var errEl = $('gen-error');
    errEl.hidden = true;
    clearPhotoError();
    if (!prompt && !state.photo) {
      errEl.textContent = '프롬프트를 적거나 사진을 첨부해 주세요.';
      errEl.hidden = false;
      promptEl.focus();
      return;
    }
    if (!relayBaseUrl() || !state.session) {
      errEl.textContent = '로그인 정보나 서버 주소가 없어요. 다시 로그인해 주세요.';
      errEl.hidden = false;
      return;
    }

    var hadPhoto = !!state.photo;
    var payload = {
      prompt: prompt,
      model: state.model,
      duration: Number(state.duration),
      resolution: state.resolution,
      aspect_ratio: state.aspect
    };
    if (hadPhoto) payload.image_data_url = state.photo.dataUrl;

    state.submitting = true;
    var btn = $('gen-btn');
    btn.disabled = true;
    btn.textContent = '요청 보내는 중…';

    api('POST', '/api/grok-video/generate', payload).then(function (res) {
      state.submitting = false;
      btn.disabled = false;
      updateCost();
      if (!res || !res.request_id) {
        errEl.textContent = '서버 응답에 request_id 가 없어요.';
        errEl.hidden = false;
        return;
      }
      var now = new Date().toISOString();
      var item = {
        id: genId('gv'),
        requestId: String(res.request_id),
        prompt: prompt,
        hasImage: hadPhoto || res.has_image === true,
        model: res.model || payload.model,
        duration: res.duration || payload.duration,
        resolution: res.resolution || payload.resolution,
        aspectRatio: res.aspect_ratio || (hadPhoto ? 'auto' : payload.aspect_ratio),
        status: 'pending',
        progress: 0,
        videoUrl: null,
        videoDuration: null,
        costUsd: null,
        error: null,
        networkError: null,
        createdAt: now,
        updatedAt: now
      };
      state.recent.unshift(item);
      if (state.recent.length > RECENT_MAX) {
        var dropped = state.recent.splice(RECENT_MAX);
        dropped.forEach(function (d) { stopTimer(d.id); });
      }
      state.activeId = item.id;
      saveRecent();
      promptEl.value = '';
      updatePromptCount();
      if (hadPhoto) clearPhoto();
      renderRecent();
      renderStatusCard();
      $('status-card').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      showToast('영상 생성을 시작했어요. 5초마다 상태를 확인합니다.');
      state.attempts[item.id] = 0;
      schedulePoll(item.id, POLL_INTERVAL_MS);
    }, function (err) {
      state.submitting = false;
      btn.disabled = false;
      updateCost();
      if (err && err.status === 401) { handleUnauthorized(); return; }
      var text = (err && err.detail) ? err.detail : ((err && err.message) || '요청을 보내지 못했어요.');
      if (err && err.status === 403) text = '이 계정으로는 사용할 수 없어요.';
      errEl.textContent = text;
      errEl.hidden = false;
    });
  }

  function updatePromptCount() {
    var n = String($('prompt').value || '').length;
    $('prompt-count').textContent = n + ' / 2000';
  }

  // ─────────────────────────────────────────────────────────── 로그인 게이트
  function setupGoogle() {
    var box = $('google-button');
    if (!box) return;
    box.textContent = '';
    window.clearTimeout(state.googleTimer);

    var configBox = $('gate-config');
    var problems = [];
    if (!relayBaseUrl()) problems.push('config.js 의 RELAY_BASE_URL 을 중계 서버 주소로 바꿔 주세요.');
    if (!googleClientId()) problems.push('config.js 의 GOOGLE_CLIENT_ID 를 Google OAuth 클라이언트 ID 로 바꿔 주세요.');
    if (problems.length) {
      configBox.textContent = problems.join(' ');
      configBox.hidden = false;
      return;
    }
    configBox.hidden = true;

    var gsi = window.google && window.google.accounts && window.google.accounts.id;
    if (!gsi) {
      state.googleAttempts += 1;
      if (state.googleAttempts > 14) {
        $('gate-message').textContent = 'Google 로그인 스크립트를 불러오지 못했어요. 네트워크를 확인하고 다시 시도해 주세요.';
        $('gate-retry').hidden = false;
        return;
      }
      state.googleTimer = window.setTimeout(setupGoogle, 700);
      return;
    }
    state.googleAttempts = 0;

    try {
      gsi.initialize({
        client_id: googleClientId(),
        callback: handleGoogleCredential,
        ux_mode: 'popup',
        auto_select: false,
        cancel_on_tap_outside: true
      });
    } catch (err) {
      $('gate-message').textContent = 'Google 로그인 초기화에 실패했어요. 다시 시도해 주세요.';
      $('gate-retry').hidden = false;
      return;
    }
    try {
      gsi.renderButton(box, { theme: 'outline', size: 'large', text: 'signin_with', shape: 'pill', width: 280 });
    } catch (err) {
      $('gate-message').textContent = 'Google 로그인 버튼을 만들지 못했어요. 다시 시도해 주세요.';
      $('gate-retry').hidden = false;
    }
  }

  // Render 무료 플랜 슬립(Cold Start)을 로그인 전에 미리 깨워 둡니다. 실패해도 무시합니다.
  function warmUpRelay() {
    var base = relayBaseUrl();
    if (!base) return;
    try {
      fetch(base + '/health', { cache: 'no-store' }).catch(function () { /* 슬립 깨우기 실패는 무시 */ });
    } catch (err) { /* noop */ }
  }

  function readErrorDetail(res) {
    return res.json().then(function (body) {
      if (!body || typeof body !== 'object' || body.detail == null) return '';
      return typeof body.detail === 'string' ? body.detail : JSON.stringify(body.detail);
    }, function () { return ''; });
  }

  function authDetailSuffix(status, detail) {
    var parts = [];
    parts.push(status ? 'HTTP ' + status : '네트워크 오류');
    if (detail) parts.push(String(detail));
    return ' (' + parts.join(' · ') + ')';
  }

  function handleGoogleCredential(response) {
    var idToken = response && response.credential;
    if (!idToken) return;
    $('gate-message').textContent = '로그인 확인 중…';
    $('gate-retry').hidden = true;
    var base = relayBaseUrl();
    if (!base) { setupGoogle(); return; }

    var attempt = 0;
    var lastStatus = 0;
    var lastDetail = '';

    function reportFailure() {
      $('gate-message').textContent = '로그인하지 못했어요. 잠시 후 다시 시도해 주세요.' + authDetailSuffix(lastStatus, lastDetail);
      $('gate-retry').hidden = false;
    }

    function retryOrFail() {
      if (attempt < AUTH_MAX_RETRIES) {
        attempt += 1;
        $('gate-message').textContent = '서버를 준비하는 중이에요… 잠시 후 자동으로 다시 시도합니다.';
        window.setTimeout(attemptAuth, AUTH_RETRY_DELAY_MS);
        return;
      }
      reportFailure();
    }

    function attemptAuth() {
      fetch(base + '/api/auth/google', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id_token: idToken }),
        cache: 'no-store'
      }).then(function (res) {
        if (res.status === 403) {
          return readErrorDetail(res).then(function (detail) {
            $('gate-message').textContent = '이 Google 계정으로는 사용할 수 없어요. 허용된 계정으로 로그인해 주세요.' + authDetailSuffix(403, detail);
            $('gate-retry').hidden = false;
          });
        }
        if (res.status >= 500) {
          lastStatus = res.status;
          return readErrorDetail(res).then(function (detail) {
            lastDetail = detail;
            retryOrFail();
          });
        }
        if (!res.ok) {
          lastStatus = res.status;
          return readErrorDetail(res).then(function (detail) {
            lastDetail = detail;
            reportFailure();
          });
        }
        return res.json().then(function (data) {
          if (!data || !data.token) {
            lastStatus = res.status;
            lastDetail = '응답에 세션 토큰이 없어요';
            reportFailure();
            return;
          }
          state.session = {
            token: data.token,
            email: data.email || '',
            name: data.name || '',
            picture: data.picture || null,
            exp: Date.now() + (Number(data.expires_in) || 86400) * 1000
          };
          writeSession();
          enterApp();
        }, function () {
          lastStatus = res.status;
          lastDetail = '응답을 해석하지 못했어요';
          reportFailure();
        });
      }, function () {
        lastStatus = 0;
        lastDetail = '';
        retryOrFail();
      });
    }

    attemptAuth();
  }

  function showGate() {
    $('app').hidden = true;
    $('gate').hidden = false;
    warmUpRelay();
  }

  function enterApp() {
    $('gate').hidden = true;
    $('app').hidden = false;
    var me = $('me');
    if (me) me.textContent = state.session && state.session.email ? state.session.email : '';
    state.recent = loadRecent();
    if (state.recent.length && !state.activeId) state.activeId = state.recent[0].id;
    renderModelList();
    syncPills();
    renderPhoto();
    updateCost();
    updatePromptCount();
    renderRecent();
    renderStatusCard();
    resumePendingPolls();
  }

  function handleUnauthorized() {
    doLogout('expired');
  }

  function doLogout(reason) {
    stopAllTimers();
    window.clearInterval(state.elapsedTimer);
    state.elapsedTimer = 0;
    state.session = null;
    state.submitting = false;
    state.activeId = null;
    clearPhoto();
    clearSessionStorage();
    $('google-button').textContent = '';
    $('gate-retry').hidden = true;
    $('gen-btn').disabled = false;
    updateCost();
    hideToast();
    showGate();
    $('gate-message').textContent = reason === 'expired'
      ? '세션이 만료되어 로그아웃되었습니다. 다시 로그인해 주세요.'
      : '로그아웃되었습니다. 다시 로그인해 주세요.';
    setupGoogle();
  }

  // ─────────────────────────────────────────────────────────── 토스트
  function showToast(text, ms) {
    $('toast-text').textContent = text;
    $('toast').hidden = false;
    window.clearTimeout(state.toastTimer);
    state.toastTimer = window.setTimeout(hideToast, ms || 3200);
  }

  function hideToast() {
    window.clearTimeout(state.toastTimer);
    var t = $('toast');
    if (t) t.hidden = true;
  }

  // ───────────────────────────────────────────────────────── 이벤트 연결
  function bindEvents() {
    $('gen-form').addEventListener('submit', submitGenerate);
    $('prompt').addEventListener('input', updatePromptCount);

    var photoInput = $('photo-input');
    var photoDrop = $('photo-drop');
    if (photoInput) {
      photoInput.addEventListener('change', function () {
        var file = photoInput.files && photoInput.files[0];
        photoInput.value = '';
        readPhotoFile(file);
      });
    }
    if (photoDrop) {
      photoDrop.addEventListener('click', function (e) {
        // input.click() 이벤트가 버블링돼 다시 호출되는 것을 막는다
        if (e.target === photoInput) return;
        if (e.target && e.target.closest && e.target.closest('#photo-remove')) return;
        if (photoInput) photoInput.click();
      });
      photoDrop.addEventListener('keydown', function (e) {
        if (e.target !== photoDrop) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          if (photoInput) photoInput.click();
        }
      });
      photoDrop.addEventListener('dragenter', function (e) {
        e.preventDefault();
        state.photoDragDepth += 1;
        photoDrop.classList.add('is-dragover');
      });
      photoDrop.addEventListener('dragover', function (e) {
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
        photoDrop.classList.add('is-dragover');
      });
      photoDrop.addEventListener('dragleave', function () {
        state.photoDragDepth = Math.max(0, state.photoDragDepth - 1);
        if (state.photoDragDepth === 0) photoDrop.classList.remove('is-dragover');
      });
      photoDrop.addEventListener('drop', function (e) {
        e.preventDefault();
        state.photoDragDepth = 0;
        photoDrop.classList.remove('is-dragover');
        var files = e.dataTransfer && e.dataTransfer.files;
        if (files && files.length) readPhotoFile(files[0]);
      });
    }
    var photoRemove = $('photo-remove');
    if (photoRemove) {
      photoRemove.addEventListener('click', function (e) {
        e.stopPropagation();
        clearPhoto();
        showToast('사진 첨부를 해제했어요.');
        if (photoDrop) photoDrop.focus();
      });
    }
    // 사진을 카드 밖에 떨어뜨렸을 때 브라우저가 이미지 파일을 열어 버리지 않게 막는다
    document.addEventListener('dragover', function (e) {
      if (e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types || [], 'Files') >= 0) {
        e.preventDefault();
      }
    });
    document.addEventListener('drop', function (e) {
      if (photoDrop && e.target && photoDrop.contains && photoDrop.contains(e.target)) return;
      if (e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types || [], 'Files') >= 0) {
        e.preventDefault();
        showToast('사진은 위의 "사진 첨부" 칸에 끌어다 놓아 주세요.');
      }
    });

    Array.prototype.forEach.call(document.querySelectorAll('.pill[data-group]'), function (p) {
      p.addEventListener('click', function () {
        var group = p.getAttribute('data-group');
        var value = p.getAttribute('data-value');
        if (group === 'aspect' && state.photo) {
          showToast('사진을 첨부하면 사진 비율 그대로 만들어요.');
          return;
        }
        if (group === 'duration') state.duration = Number(value) || 5;
        else if (group === 'resolution') state.resolution = value;
        else if (group === 'aspect') state.aspect = value;
        syncPills();
        updateCost();
      });
    });

    $('logout-btn').addEventListener('click', function () { doLogout('manual'); });
    $('theme-btn').addEventListener('click', cycleTheme);

    $('gate-retry').addEventListener('click', function () {
      $('gate-message').textContent = 'Google 계정으로 로그인해 주세요.';
      $('gate-retry').hidden = true;
      state.googleAttempts = 0;
      warmUpRelay();
      setupGoogle();
    });
  }

  // ─────────────────────────────────────────────────────────────── 시작
  function boot() {
    applyTheme();
    bindEvents();
    state.model = MODELS[0].id;

    var session = readSession();
    if (session) {
      state.session = session;
      enterApp();
    } else {
      showGate();
      $('gate-message').textContent = 'Google 계정으로 로그인해 주세요.';
      setupGoogle();
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
