/*!
 * grok-video-web — ✨ Grok 스튜디오 (이미지 만들기 · 사진 수정 · 영상 만들기)
 *
 * 정적 프런트엔드입니다. 공개 저장소(GitHub Pages)에 올라가므로
 * 개인정보 · API 키 · 비밀값은 이 파일에 두지 않습니다.
 *  · 로그인: Google Identity Services ID 토큰 → POST /api/auth/google → 24시간 세션 토큰
 *  · 세션 토큰은 sessionStorage 에만 보관하고, API 가 401 이면 즉시 로그아웃합니다.
 *  · 영상 생성/조회: 인증된 ai-office-relay /api/grok-video/* (xAI 키는 서버에만 있음)
 *  · 이미지 생성(T2I): 인증된 ai-office-relay /api/grok-image/generate (xAI 키는 서버에만 있음)
 *  · 연속 수정: 같은 결과를 /api/grok-image/edit 로 이어 고치며 단계(원본→1차→2차…)는 세션 메모리에만 둔다
 *  · 사진 수정(I2I): 인증된 ai-office-relay /api/grok-image/edit (xAI 키는 서버에만 있음)
 *  · 최근 기록: 이 브라우저 localStorage 에 메타데이터만 저장 (사진·편집 이미지는 저장 안 함)
 */
(function () {
  'use strict';

  // ─────────────────────────────────────────────────────────────────── 설정
  var RAW_CONFIG = window.GROK_VIDEO_CONFIG || {};
  var SESSION_KEY = 'grok-video.session';
  var THEME_KEY = 'grok-video.theme';
  var MODE_KEY = 'grok-video.mode';
  var RECENT_KEY = 'grok-video.recent.v1';
  var EDIT_RECENT_KEY = 'grok-video.edits.v1';
  var EDIT_PREFS_KEY = 'grok-video.edit-prefs.v1';
  var IMAGE_RECENT_KEY = 'grok-video.images.v1';
  var RECENT_MAX = 30;
  var EDIT_RECENT_MAX = 30;
  var IMAGE_RECENT_MAX = 30;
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

  // 사진 수정(Image-to-Image) 모델 — xAI 공식 단가 (2026-12-17 docs.grok.com/developers/pricing)
  // 편집은 입력 이미지 1장마다 + 출력 이미지 1장이 함께 과금된다.
  //  · grok-imagine-image     : 입력 $0.002/장 + 출력 $0.02 (1K/2K) → 1장 $0.022
  //  · grok-imagine-image-2.0 : 입력 $0.01/장  + 출력 $0.04 (1K·Low) → 1장 $0.05
  //    (2.0 은 서버가 quality low · resolution 1k 를 명시해 금액이 고정된다)
  var EDIT_MODELS = [
    {
      id: 'grok-imagine-image',
      name: 'Image (1.0)',
      tag: '기본 · 최저가',
      desc: '입력 $0.002/장 + 출력 $0.02 = 1장 $0.022 · 빠르고 저렴해요',
      inputPrice: 0.002,
      outputPrice: 0.02
    },
    {
      id: 'grok-imagine-image-2.0',
      name: 'Image 2.0',
      tag: '고화질',
      desc: '입력 $0.01/장 + 출력 $0.04(1K·Low) = 1장 $0.05 · 세밀한 표현',
      inputPrice: 0.01,
      outputPrice: 0.04
    }
  ];
  var EDIT_MAX_PHOTOS = 5;          // xAI multi-image editing 최대 5장
  var EDIT_PHOTO_MAX_LONG_SIDE = 1280;
  var EDIT_PHOTO_JPEG_QUALITY = 0.82;

  // 이미지 생성(Text-to-Image) 모델 — xAI 공식 단가 (2026-12-19 docs.grok.com/developers/pricing)
  //  · 생성은 입력 이미지가 없어 출력 1장만 과금: Image $0.02 · Image 2.0 $0.04(1K·Low)
  //  · 계속 수정(edit)은 입력 1장 + 출력 1장: Image $0.022 · Image 2.0 $0.05
  var IMAGE_MODELS = [
    {
      id: 'grok-imagine-image',
      name: 'Image (1.0)',
      tag: '기본 · 최저가',
      desc: '생성 $0.02/장 · 편집 $0.022/장 · 빠르고 저렴해요',
      genPrice: 0.02,
      inputPrice: 0.002,
      outputPrice: 0.02
    },
    {
      id: 'grok-imagine-image-2.0',
      name: 'Image 2.0',
      tag: '고화질',
      desc: '생성 $0.04/장(1K·Low) · 편집 $0.05/장 · 세밀한 표현',
      genPrice: 0.04,
      inputPrice: 0.01,
      outputPrice: 0.04
    }
  ];

  // 영상 연장(Video Extension) — xAI 문서: grok-imagine-video 전용, 뒷부분 2~10초, 원본 2~15초
  var EXTEND_OUTPUT_RATE = { '480p': 0.05, '720p': 0.07 };
  var EXTEND_INPUT_RATE = 0.01;     // grok-imagine-video 비디오 입력 $0.01/초
  var EXTEND_SOURCE_MAX_SECONDS = 15;
  var EXTEND_DEFAULT_DURATION = 5;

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
    toastUndo: null,       // 토스트의 ‘실행 취소’ 버튼에 연결된 함수 (5초 뒤 사라짐)
    elapsedTimer: 0,
    submitting: false,
    photo: null,
    photoDragDepth: 0,
    // 이미지 만들기 탭 (첫 화면)
    mode: 'image',
    imageModel: 'grok-imagine-image',
    imageAspect: '1:1',
    imageRecent: [],      // localStorage 에는 메타데이터만
    imageChains: {},      // 세션 메모리: chainId -> { id, steps: [...], activeIndex }
    imageActiveChainId: null,
    imagePending: null,   // { prompt, model, aspectRatio, error? }
    imageSubmitting: false,
    imageFollowupSubmitting: false,
    // 사진 수정 탭
    editModel: 'grok-imagine-image',
    editPhotos: [],      // 최대 5장 — [0] 이 1번(원본), 나머지는 참고
    editRecent: [],
    editResults: {},     // 이 탭(세션)에만 있는 편집 결과 이미지 — localStorage 에는 저장하지 않는다
    editActiveId: null,
    editPending: null,   // { prompt, model, beforeUrl, inputCount, error? }
    editSubmitting: false,
    editPreserve: true,  // 🔒 1번 사진 바탕 유지(기본 ON) — 서버 보존 프롬프트 래퍼
    editAnchor: true,    // 🧷 연속 수정 때 원본 1번을 기준으로 함께 참조(기본 ON)
    editChains: {},      // 이 탭(세션)에만 있는 체인 기준 이미지: chainId -> { id, anchorUrl, anchorName, anchorWidth, anchorHeight, blobUrl }
    editChainId: null,   // 지금 결과 카드가 보여 주는 체인
    editOriginalView: false, // 단계 스트립에서 원본(1번)을 눌러 보는 중
    // 🔍 이미지 크게 보기(라이트박스) — 원본(1번) → 1차 → 2차… 장면을 넘겨 보며 비교
    lightboxItems: [],
    lightboxIndex: 0,
    // 영상 연장 패널
    extendFor: null,
    extendDuration: EXTEND_DEFAULT_DURATION,
    extending: false,
    dragDepth: { video: 0, edit: 0 }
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

  // 소소한 달러 금액을 소수 셋째 자리까지 보여 준다(최소 둘째 자리): 0.022 → "$0.022", 0.1 → "$0.10"
  function money3(usd) {
    var n = Number(usd);
    if (!isFinite(n)) return '-';
    var s = n.toFixed(3);
    s = s.replace(/(\.\d\d)0+$/, '$1');
    return '$' + s;
  }

  function probeImageSize(url, cb) {
    var img = new Image();
    img.onload = function () { cb(img.naturalWidth || img.width || 0, img.naturalHeight || img.height || 0); };
    img.onerror = function () { cb(0, 0); };
    img.src = url;
  }

  // data:image/...;base64,... → File (깨지면 null)
  function dataUrlToFile(dataUrl, name) {
    var s = String(dataUrl || '');
    var comma = s.indexOf(',');
    if (comma < 0) return null;
    var head = s.slice(0, comma);
    var m = /^data:([^;]+);base64$/i.exec(head);
    if (!m) return null;
    var bin;
    try { bin = atob(s.slice(comma + 1)); } catch (err) { return null; }
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    try {
      return new File([bytes], name, { type: m[1] });
    } catch (err) {
      var blob = new Blob([bytes], { type: m[1] });
      try { blob.name = name; } catch (e2) { /* noop */ }
      return blob;
    }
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

  // ───────────────────────────────────── 사진 처리 공용 (영상·사진 수정)
  function photoFileError(file) {
    if (!file) return '사진을 찾지 못했어요.';
    var type = String(file.type || '').toLowerCase();
    var name = String(file.name || '');
    if (type === 'image/heic' || type === 'image/heif' || /\.(heic|heif)$/i.test(name)) {
      return 'HEIC 사진은 브라우저에서 열 수 없어요. 사진 앱에서 JPEG로 내보내거나, 아이폰 설정 → 카메라 → 포맷을 "높은 호환성"으로 바꾼 뒤 다시 골라 주세요.';
    }
    if (PHOTO_TYPES.indexOf(type) < 0) return 'JPG · PNG · WebP 사진만 첨부할 수 있어요.';
    if (file.size > PHOTO_MAX_SOURCE_BYTES) {
      return '원본 사진이 너무 커요 (' + fmtBytes(file.size) + '). 25MB 이하 사진을 골라 주세요.';
    }
    return '';
  }

  function compressPhotoImage(img, file, options) {
    var origW = img.naturalWidth || img.width;
    var origH = img.naturalHeight || img.height;
    if (!origW || !origH) return { error: '사진 크기를 읽지 못했어요. 다른 사진을 골라 주세요.' };
    var maxSide = Number(options && options.maxSide) || PHOTO_MAX_LONG_SIDE;
    var quality = Number(options && options.quality) || PHOTO_JPEG_QUALITY;
    var scale = Math.min(1, maxSide / Math.max(origW, origH));
    var w = Math.max(1, Math.round(origW * scale));
    var h = Math.max(1, Math.round(origH * scale));
    var canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    var ctx = canvas.getContext('2d');
    if (!ctx) return { error: '이 브라우저에서는 사진을 줄이지 못해요. 다른 브라우저에서 시도해 주세요.' };
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, w, h);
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
      return { error: '사진을 5MB 이하로 줄이지 못했어요. 더 작은 사진을 골라 주세요.' };
    }
    return {
      photo: {
        dataUrl: dataUrl,
        width: w,
        height: h,
        outBytes: dataUrlBytes(dataUrl),
        origWidth: origW,
        origHeight: origH,
        origBytes: file.size,
        name: file.name || '사진'
      }
    };
  }

  // 파일 하나를 읽어 축소한 뒤 done(errText, photo) — errText 가 있으면 photo 는 null
  function processPhotoFile(file, options, done) {
    var errText = photoFileError(file);
    if (errText) { done(errText, null); return; }
    var objectUrl;
    try {
      objectUrl = URL.createObjectURL(file);
    } catch (err) {
      done('사진을 읽지 못했어요. 다른 사진을 골라 주세요.', null);
      return;
    }
    var img = new Image();
    img.onload = function () {
      try { URL.revokeObjectURL(objectUrl); } catch (err) { /* noop */ }
      var out = compressPhotoImage(img, file, options);
      if (out.error) { done(out.error, null); return; }
      done(null, out.photo);
    };
    img.onerror = function () {
      try { URL.revokeObjectURL(objectUrl); } catch (err) { /* noop */ }
      done('사진을 불러오지 못했어요. 손상되지 않은 JPG · PNG · WebP 사진을 골라 주세요.', null);
    };
    img.src = objectUrl;
  }

  // ─────────────────────────────────────────── 영상 만들기 — 사진 첨부(한 장)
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

  function readPhotoFile(file) {
    if (!file) return;
    clearPhotoError();
    processPhotoFile(file, { maxSide: PHOTO_MAX_LONG_SIDE, quality: PHOTO_JPEG_QUALITY }, function (err, photo) {
      if (err) { showPhotoError(err); return; }
      state.photo = photo;
      renderPhoto();
      updateCost();
    });
  }

  // ─────────────────────────────────────────── 사진 수정 — 여러 장(최대 5장)
  function showEditPhotoError(text) {
    var errEl = $('edit-photo-error');
    if (!errEl) return;
    errEl.textContent = text;
    errEl.hidden = false;
  }

  function clearEditPhotoError() {
    var errEl = $('edit-photo-error');
    if (errEl) errEl.hidden = true;
  }

  function editPhotoLabel(index) {
    return index === 0 ? '1번 · 원본' : (index + 1) + '번 · 참고';
  }

  function renderEditPhotos() {
    var photos = state.editPhotos;
    var drop = $('edit-photo-drop');
    var empty = $('edit-photo-empty');
    var list = $('edit-photo-list');
    var input = $('edit-photo-input');
    var addBtn = $('edit-photo-add');
    var counter = $('edit-photo-count');
    if (!drop || !list) return;

    if (photos.length) {
      drop.classList.add('has-photo');
      empty.hidden = true;
      list.hidden = false;
      list.textContent = '';
      photos.forEach(function (p, index) {
        var item = el('div', 'edit-photo-item' + (index === 0 ? ' is-original' : ''));
        item.setAttribute('data-index', String(index));

        var wrap = el('div', 'edit-photo-thumb-wrap');
        var img = el('img', 'edit-photo-thumb');
        img.alt = editPhotoLabel(index) + ' 사진 미리보기';
        img.src = p.dataUrl;
        wrap.appendChild(img);
        wrap.appendChild(el('span', 'edit-photo-badge', editPhotoLabel(index)));
        item.appendChild(wrap);

        var info = el('div', 'edit-photo-info');
        info.appendChild(el('strong', 'photo-name', p.name));
        info.appendChild(el('span', 'photo-meta', p.width + '×' + p.height + ' · ' + fmtBytes(p.outBytes)));
        item.appendChild(info);

        var tools = el('div', 'edit-photo-tools');
        if (index > 0) {
          var top = el('button', 'mini-btn', '⬆ 원본으로');
          top.type = 'button';
          top.title = '이 사진을 1번(원본)으로 올리기';
          top.addEventListener('click', function (e) {
            e.stopPropagation();
            moveEditPhoto(index, 0);
          });
          tools.appendChild(top);
        }
        if (photos.length > 1) {
          var left = el('button', 'mini-icon', '←');
          left.type = 'button';
          left.title = '앞 순서로';
          left.setAttribute('aria-label', (index + 1) + '번 사진을 앞 순서로');
          left.disabled = index === 0;
          left.addEventListener('click', function (e) {
            e.stopPropagation();
            moveEditPhoto(index, index - 1);
          });
          var right = el('button', 'mini-icon', '→');
          right.type = 'button';
          right.title = '뒤 순서로';
          right.setAttribute('aria-label', (index + 1) + '번 사진을 뒤 순서로');
          right.disabled = index === photos.length - 1;
          right.addEventListener('click', function (e) {
            e.stopPropagation();
            moveEditPhoto(index, index + 1);
          });
          tools.appendChild(left);
          tools.appendChild(right);
        }
        var del = el('button', 'photo-remove', '×');
        del.type = 'button';
        del.title = '이 사진 빼기';
        del.setAttribute('aria-label', (index + 1) + '번 사진 빼기');
        del.addEventListener('click', function (e) {
          e.stopPropagation();
          removeEditPhoto(index);
        });
        tools.appendChild(del);
        item.appendChild(tools);

        list.appendChild(item);
      });
    } else {
      drop.classList.remove('has-photo', 'is-dragover');
      empty.hidden = false;
      list.hidden = true;
      list.textContent = '';
    }

    if (counter) counter.textContent = photos.length + ' / ' + EDIT_MAX_PHOTOS;
    if (addBtn) addBtn.hidden = photos.length === 0 || photos.length >= EDIT_MAX_PHOTOS;
    if (input) {
      input.disabled = photos.length >= EDIT_MAX_PHOTOS;
      input.setAttribute('aria-label', photos.length ? '사진 더 추가하기' : '사진 고르기');
    }
    renderEditPromptHints();
  }

  function renderEditPromptHints() {
    var promptEl = $('edit-prompt');
    var hint = $('edit-prompt-hint');
    if (!promptEl) return;
    var n = state.editPhotos.length;
    if (n >= 2) {
      promptEl.placeholder = '예: 1번 사진의 인물은 그대로 두고, 2번 사진의 선글라스를 자연스럽게 씌워 줘';
      var range = n === 2 ? '2번 사진' : '2~' + n + '번 사진';
      if (hint) hint.textContent = '1번 사진을 고치고 ' + range + '을 참고해 넣어요. “1번 사진”·“2번 사진”처럼 번호로 적으면 xAI가 알아듣는 <IMAGE_0>·<IMAGE_1> 형식으로 바꿔서 보내요. 🔒 바탕 유지가 켜져 있으면 1번 사진의 나머지는 그대로 둬요.';
    } else if (n === 1) {
      promptEl.placeholder = '예: 바지 색깔을 검정으로 바꿔줘 · 나무 비율만 조금 줄여줘 · 배경만 밤으로 바꿔줘';
      if (hint) hint.textContent = '🔒 1번 사진 바탕 유지(기본 켜짐): 시킨 부분만 바뀌고 얼굴·옷·배경·구도·비율은 그대로예요. “비율을 줄여줘”처럼 조절만 시키면 요소를 없애지 않고 크기만 줄여요 · 사진을 더 올리면 2번부터는 참고 사진이 돼요';
    } else {
      promptEl.placeholder = '사진을 올리면 여기에 어떻게 수정할지 적어 주세요';
      if (hint) hint.textContent = '먼저 사진을 올려 주세요. 여러 장 올리면 1번은 고칠 원본, 2번부터는 그 안에 넣을 참고 사진이 돼요.';
    }
  }

  function addEditPhotos(files) {
    if (!files || !files.length) return;
    clearEditPhotoError();
    var room = EDIT_MAX_PHOTOS - state.editPhotos.length;
    var accepted = files.slice(0, Math.max(0, room));
    var overflow = files.length - accepted.length;
    var errors = [];
    if (overflow > 0) {
      errors.push('사진은 최대 ' + EDIT_MAX_PHOTOS + '장까지 넣을 수 있어요. ' + overflow + '장은 넣지 못했어요.');
    }
    if (!accepted.length) {
      showEditPhotoError(errors.join(' '));
      renderEditPhotos();
      updateEditCost();
      return;
    }
    var queue = accepted.slice();
    function next() {
      if (!queue.length) {
        if (errors.length) showEditPhotoError(errors.join(' '));
        renderEditPhotos();
        updateEditCost();
        return;
      }
      var file = queue.shift();
      processPhotoFile(file, { maxSide: EDIT_PHOTO_MAX_LONG_SIDE, quality: EDIT_PHOTO_JPEG_QUALITY }, function (err, photo) {
        if (err) errors.push(err);
        else if (state.editPhotos.length < EDIT_MAX_PHOTOS) state.editPhotos.push(photo);
        renderEditPhotos();
        updateEditCost();
        next();
      });
    }
    next();
  }

  function moveEditPhoto(from, to) {
    var photos = state.editPhotos;
    if (from < 0 || from >= photos.length) return;
    var target = Math.max(0, Math.min(photos.length - 1, to));
    if (target === from) return;
    var moved = photos.splice(from, 1)[0];
    photos.splice(target, 0, moved);
    clearEditPhotoError();
    renderEditPhotos();
    updateEditCost();
    showToast(target === 0 ? '이 사진을 1번(원본)으로 올렸어요.' : '사진 순서를 바꿨어요.');
  }

  function removeEditPhoto(index) {
    var photos = state.editPhotos;
    if (index < 0 || index >= photos.length) return;
    photos.splice(index, 1);
    clearEditPhotoError();
    renderEditPhotos();
    updateEditCost();
    showToast('사진을 뺐어요.');
  }

  function clearEditPhotos() {
    state.editPhotos = [];
    var input = $('edit-photo-input');
    if (input) input.value = '';
    clearEditPhotoError();
    renderEditPhotos();
    updateEditCost();
  }

  // ─────────────────────────────────────── 사진 수정 — 모델 · 예상 비용
  function currentEditModel() {
    for (var i = 0; i < EDIT_MODELS.length; i += 1) {
      if (EDIT_MODELS[i].id === state.editModel) return EDIT_MODELS[i];
    }
    return EDIT_MODELS[0];
  }

  function editEstimate() {
    var m = currentEditModel();
    var n = Math.max(1, state.editPhotos.length);
    var inputs = Math.round((m.inputPrice * n) * 10000) / 10000;
    return {
      model: m,
      count: n,
      inputs: inputs,
      output: m.outputPrice,
      total: Math.round((inputs + m.outputPrice) * 10000) / 10000
    };
  }

  function updateEditCost() {
    var est = editEstimate();
    var host = $('edit-cost-value');
    if (!host) return;
    host.textContent = '약 ' + money3(est.total);
    var detail = est.model.id + ' · 입력 ' + est.count + '장 × ' + money3(est.model.inputPrice) + ' + 출력 1장 ' + money3(est.model.outputPrice) + ' = ' + money3(est.total);
    if (state.editPhotos.length > 1) detail += ' (' + (state.editPhotos.length === 2 ? '2번 참고 사진' : '2~' + state.editPhotos.length + '번 참고 사진') + ' 포함)';
    $('edit-cost-detail').textContent = detail;
    var btn = $('edit-btn');
    if (btn && !state.editSubmitting) btn.textContent = '🖼️ 사진 수정 · 약 ' + money3(est.total);
  }

  function renderEditModelList() {
    var host = $('edit-model-list');
    if (!host) return;
    host.textContent = '';
    EDIT_MODELS.forEach(function (m) {
      var active = m.id === state.editModel;
      var btn = el('button', 'model-option' + (active ? ' is-active' : ''));
      btn.type = 'button';
      btn.setAttribute('role', 'radio');
      btn.setAttribute('aria-checked', active ? 'true' : 'false');
      btn.setAttribute('data-edit-model', m.id);
      var top = el('span', 'model-top');
      top.appendChild(el('strong', 'model-name', m.name));
      top.appendChild(el('span', 'model-tag', m.tag));
      btn.appendChild(top);
      btn.appendChild(el('span', 'model-id', m.id));
      btn.appendChild(el('span', 'model-desc', m.desc));
      btn.addEventListener('click', function () {
        state.editModel = m.id;
        renderEditModelList();
        updateEditCost();
      });
      host.appendChild(btn);
    });
  }

  function updateEditPromptCount() {
    var field = $('edit-prompt');
    var cnt = $('edit-prompt-count');
    if (field && cnt) cnt.textContent = String(field.value || '').length + ' / 2000';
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

    if (status === 'pending') title.textContent = item.isExtension ? '⏳ 연장 영상 만드는 중' : '⏳ 영상 만드는 중';
    else if (status === 'done') title.textContent = '✅ 영상 완성';
    else if (status === 'expired') title.textContent = '⌛ 결과 만료';
    else title.textContent = '⚠️ 생성 실패';

    var promptLabel = item.prompt || (item.hasImage ? '사진만으로 만들기' : '');
    var promptPrefix = item.isExtension ? '➕ 연장 +' + item.duration + '초 · ' : (item.hasImage ? '📷 ' : '');
    $('status-prompt').textContent = promptPrefix + '“' + truncate(promptLabel, 160) + '”';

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
      if (progress !== null && progress > 0) parts.push((item.isExtension ? '연장 생성 ' : '생성 ') + progress + '%');
      else parts.push(item.isExtension ? '연장 생성 대기 중… (보통 30초~2분 걸려요)' : '생성 대기 중… (보통 30초~2분 걸려요)');
      parts.push('경과 ' + elapsedSeconds(item) + '초');
      if (item.networkError) parts.push('연결 재시도 중…');
      statusText.textContent = parts.join(' · ');
    } else if (status === 'done') {
      var done = ['완료'];
      if (item.costUsd !== null && item.costUsd !== undefined) done.push('실제 과금 ' + money(item.costUsd));
      if (item.videoDuration) done.push(item.videoDuration + '초 영상');
      if (item.isExtension) done.push('원본 ' + (item.sourceDuration || 0) + '초 + 연장 +' + item.duration + '초');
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
      renderExtendPanel(item);
    } else {
      wrap.hidden = true;
      $('extend-panel').hidden = true;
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

  // ───────────────────────────────────────────────── 영상 이어서 연장
  function sourceDurationOf(item) {
    if (!item) return 0;
    if (typeof item.videoDuration === 'number' && item.videoDuration > 0) return item.videoDuration;
    if (item.isExtension) return Number(item.sourceDuration || 0) + Number(item.duration || 0);
    return Number(item.duration || 0);
  }

  function extendEstimate(item, added) {
    var res = item && item.resolution === '720p' ? '720p' : '480p';
    var rate = EXTEND_OUTPUT_RATE[res] || EXTEND_OUTPUT_RATE['480p'];
    var src = sourceDurationOf(item) || 0;
    var outCost = Math.round(rate * added * 1000) / 1000;
    var inCost = Math.round(EXTEND_INPUT_RATE * src * 1000) / 1000;
    return {
      resolution: res,
      rate: rate,
      added: added,
      sourceSeconds: src,
      outCost: outCost,
      inCost: inCost,
      total: Math.round((outCost + inCost) * 1000) / 1000
    };
  }

  function updateExtendCost(item) {
    if (!item) return;
    var est = extendEstimate(item, state.extendDuration);
    var valueEl = $('extend-cost-value');
    if (!valueEl) return;
    valueEl.textContent = '약 ' + money3(est.total);
    $('extend-cost-detail').textContent =
      '연장 +' + est.added + '초 × ' + money3(est.rate) + ' (' + est.resolution + ' · 원본 해상도 상속) = ' + money3(est.outCost) +
      ' + 원본 ' + est.sourceSeconds + '초 입력 × ' + money3(EXTEND_INPUT_RATE) + '/초 = ' + money3(est.inCost);
    var btn = $('extend-btn');
    if (btn) btn.textContent = state.extending ? '연장 요청 보내는 중…' : ('➕ 이어서 연장 · 약 ' + money3(est.total));
  }

  function renderExtendPanel(item) {
    var panel = $('extend-panel');
    var blocked = $('extend-blocked');
    var formWrap = $('extend-form-wrap');
    if (!panel || !item) return;
    panel.hidden = false;

    if (state.extendFor !== item.id) {
      state.extendFor = item.id;
      state.extendDuration = EXTEND_DEFAULT_DURATION;
      state.extending = false;
      var p = $('extend-prompt');
      if (p) p.value = '';
      if ($('extend-prompt-count')) $('extend-prompt-count').textContent = '0 / 2000';
      if ($('extend-error')) $('extend-error').hidden = true;
    }

    var src = sourceDurationOf(item);
    if (src > EXTEND_SOURCE_MAX_SECONDS) {
      blocked.textContent = '이 영상은 ' + src + '초라서 더 연장할 수 없어요. xAI 영상 연장은 원본이 2~15초일 때만 가능해요(한 번에 +2~10초).';
      blocked.hidden = false;
      formWrap.hidden = true;
      return;
    }
    blocked.hidden = true;
    formWrap.hidden = false;

    Array.prototype.forEach.call(document.querySelectorAll('#extend-duration-pills .pill'), function (pill) {
      var on = Number(pill.getAttribute('data-extend-duration')) === state.extendDuration;
      pill.classList.toggle('is-active', on);
      pill.setAttribute('aria-pressed', on ? 'true' : 'false');
    });

    updateExtendCost(item);
    var btn = $('extend-btn');
    if (btn) btn.disabled = !!state.extending;
  }

  function submitExtend() {
    if (state.extending) return;
    var item = state.activeId ? findItem(state.activeId) : null;
    if (!item) return;
    var errEl = $('extend-error');
    errEl.hidden = true;
    var promptEl = $('extend-prompt');
    var prompt = String(promptEl.value || '').trim();
    if (!prompt) {
      errEl.textContent = '이어질 장면을 적어 주세요.';
      errEl.hidden = false;
      promptEl.focus();
      return;
    }
    var srcUrl = safeUrl(item.videoUrl);
    if (!srcUrl) {
      errEl.textContent = '연장할 영상 주소가 없어요.';
      errEl.hidden = false;
      return;
    }
    if (!relayBaseUrl() || !state.session) {
      errEl.textContent = '로그인 정보나 서버 주소가 없어요. 다시 로그인해 주세요.';
      errEl.hidden = false;
      return;
    }
    var added = Number(state.extendDuration) || EXTEND_DEFAULT_DURATION;
    var srcSeconds = sourceDurationOf(item);
    var payload = { prompt: prompt, model: 'grok-imagine-video', video_url: srcUrl, duration: added };

    state.extending = true;
    var btn = $('extend-btn');
    btn.disabled = true;
    btn.textContent = '연장 요청 보내는 중…';

    api('POST', '/api/grok-video/extend', payload).then(function (res) {
      state.extending = false;
      btn.disabled = false;
      if (!res || !res.request_id) {
        errEl.textContent = '서버 응답에 request_id 가 없어요.';
        errEl.hidden = false;
        updateExtendCost(item);
        return;
      }
      var now = new Date().toISOString();
      var ext = {
        id: genId('gv'),
        requestId: String(res.request_id),
        prompt: prompt,
        hasImage: false,
        isExtension: true,
        parentId: item.id,
        parentPrompt: item.prompt || '',
        sourceDuration: srcSeconds,
        sourceResolution: item.resolution || '480p',
        model: res.model || 'grok-imagine-video',
        duration: Number(res.duration) || added,
        resolution: item.resolution || '480p',
        aspectRatio: item.aspectRatio || '16:9',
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
      state.recent.unshift(ext);
      if (state.recent.length > RECENT_MAX) {
        var dropped = state.recent.splice(RECENT_MAX);
        dropped.forEach(function (d) { stopTimer(d.id); });
      }
      state.activeId = ext.id;
      promptEl.value = '';
      $('extend-prompt-count').textContent = '0 / 2000';
      saveRecent();
      renderRecent();
      renderStatusCard();
      $('status-card').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      showToast('연장 생성을 시작했어요. 5초마다 상태를 확인합니다.');
      state.attempts[ext.id] = 0;
      schedulePoll(ext.id, POLL_INTERVAL_MS);
    }, function (err) {
      state.extending = false;
      btn.disabled = false;
      updateExtendCost(item);
      if (err && err.status === 401) { handleUnauthorized(); return; }
      var text = (err && err.detail) ? err.detail : ((err && err.message) || '연장 요청을 보내지 못했어요.');
      if (err && err.status === 403) text = '이 계정으로는 사용할 수 없어요.';
      errEl.textContent = text;
      errEl.hidden = false;
    });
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
      if (item.isExtension) head.appendChild(el('span', 'photo-badge', '➕ 연장 +' + item.duration + '초'));
      var aspectLabel = item.aspectRatio === 'auto' ? '사진 비율' : item.aspectRatio;
      var metaText = item.isExtension
        ? (item.model + ' · ' + item.resolution + ' · 연장 +' + item.duration + '초 · ' + aspectLabel)
        : (item.model + ' · ' + item.resolution + ' · ' + item.duration + '초 · ' + aspectLabel);
      head.appendChild(el('span', 'recent-meta', metaText));
      main.appendChild(head);
      main.appendChild(el('span', 'recent-prompt', (item.isExtension ? '➕ ' : (item.hasImage ? '📷 ' : '')) + (item.prompt || (item.hasImage ? '사진만으로 만들기' : ''))));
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

  // ───────────────────────────────────────────── 사진 수정 — 최근 기록 · 결과
  function loadEditRecent() {
    try {
      var raw = localStorage.getItem(EDIT_RECENT_KEY);
      var parsed = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(function (it) {
        return it && typeof it === 'object' && it.id && typeof it.prompt === 'string';
      });
    } catch (err) {
      return [];
    }
  }

  function saveEditRecent() {
    try { localStorage.setItem(EDIT_RECENT_KEY, JSON.stringify(state.editRecent)); } catch (err) { /* noop */ }
  }

  function loadEditPrefs() {
    try {
      var raw = localStorage.getItem(EDIT_PREFS_KEY);
      var parsed = raw ? JSON.parse(raw) : null;
      if (parsed && typeof parsed === 'object') {
        if (typeof parsed.preserve === 'boolean') state.editPreserve = parsed.preserve;
        if (typeof parsed.anchor === 'boolean') state.editAnchor = parsed.anchor;
      }
    } catch (err) { /* noop */ }
  }

  function saveEditPrefs() {
    try {
      localStorage.setItem(EDIT_PREFS_KEY, JSON.stringify({ preserve: !!state.editPreserve, anchor: !!state.editAnchor }));
    } catch (err) { /* noop */ }
  }

  function syncEditToggles() {
    var p = $('edit-preserve-toggle');
    if (p) p.checked = !!state.editPreserve;
    var ps = $('edit-preserve-state');
    if (ps) ps.textContent = state.editPreserve ? '켜짐 · 기본' : '꺼짐';
    Array.prototype.forEach.call(document.querySelectorAll('#edit-anchor-toggle, #image-anchor-toggle'), function (t) {
      t.checked = !!state.editAnchor;
    });
    var es = $('edit-anchor-state'); if (es) es.textContent = state.editAnchor ? '켜짐' : '꺼짐';
    var is = $('image-anchor-state'); if (is) is.textContent = state.editAnchor ? '켜짐' : '꺼짐';
  }

  function currentEditItem() {
    for (var i = 0; i < state.editRecent.length; i += 1) {
      if (state.editRecent[i].id === state.editActiveId) return state.editRecent[i];
    }
    return null;
  }

  function revokeEditResult(id) {
    var res = state.editResults[id];
    if (res && res.blobUrl) {
      try { URL.revokeObjectURL(res.blobUrl); } catch (err) { /* noop */ }
    }
    delete state.editResults[id];
  }

  function showEditPending(prompt, model, beforeUrl, inputCount, extra) {
    state.editOriginalView = false;
    state.editPending = {
      prompt: prompt,
      model: model,
      beforeUrl: beforeUrl,
      inputCount: inputCount,
      error: null,
      stepIndex: (extra && extra.stepIndex) ? extra.stepIndex : 1,
      parentId: (extra && extra.parentId) ? extra.parentId : null,
      chainId: (extra && extra.chainId) ? extra.chainId : null
    };
    state.editActiveId = null;
    renderEditResult();
    renderEditRecent();
    var card = $('edit-result-card');
    if (card) card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  function showEditFailure(text) {
    if (state.editPending) {
      state.editPending.error = text;
      renderEditResult();
    } else {
      var errEl = $('edit-error');
      if (errEl) {
        errEl.textContent = text;
        errEl.hidden = false;
      }
    }
  }

  function submitEdit(e) {
    e.preventDefault();
    if (state.editSubmitting) return;
    var promptEl = $('edit-prompt');
    var prompt = String(promptEl.value || '').trim();
    var errEl = $('edit-error');
    errEl.hidden = true;
    clearEditPhotoError();

    if (!state.editPhotos.length) {
      errEl.textContent = '먼저 수정할 사진을 올려 주세요.';
      errEl.hidden = false;
      var drop = $('edit-photo-drop');
      if (drop) drop.focus();
      return;
    }
    if (!prompt) {
      errEl.textContent = '어떻게 수정할지 글로 적어 주세요.';
      errEl.hidden = false;
      promptEl.focus();
      return;
    }
    if (!relayBaseUrl() || !state.session) {
      errEl.textContent = '로그인 정보나 서버 주소가 없어요. 다시 로그인해 주세요.';
      errEl.hidden = false;
      return;
    }

    var photos = state.editPhotos.slice();
    var payload = {
      prompt: prompt,
      model: state.editModel,
      image_data_urls: photos.map(function (p) { return p.dataUrl; }),
      preserve: !!state.editPreserve
    };
    state.editSubmitting = true;
    var btn = $('edit-btn');
    btn.disabled = true;
    btn.textContent = '사진 수정하는 중…';
    showEditPending(prompt, state.editModel, photos[0].dataUrl, photos.length, null);
    updateEditFollowupCost();

    api('POST', '/api/grok-image/edit', payload).then(function (res) {
      state.editSubmitting = false;
      btn.disabled = false;
      var ok = completeEditSuccess({
        prompt: prompt,
        model: state.editModel,
        inputUrls: photos.map(function (p) { return p.dataUrl; }),
        anchorName: photos[0].name || '',
        anchorWidth: photos[0].width || null,
        anchorHeight: photos[0].height || null,
        preserve: !!state.editPreserve,
        res: res,
        parentItem: null,
        clearField: promptEl,
        countFn: updateEditPromptCount,
        scroll: true
      });
      if (!ok) updateEditCost();
      updateEditFollowupCost();
    }, function (err) {
      state.editSubmitting = false;
      btn.disabled = false;
      updateEditCost();
      updateEditFollowupCost();
      if (err && err.status === 401) { handleUnauthorized(); return; }
      var text = (err && err.detail) ? err.detail : ((err && err.message) || '요청을 보내지 못했어요.');
      if (err && err.status === 403) text = '이 계정으로는 사용할 수 없어요.';
      showEditFailure(text);
    });
  }

  function setEditLinkTarget(url, ext, nameBase, holder) {
    // data URL 은 새 탭 열기가 막히므로 blob URL 로 바꿔 둔다(이 탭 세션 동안만 재사용)
    var linkUrl = url;
    if (url && /^data:image\//i.test(url)) {
      if (holder && !holder.blobUrl) {
        var file = dataUrlToFile(url, nameBase + ext);
        if (file) {
          try { holder.blobUrl = URL.createObjectURL(file); } catch (err) { holder.blobUrl = null; }
        }
      }
      if (holder && holder.blobUrl) linkUrl = holder.blobUrl;
    }
    var open = $('edit-result-open');
    var dl = $('edit-result-download');
    if (linkUrl && linkUrl !== '#') {
      open.href = linkUrl;
      dl.href = linkUrl;
      dl.setAttribute('download', nameBase + ext);
    }
  }

  function renderEditResult() {
    var card = $('edit-result-card');
    if (!card) return;
    var pending = state.editPending;
    var originalView = !pending && !!state.editOriginalView;
    var item = (!pending && !originalView && state.editActiveId) ? currentEditItem() : null;
    var result = item ? state.editResults[item.id] : null;
    var chainId = pending ? (pending.chainId || state.editChainId)
      : (originalView ? state.editChainId : (item ? (item.chainId || state.editChainId) : state.editChainId));
    var chain = chainId ? state.editChains[chainId] : null;
    var originalUrl = chain && chain.anchorUrl ? chain.anchorUrl : null;
    if (originalView && !originalUrl) {
      state.editOriginalView = false;
      originalView = false;
      if (!item) { card.hidden = true; return; }
    }
    if (!pending && !item && !originalView) {
      card.hidden = true;
      return;
    }
    card.hidden = false;

    var badge = $('edit-result-badge');
    var title = $('edit-result-title');
    var promptView = $('edit-result-prompt');
    var pendingView = $('edit-result-pending');
    var doneView = $('edit-result-done');
    var errBox = $('edit-result-error');
    var note = $('edit-to-video-note');
    var compareView = $('edit-compare');
    var originalViewEl = $('edit-original-view');

    errBox.hidden = true;
    note.hidden = true;
    var sceneDelBtn = $('edit-scene-delete');
    if (sceneDelBtn) sceneDelBtn.hidden = true;

    if (pending) {
      promptView.textContent = '“' + truncate(pending.prompt, 160) + '” · ' + pending.model + (pending.inputCount > 1 ? ' · 입력 ' + pending.inputCount + '장' : '');
      if (pending.error) {
        badge.className = 'status-badge is-failed';
        badge.textContent = '실패';
        title.textContent = '⚠️ 수정 실패';
        pendingView.hidden = true;
        doneView.hidden = true;
        errBox.textContent = pending.error;
        errBox.hidden = false;
      } else {
        badge.className = 'status-badge is-pending';
        badge.textContent = '수정 중';
        title.textContent = '⏳ 사진 수정하는 중';
        pendingView.hidden = false;
        doneView.hidden = true;
      }
      return;
    }

    pendingView.hidden = true;

    if (originalView) {
      // ── 원본(1번) 보기 — 여기서 다시 수정하거나 다른 단계와 비교한다 ──
      badge.className = 'status-badge is-meta';
      badge.textContent = '원본';
      title.textContent = '🖼️ 1번 원본 사진 (바탕)';
      promptView.textContent = '처음 올린 1번 사진이에요 · 아래 🔁로 이 원본에서 바로 다시 수정할 수 있어요';
      doneView.hidden = false;
      if (compareView) compareView.hidden = true;
      if (originalViewEl) originalViewEl.hidden = false;
      var origImg = $('edit-original-img');
      if (origImg && origImg.getAttribute('src') !== originalUrl) origImg.setAttribute('src', originalUrl);
      var origCap = $('edit-original-caption');
      if (origCap) {
        var capParts = ['원본 · 1번 사진 (바탕)'];
        if (chain.anchorName) capParts.push(chain.anchorName);
        if (chain.anchorWidth && chain.anchorHeight) capParts.push(chain.anchorWidth + '×' + chain.anchorHeight);
        origCap.textContent = capParts.join(' · ');
      }
      renderEditSteps(chainId, null, true);
      renderEditHistory(chainId, null, true);
      var fbErrO = $('edit-followup-error'); if (fbErrO) fbErrO.hidden = true;
      updateEditFollowupCost();
      setEditLinkTarget(originalUrl, '.jpg', 'grok-edit-original', chain);
      $('edit-result-meta').textContent = '원본(1번) · 모든 수정의 바탕 사진 · 아직 편집하지 않은 상태예요';
      var revisedO = $('edit-revised'); if (revisedO) revisedO.hidden = true;
      return;
    }

    promptView.textContent = '“' + truncate(item.prompt, 160) + '” · ' + item.model + (item.inputCount > 1 ? ' · 입력 ' + item.inputCount + '장' + (item.anchorUsed ? '(원본 기준 포함)' : '') : '');
    if (!result) {
      badge.className = 'status-badge is-meta';
      badge.textContent = '이미지 미보관';
      title.textContent = '🗂 최근 사진 수정';
      doneView.hidden = true;
      errBox.textContent = '편집 이미지는 용량을 아끼려고 저장하지 않아요. 같은 사진을 다시 올려 수정해 주세요. (명령·모델 기록은 최근 목록에 남아 있어요)';
      errBox.hidden = false;
      return;
    }

    badge.className = 'status-badge is-done';
    badge.textContent = '완료';
    title.textContent = '✅ 사진 수정 완료';
    doneView.hidden = false;
    if (compareView) compareView.hidden = false;
    if (originalViewEl) originalViewEl.hidden = true;
    if (sceneDelBtn) sceneDelBtn.hidden = false;

    var beforeImg = $('edit-before-img');
    var afterImg = $('edit-after-img');
    if (beforeImg.getAttribute('src') !== result.beforeUrl) beforeImg.setAttribute('src', result.beforeUrl);
    if (afterImg.getAttribute('src') !== result.afterUrl) afterImg.setAttribute('src', result.afterUrl);

    var stepNo = item.stepIndex || 1;
    var beforeCap = $('edit-before-caption');
    var afterCap = $('edit-after-caption');
    if (beforeCap) beforeCap.textContent = stepNo > 1 ? 'Before · ' + (stepNo - 1) + '차 결과' : 'Before · 1번 원본';
    if (afterCap) afterCap.textContent = 'After · ' + stepNo + '차 수정';
    renderEditSteps(chainId, item.id, false);
    renderEditHistory(chainId, item.id, false);
    var fbErr = $('edit-followup-error'); if (fbErr) fbErr.hidden = true;
    updateEditFollowupCost();

    setEditLinkTarget(result.afterUrl, result.ext || '.jpg', 'grok-edit-' + item.id, result);

    var metaParts = [item.model];
    if (item.inputCount && item.inputCount > 1) metaParts.push('입력 ' + item.inputCount + '장' + (item.anchorUsed ? '(원본 기준 포함)' : ''));
    metaParts.push(item.preserve === false ? '바탕 유지 OFF' : '🔒 바탕 유지');
    if (item.width && item.height) metaParts.push(item.width + '×' + item.height);
    if (item.costUsd !== null && item.costUsd !== undefined) metaParts.push('실제 과금 ' + money3(item.costUsd));
    metaParts.push(fmtDateTime(item.createdAt) + ' 수정');
    $('edit-result-meta').textContent = metaParts.join(' · ');

    var revised = $('edit-revised');
    if (item.revisedPrompt) {
      revised.textContent = 'xAI 보정 프롬프트: ' + truncate(item.revisedPrompt, 300);
      revised.hidden = false;
    } else {
      revised.hidden = true;
    }
  }

  function renderEditRecent() {
    var host = $('edit-recent-list');
    if (!host) return;
    host.textContent = '';
    $('edit-recent-count').textContent = state.editRecent.length + '개';
    $('edit-recent-empty').hidden = state.editRecent.length > 0;

    state.editRecent.forEach(function (item) {
      var hasImg = !!state.editResults[item.id];
      var isActive = !state.editPending && item.id === state.editActiveId;
      var card = el('div', 'recent-item' + (isActive ? ' is-active' : ''));
      card.setAttribute('data-edit-item', item.id);

      var main = el('button', 'recent-main');
      main.type = 'button';
      main.setAttribute('aria-label', '이 편집 결과 보기');
      main.addEventListener('click', function () {
        state.editPending = null;
        state.editOriginalView = false;
        state.editActiveId = item.id;
        state.editChainId = item.chainId || state.editChainId;
        renderEditRecent();
        renderEditResult();
        $('edit-result-card').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      });

      var head = el('span', 'recent-head');
      head.appendChild(el('span', 'status-badge ' + (hasImg ? 'is-done' : 'is-meta'), hasImg ? '완료' : '이미지 미보관'));
      var meta = item.model;
      if (item.stepIndex && item.stepIndex > 1) meta += ' · ' + item.stepIndex + '차 수정';
      if (item.inputCount && item.inputCount > 1) meta += ' · 입력 ' + item.inputCount + '장';
      if (item.width && item.height) meta += ' · ' + item.width + '×' + item.height;
      head.appendChild(el('span', 'recent-meta', meta));
      main.appendChild(head);
      main.appendChild(el('span', 'recent-prompt', '🖼️ ' + item.prompt));
      var footText = fmtDateTime(item.createdAt);
      if (item.costUsd !== null && item.costUsd !== undefined) footText += ' · 실제 ' + money3(item.costUsd);
      main.appendChild(el('span', 'recent-foot', footText));
      card.appendChild(main);

      var tools = el('div', 'recent-tools');
      var del = el('button', 'tool-btn is-del', '×');
      del.type = 'button';
      del.title = '목록에서 삭제';
      del.setAttribute('aria-label', '이 기록 삭제');
      del.addEventListener('click', function () { removeEditItem(item.id); });
      tools.appendChild(del);
      card.appendChild(tools);
      host.appendChild(card);
    });
  }

  function removeEditItem(id) {
    var idx = -1;
    for (var i = 0; i < state.editRecent.length; i += 1) {
      if (state.editRecent[i].id === id) { idx = i; break; }
    }
    if (idx < 0) return;
    var removedItem = state.editRecent[idx];
    var removedAnchorUrl = editChainAnchorUrl(removedItem.chainId);
    state.editRecent.splice(idx, 1);
    revokeEditResult(id);
    renumberEditChain(removedItem.chainId, removedAnchorUrl);
    var chainStillUsed = state.editRecent.some(function (it) { return it.chainId === removedItem.chainId; });
    if (!chainStillUsed && removedItem.chainId && state.editChains[removedItem.chainId]) {
      var ch = state.editChains[removedItem.chainId];
      if (ch.blobUrl) { try { URL.revokeObjectURL(ch.blobUrl); } catch (err) { /* noop */ } }
      delete state.editChains[removedItem.chainId];
      if (state.editChainId === removedItem.chainId) {
        state.editChainId = null;
        state.editOriginalView = false;
      }
    }
    if (state.editActiveId === id) {
      state.editPending = null;
      state.editActiveId = state.editRecent.length ? state.editRecent[0].id : null;
      state.editOriginalView = false;
      state.editChainId = state.editActiveId ? (state.editRecent[0].chainId || null) : null;
    }
    saveEditRecent();
    renderEditRecent();
    renderEditResult();
    showToast('기록을 삭제했어요.');
  }

  function transferEditToVideo(file) {
    if (!file) return;
    readPhotoFile(file);
    setMode('video');
    var card = $('studio-card');
    if (card) card.scrollIntoView({ behavior: 'smooth', block: 'start' });
    showToast('편집한 사진을 영상 만들기 탭에 첨부했어요. 어떻게 움직일지 적어 보세요.', 4200);
  }

  function sendEditToVideo() {
    var note = $('edit-to-video-note');
    note.hidden = true;
    var after = null;
    var name = '';
    if (state.editOriginalView) {
      var chain = currentEditChain();
      if (!chain || !chain.anchorUrl) return;
      after = chain.anchorUrl;
      name = 'grok-edit-original.jpg';
    } else {
      var item = state.editActiveId ? currentEditItem() : null;
      var result = item ? state.editResults[item.id] : null;
      if (!result) return;
      after = result.afterUrl;
      name = 'grok-edit-' + item.id + (result.ext || '.jpg');
    }
    var fallbackText = '이 이미지는 다른 출처의 임시 주소라 브라우저에서 직접 옮길 수 없어요. 이미지를 길게 눌러 저장한 뒤 영상 만들기 탭에서 첨부해 주세요.';

    if (/^data:image\//i.test(after)) {
      var file = dataUrlToFile(after, name);
      if (!file) {
        note.textContent = '이미지를 옮기지 못했어요. 다시 수정해 주세요.';
        note.hidden = false;
        return;
      }
      transferEditToVideo(file);
      return;
    }
    if (!safeUrl(after)) {
      note.textContent = '옮길 이미지 주소가 없어요.';
      note.hidden = false;
      return;
    }
    fetch(after, { mode: 'cors', cache: 'no-store' }).then(function (res) {
      if (!res.ok) throw new Error('http ' + res.status);
      return res.blob();
    }).then(function (blob) {
      var f;
      try { f = new File([blob], name, { type: blob.type || 'image/jpeg' }); }
      catch (err) { f = blob; try { f.name = name; } catch (e2) { /* noop */ } }
      transferEditToVideo(f);
    }, function () {
      note.textContent = fallbackText;
      note.hidden = false;
    });
  }

  // ═════════════════════════════════════════════ 이미지 만들기 — 모델 · 비용
  function currentImageGenModel() {
    for (var i = 0; i < IMAGE_MODELS.length; i += 1) {
      if (IMAGE_MODELS[i].id === state.imageModel) return IMAGE_MODELS[i];
    }
    return IMAGE_MODELS[0];
  }

  function imageModelPrice(id) {
    for (var i = 0; i < IMAGE_MODELS.length; i += 1) {
      if (IMAGE_MODELS[i].id === id) return IMAGE_MODELS[i];
    }
    return IMAGE_MODELS[0];
  }

  function syncImagePills() {
    var pills = document.querySelectorAll('#image-aspect-pills .pill');
    Array.prototype.forEach.call(pills, function (p) {
      var on = p.getAttribute('data-image-aspect') === state.imageAspect;
      p.classList.toggle('is-active', on);
      p.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }

  function renderImageModelList() {
    var host = $('image-model-list');
    if (!host) return;
    host.textContent = '';
    IMAGE_MODELS.forEach(function (m) {
      var active = m.id === state.imageModel;
      var btn = el('button', 'model-option' + (active ? ' is-active' : ''));
      btn.type = 'button';
      btn.setAttribute('role', 'radio');
      btn.setAttribute('aria-checked', active ? 'true' : 'false');
      btn.setAttribute('data-image-model', m.id);
      var top = el('span', 'model-top');
      top.appendChild(el('strong', 'model-name', m.name));
      top.appendChild(el('span', 'model-tag', m.tag));
      btn.appendChild(top);
      btn.appendChild(el('span', 'model-id', m.id));
      btn.appendChild(el('span', 'model-desc', m.desc));
      btn.addEventListener('click', function () {
        state.imageModel = m.id;
        renderImageModelList();
        updateImageCost();
        updateImageFollowupCost();
      });
      host.appendChild(btn);
    });
  }

  function updateImageCost() {
    var host = $('image-cost-value');
    if (!host) return;
    var m = currentImageGenModel();
    host.textContent = '약 ' + money(m.genPrice);
    $('image-cost-detail').textContent = m.id + ' · 화면비 ' + state.imageAspect + ' · 출력 1장 × ' + money(m.genPrice) + ' = ' + money(m.genPrice);
    var btn = $('image-btn');
    if (btn && !state.imageSubmitting) btn.textContent = '✨ 이미지 생성 · 약 ' + money(m.genPrice);
  }

  function updateImagePromptCount() {
    var field = $('image-prompt');
    var cnt = $('image-prompt-count');
    if (field && cnt) cnt.textContent = String(field.value || '').length + ' / 2000';
  }

  function updateImageFollowupCount() {
    var field = $('image-followup-prompt');
    var cnt = $('image-followup-count');
    if (field && cnt) cnt.textContent = String(field.value || '').length + ' / 2000';
  }

  // 1장 편집 예상 단가: 입력 1장 + 출력 1장
  function imageAnchorAvailable() {
    var chain = currentImageChain();
    if (!chain || !chain.steps || !chain.steps[0]) return false;
    return chain.activeIndex > 0 && !!chain.steps[0].imageUrl;
  }

  function imageFollowupInputCount() {
    return (state.editAnchor && imageAnchorAvailable()) ? 2 : 1;
  }

  function imageFollowupEstimate() {
    var m = imageModelPrice(state.imageModel);
    var n = imageFollowupInputCount();
    return Math.round((m.inputPrice * n + m.outputPrice) * 10000) / 10000;
  }

  function updateImageFollowupCost() {
    var btn = $('image-followup-btn');
    if (!btn) return;
    if (state.imageFollowupSubmitting) {
      btn.disabled = true;
      btn.textContent = '수정하는 중…';
      return;
    }
    btn.disabled = false;
    var m = imageModelPrice(state.imageModel);
    var n = imageFollowupInputCount();
    var anchorRow = $('image-anchor-row');
    var anchorToggle = $('image-anchor-toggle');
    var anchorOk = imageAnchorAvailable();
    if (anchorRow) anchorRow.classList.toggle('is-disabled', !anchorOk);
    if (anchorToggle) anchorToggle.disabled = !anchorOk;
    btn.textContent = '🔁 바로 수정 적용 · 약 ' + money3(imageFollowupEstimate());
    var sub = $('image-followup-sub');
    if (sub) {
      var how = (n === 2) ? '지금 이미지를 고치면서 처음 만든 원본도 기준으로 함께 보내요(입력 2장)'
        : '지금 보고 있는 이미지를 바탕으로 이어서 고쳐요(입력 1장)';
      sub.textContent = how + ' · ' + m.id + ' (입력 ' + n + '장 × ' + money3(m.inputPrice) + ' + 출력 ' +
        money3(m.outputPrice) + ') · ' + (state.editPreserve ? '🔒 바탕 유지 ON' : '바탕 유지 OFF');
    }
  }

  // ═════════════════════════════════ 이미지 만들기 — 최근 기록 · 체인(세션)
  function loadImageRecent() {
    try {
      var raw = localStorage.getItem(IMAGE_RECENT_KEY);
      var parsed = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(function (it) {
        return it && typeof it === 'object' && it.id && it.chainId && typeof it.prompt === 'string';
      });
    } catch (err) {
      return [];
    }
  }

  function saveImageRecent() {
    try { localStorage.setItem(IMAGE_RECENT_KEY, JSON.stringify(state.imageRecent)); } catch (err) { /* noop */ }
  }

  function findImageRecord(chainId) {
    for (var i = 0; i < state.imageRecent.length; i += 1) {
      if (state.imageRecent[i].chainId === chainId) return state.imageRecent[i];
    }
    return null;
  }

  function revokeImageChain(chainId) {
    var chain = state.imageChains[chainId];
    if (!chain) return;
    (chain.steps || []).forEach(function (s) {
      if (s && s.blobUrl) {
        try { URL.revokeObjectURL(s.blobUrl); } catch (err) { /* noop */ }
      }
    });
    delete state.imageChains[chainId];
  }

  function currentImageChain() {
    if (!state.imageActiveChainId) return null;
    return state.imageChains[state.imageActiveChainId] || null;
  }

  function extFromMime(mime) {
    return mime === 'image/png' ? '.png' : (mime === 'image/webp' ? '.webp' : '.jpg');
  }

  function showImageFailure(text) {
    if (state.imagePending) {
      state.imagePending.error = text;
      renderImageResult();
    } else {
      var errEl = $('image-error');
      if (errEl) { errEl.textContent = text; errEl.hidden = false; }
    }
  }

  // ═════════════════════════════════════════════ 이미지 만들기 — 결과 그리기
  function renderImageSteps(chain) {
    var wrap = $('image-steps-wrap');
    var host = $('image-steps');
    if (!wrap || !host) return;
    host.textContent = '';
    wrap.hidden = false;
    (chain.steps || []).forEach(function (s, idx) {
      var active = idx === chain.activeIndex;
      var label = idx === 0 ? '원본' : idx + '차';
      var btn = el('button', 'step-item' + (active ? ' is-active' : ''));
      btn.type = 'button';
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
      btn.title = label + ' · ' + truncate(s.prompt || '', 80);
      var img = el('img', 'step-thumb');
      img.src = s.imageUrl;
      img.alt = label + ' 이미지';
      btn.appendChild(img);
      btn.appendChild(el('span', 'step-name', label));
      btn.addEventListener('click', function () {
        if (state.imageFollowupSubmitting) return;
        if (idx === chain.activeIndex) { openImageLightboxFor(s.imageUrl); return; }
        chain.activeIndex = idx;
        var errEl = $('image-followup-error'); if (errEl) errEl.hidden = true;
        var note = $('image-to-video-note'); if (note) note.hidden = true;
        renderImageResult();
      });
      host.appendChild(btn);
    });
  }

  function renderImageResult() {
    var card = $('image-result-card');
    if (!card) return;
    var pending = state.imagePending;
    var chain = currentImageChain();
    var record = state.imageActiveChainId ? findImageRecord(state.imageActiveChainId) : null;
    if (!pending && !chain && !record) {
      card.hidden = true;
      return;
    }
    card.hidden = false;

    var badge = $('image-result-badge');
    var title = $('image-result-title');
    var promptView = $('image-result-prompt');
    var pendingView = $('image-result-pending');
    var doneView = $('image-result-done');
    var errBox = $('image-result-error');

    errBox.hidden = true;

    if (pending) {
      promptView.textContent = '“' + truncate(pending.prompt, 160) + '” · ' + pending.model + ' · ' + pending.aspectRatio;
      if (pending.error) {
        badge.className = 'status-badge is-failed';
        badge.textContent = '실패';
        title.textContent = '⚠️ 이미지 생성 실패';
        pendingView.hidden = true;
        doneView.hidden = true;
        errBox.textContent = pending.error;
        errBox.hidden = false;
      } else {
        badge.className = 'status-badge is-pending';
        badge.textContent = '만드는 중';
        title.textContent = '⏳ 이미지 만드는 중';
        pendingView.hidden = false;
        doneView.hidden = true;
      }
      return;
    }

    pendingView.hidden = true;

    if (!chain) {
      badge.className = 'status-badge is-meta';
      badge.textContent = '이미지 미보관';
      title.textContent = '🗂 최근 이미지 생성';
      promptView.textContent = record ? ('“' + truncate(record.prompt, 160) + '” · ' + record.model + ' · ' + record.aspectRatio) : '';
      doneView.hidden = true;
      errBox.textContent = '생성 이미지는 용량을 아끼려고 저장하지 않아요. 새로 고치거나 탭을 새로 열면 이미지는 사라지고 명령 기록만 남아요.';
      errBox.hidden = false;
      return;
    }

    var step = chain.steps[chain.activeIndex] || chain.steps[0];
    var edited = chain.activeIndex > 0;
    badge.className = 'status-badge is-done';
    badge.textContent = edited ? '수정 완료' : '완료';
    title.textContent = edited ? '✅ 이미지 수정 완료' : '✅ 이미지 완성';
    promptView.textContent = '“' + truncate(step.prompt || '', 160) + '” · ' + step.model +
      (chain.steps.length > 1 ? ' · ' + chain.steps.length + '단계' : '') +
      (record ? ' · ' + record.aspectRatio : '');
    doneView.hidden = false;

    var img = $('image-result-img');
    if (img.getAttribute('src') !== step.imageUrl) img.setAttribute('src', step.imageUrl);

    var linkUrl = step.imageUrl;
    var linkExt = step.ext || '.jpg';
    if (/^data:image\//i.test(step.imageUrl)) {
      if (!step.blobUrl) {
        var file = dataUrlToFile(step.imageUrl, 'grok-image' + linkExt);
        if (file) {
          try { step.blobUrl = URL.createObjectURL(file); } catch (err) { step.blobUrl = null; }
        }
      }
      if (step.blobUrl) linkUrl = step.blobUrl;
    }
    var open = $('image-result-open');
    var dl = $('image-result-download');
    if (linkUrl && linkUrl !== '#') {
      open.href = linkUrl;
      dl.href = linkUrl;
      dl.setAttribute('download', 'grok-image-' + (step.id || 'img') + linkExt);
    }

    renderImageSteps(chain);

    var metaParts = [step.model];
    if (record) metaParts.push(record.aspectRatio);
    if (step.width && step.height) metaParts.push(step.width + '×' + step.height);
    if (step.costUsd !== null && step.costUsd !== undefined) metaParts.push('실제 과금 ' + money3(step.costUsd));
    metaParts.push(fmtDateTime(step.createdAt) + (edited ? ' 수정' : ' 생성'));
    $('image-result-meta').textContent = metaParts.join(' · ');

    var revised = $('image-revised');
    if (step.revisedPrompt) {
      revised.textContent = 'xAI 보정 프롬프트: ' + truncate(step.revisedPrompt, 300);
      revised.hidden = false;
    } else {
      revised.hidden = true;
    }

    updateImageFollowupCost();
  }

  function renderImageRecent() {
    var host = $('image-recent-list');
    if (!host) return;
    host.textContent = '';
    $('image-recent-count').textContent = state.imageRecent.length + '개';
    $('image-recent-empty').hidden = state.imageRecent.length > 0;

    state.imageRecent.forEach(function (record) {
      var chain = state.imageChains[record.chainId] || null;
      var hasImg = !!chain;
      var isActive = !state.imagePending && record.chainId === state.imageActiveChainId;
      var card = el('div', 'recent-item' + (isActive ? ' is-active' : ''));
      card.setAttribute('data-image-item', record.id);

      var main = el('button', 'recent-main');
      main.type = 'button';
      main.setAttribute('aria-label', '이 이미지 보기');
      main.addEventListener('click', function () {
        state.imagePending = null;
        state.imageActiveChainId = record.chainId;
        var errEl = $('image-error'); if (errEl) errEl.hidden = true;
        renderImageRecent();
        renderImageResult();
        var cardEl = $('image-result-card');
        if (cardEl) cardEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      });

      var head = el('span', 'recent-head');
      var badgeText = hasImg ? (record.stepCount > 1 ? '수정 ' + record.stepCount + '단계' : '완료') : '이미지 미보관';
      head.appendChild(el('span', 'status-badge ' + (hasImg ? 'is-done' : 'is-meta'), badgeText));
      var meta = record.model + ' · ' + record.aspectRatio;
      if (record.width && record.height) meta += ' · ' + record.width + '×' + record.height;
      head.appendChild(el('span', 'recent-meta', meta));
      main.appendChild(head);
      main.appendChild(el('span', 'recent-prompt', '✨ ' + record.prompt));

      var totalCost = null;
      if (chain) {
        var any = false;
        var sum = 0;
        chain.steps.forEach(function (s) {
          if (typeof s.costUsd === 'number') { sum += s.costUsd; any = true; }
        });
        if (any) totalCost = sum;
      } else if (typeof record.costUsd === 'number') {
        totalCost = record.costUsd;
      }
      var footText = fmtDateTime(record.createdAt);
      if (totalCost !== null) {
        footText += ' · 실제 ' + money3(totalCost) + (hasImg && chain.steps.length > 1 ? ' (합계)' : '');
      }
      main.appendChild(el('span', 'recent-foot', footText));
      card.appendChild(main);

      var tools = el('div', 'recent-tools');
      var del = el('button', 'tool-btn is-del', '×');
      del.type = 'button';
      del.title = '목록에서 삭제';
      del.setAttribute('aria-label', '이 기록 삭제');
      del.addEventListener('click', function () { removeImageRecord(record.id); });
      tools.appendChild(del);
      card.appendChild(tools);
      host.appendChild(card);
    });
  }

  function removeImageRecord(id) {
    var idx = -1;
    for (var i = 0; i < state.imageRecent.length; i += 1) {
      if (state.imageRecent[i].id === id) { idx = i; break; }
    }
    if (idx < 0) return;
    var rec = state.imageRecent[idx];
    state.imageRecent.splice(idx, 1);
    var stillUsed = state.imageRecent.some(function (it) { return it.chainId === rec.chainId; });
    if (!stillUsed) revokeImageChain(rec.chainId);
    if (state.imageActiveChainId === rec.chainId) {
      state.imagePending = null;
      state.imageActiveChainId = state.imageRecent.length ? state.imageRecent[0].chainId : null;
    }
    saveImageRecent();
    renderImageRecent();
    renderImageResult();
    showToast('기록을 삭제했어요.');
  }

  // ═════════════════════════════════════════════ 이미지 만들기 — 생성 제출
  function submitImageGenerate(e) {
    e.preventDefault();
    if (state.imageSubmitting) return;
    var promptEl = $('image-prompt');
    var prompt = String(promptEl.value || '').trim();
    var errEl = $('image-error');
    errEl.hidden = true;

    if (!prompt) {
      errEl.textContent = '만들고 싶은 장면을 글로 적어 주세요.';
      errEl.hidden = false;
      promptEl.focus();
      return;
    }
    if (!relayBaseUrl() || !state.session) {
      errEl.textContent = '로그인 정보나 서버 주소가 없어요. 다시 로그인해 주세요.';
      errEl.hidden = false;
      return;
    }

    var model = state.imageModel;
    var aspect = state.imageAspect;
    state.imageSubmitting = true;
    var btn = $('image-btn');
    btn.disabled = true;
    btn.textContent = '이미지 만드는 중…';
    state.imagePending = { prompt: prompt, model: model, aspectRatio: aspect, error: null };
    state.imageActiveChainId = null;
    renderImageResult();
    renderImageRecent();
    $('image-result-card').scrollIntoView({ behavior: 'smooth', block: 'nearest' });

    api('POST', '/api/grok-image/generate', { prompt: prompt, model: model, aspect_ratio: aspect }).then(function (res) {
      state.imageSubmitting = false;
      btn.disabled = false;
      updateImageCost();
      var mimeType = 'image/jpeg';
      var imageUrl = null;
      if (res && typeof res.b64_json === 'string' && res.b64_json) {
        mimeType = (res.mime_type && /^image\//i.test(res.mime_type)) ? res.mime_type : 'image/jpeg';
        imageUrl = 'data:' + mimeType + ';base64,' + res.b64_json;
      }
      if (!imageUrl) {
        showImageFailure('서버 응답에 생성된 이미지가 없어요.');
        return;
      }
      var now = new Date().toISOString();
      var chainId = genId('gi');
      var reportedModel = res.model || model;
      var reportedAspect = res.aspect_ratio || aspect;
      var costUsd = (typeof res.cost_usd === 'number') ? res.cost_usd : null;
      var revisedPrompt = res.revised_prompt || null;
      var record = {
        id: genId('gimg'),
        chainId: chainId,
        prompt: prompt,
        model: reportedModel,
        aspectRatio: reportedAspect,
        costUsd: costUsd,
        revisedPrompt: revisedPrompt,
        width: null,
        height: null,
        createdAt: now,
        stepCount: 1
      };
      var chain = {
        id: chainId,
        steps: [{
          id: genId('gs'),
          prompt: prompt,
          model: reportedModel,
          costUsd: costUsd,
          revisedPrompt: revisedPrompt,
          createdAt: now,
          imageUrl: imageUrl,
          mimeType: mimeType,
          ext: extFromMime(mimeType),
          blobUrl: null,
          width: null,
          height: null
        }],
        activeIndex: 0
      };
      state.imageChains[chainId] = chain;
      state.imageActiveChainId = chainId;
      state.imagePending = null;
      state.imageRecent.unshift(record);
      if (state.imageRecent.length > IMAGE_RECENT_MAX) {
        var dropped = state.imageRecent.splice(IMAGE_RECENT_MAX);
        dropped.forEach(function (d) { revokeImageChain(d.chainId); });
      }
      saveImageRecent();
      promptEl.value = '';
      updateImagePromptCount();
      var fbErr = $('image-followup-error'); if (fbErr) fbErr.hidden = true;
      renderImageRecent();
      renderImageResult();
      $('image-result-card').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      showToast('이미지가 완성됐어요. 아래에서 이어서 계속 수정하거나 영상으로 만들 수 있어요.', 4200);
      probeImageSize(imageUrl, function (w, h) {
        if (!w || !h) return;
        var cur = state.imageChains[chainId];
        if (!cur) return;
        var s0 = cur.steps[0];
        if (s0) { s0.width = w; s0.height = h; }
        var rec = findImageRecord(chainId);
        if (rec) { rec.width = w; rec.height = h; saveImageRecent(); }
        if (state.imageActiveChainId === chainId) renderImageResult();
        renderImageRecent();
      });
    }, function (err) {
      state.imageSubmitting = false;
      btn.disabled = false;
      updateImageCost();
      if (err && err.status === 401) { handleUnauthorized(); return; }
      var text = (err && err.detail) ? err.detail : ((err && err.message) || '요청을 보내지 못했어요.');
      if (err && err.status === 403) text = '이 계정으로는 사용할 수 없어요.';
      showImageFailure(text);
    });
  }

  function imageUrlToDataUrl(url, cb) {
    var s = String(url || '');
    if (/^data:image\//i.test(s)) { cb(null, s); return; }
    if (!safeUrl(s)) { cb('이미지 주소가 올바르지 않아요.'); return; }
    fetch(s, { mode: 'cors', cache: 'no-store' }).then(function (res) {
      if (!res.ok) throw new Error('http ' + res.status);
      return res.blob();
    }).then(function (blob) {
      var reader = new FileReader();
      reader.onload = function () { cb(null, String(reader.result || '')); };
      reader.onerror = function () { cb('이미지를 읽지 못했어요.'); };
      reader.readAsDataURL(blob);
    }, function () {
      cb('이 이미지는 다른 출처의 임시 주소라 브라우저에서 읽지 못해요. 이미지를 저장한 뒤 사진 수정 탭에서 올려 주세요.');
    });
  }

  // ═════════════════════════════════════════ 이미지 만들기 — 계속 수정(연쇄)
  function submitImageFollowup() {
    if (state.imageFollowupSubmitting) return;
    var chain = currentImageChain();
    if (!chain) return;
    var step = chain.steps[chain.activeIndex] || chain.steps[0];
    var promptEl = $('image-followup-prompt');
    var prompt = String(promptEl.value || '').trim();
    var errEl = $('image-followup-error');
    var progEl = $('image-followup-progress');
    errEl.hidden = true;
    if (progEl) progEl.hidden = true;

    if (!prompt) {
      errEl.textContent = '어떻게 수정할지 글로 적어 주세요.';
      errEl.hidden = false;
      promptEl.focus();
      return;
    }
    if (!relayBaseUrl() || !state.session) {
      errEl.textContent = '로그인 정보나 서버 주소가 없어요. 다시 로그인해 주세요.';
      errEl.hidden = false;
      return;
    }

    var model = state.imageModel;
    var baseIndex = chain.activeIndex;
    var useAnchor = baseIndex > 0 && state.editAnchor && !!(chain.steps[0] && chain.steps[0].imageUrl);
    var anchorUrl = useAnchor ? chain.steps[0].imageUrl : null;

    function send(dataUrl, anchorDataUrl) {
      state.imageFollowupSubmitting = true;
      updateImageFollowupCost();
      if (progEl) {
        progEl.textContent = 'xAI가 ' + (baseIndex + 1) + '차 수정본을 만드는 중이에요… 보통 5~30초 걸려요.';
        progEl.hidden = false;
      }
      var payload = {
        prompt: prompt,
        model: model,
        image_data_urls: [dataUrl],
        preserve: !!state.editPreserve
      };
      if (anchorDataUrl) payload.anchor_data_url = anchorDataUrl;
      api('POST', '/api/grok-image/edit', payload).then(function (res) {
        state.imageFollowupSubmitting = false;
        if (progEl) progEl.hidden = true;
        var mimeType = 'image/jpeg';
        var after = null;
        if (res && typeof res.b64_json === 'string' && res.b64_json) {
          mimeType = (res.mime_type && /^image\//i.test(res.mime_type)) ? res.mime_type : 'image/jpeg';
          after = 'data:' + mimeType + ';base64,' + res.b64_json;
        }
        if (!after) {
          updateImageFollowupCost();
          errEl.textContent = '서버 응답에 수정된 이미지가 없어요.';
          errEl.hidden = false;
          return;
        }
        var now = new Date().toISOString();
        var nextIndex = baseIndex + 1;
        var nextStep = {
          id: genId('gs'),
          prompt: prompt,
          model: res.model || model,
          costUsd: (typeof res.cost_usd === 'number') ? res.cost_usd : null,
          revisedPrompt: res.revised_prompt || null,
          createdAt: now,
          imageUrl: after,
          mimeType: mimeType,
          ext: extFromMime(mimeType),
          blobUrl: null,
          width: null,
          height: null,
          anchorUsed: !!anchorDataUrl,
          preserve: (res && typeof res.preserve === 'boolean') ? res.preserve : !!state.editPreserve
        };
        // 되돌아간 단계에서 다시 고치면 그 뒤 단계는 새 결과로 바뀐다(가지 정리)
        var removed = chain.steps.slice(nextIndex);
        removed.forEach(function (s) {
          if (s && s.blobUrl) { try { URL.revokeObjectURL(s.blobUrl); } catch (e) { /* noop */ } }
        });
        chain.steps = chain.steps.slice(0, nextIndex);
        chain.steps.push(nextStep);
        chain.activeIndex = nextIndex;
        var rec = findImageRecord(chain.id);
        if (rec) { rec.stepCount = chain.steps.length; saveImageRecent(); }
        promptEl.value = '';
        updateImageFollowupCount();
        renderImageResult();
        renderImageRecent();
        showToast('수정본을 ' + nextIndex + '차로 이어 붙였어요. 원본은 그대로 남아 있어요 — 마음에 들 때까지 계속 고칠 수 있어요.', 4200);
        probeImageSize(after, function (w, h) {
          if (!w || !h) return;
          nextStep.width = w;
          nextStep.height = h;
          if (state.imageActiveChainId === chain.id) renderImageResult();
        });
      }, function (err2) {
        state.imageFollowupSubmitting = false;
        if (progEl) progEl.hidden = true;
        updateImageFollowupCost();
        if (err2 && err2.status === 401) { handleUnauthorized(); return; }
        var text = (err2 && err2.detail) ? err2.detail : ((err2 && err2.message) || '요청을 보내지 못했어요.');
        if (err2 && err2.status === 403) text = '이 계정으로는 사용할 수 없어요.';
        errEl.textContent = text;
        errEl.hidden = false;
      });
    }

    imageUrlToDataUrl(step.imageUrl, function (err, dataUrl) {
      if (err) { errEl.textContent = err; errEl.hidden = false; return; }
      if (!useAnchor) { send(dataUrl, null); return; }
      imageUrlToDataUrl(anchorUrl, function (errA, anchorDataUrl) {
        if (errA || !anchorDataUrl) { send(dataUrl, null); return; }
        send(dataUrl, anchorDataUrl);
      });
    });
  }

  // ═════════════════════════════════════ 이미지 만들기 → 사진 수정 · 영상
  function imageUrlToFile(url, name, cb) {
    var s = String(url || '');
    if (/^data:image\//i.test(s)) {
      var f = dataUrlToFile(s, name);
      if (!f) { cb('이미지를 옮기지 못했어요.'); return; }
      cb(null, f);
      return;
    }
    if (!safeUrl(s)) { cb('옮길 이미지 주소가 없어요.'); return; }
    fetch(s, { mode: 'cors', cache: 'no-store' }).then(function (res) {
      if (!res.ok) throw new Error('http ' + res.status);
      return res.blob();
    }).then(function (blob) {
      var file;
      try { file = new File([blob], name, { type: blob.type || 'image/jpeg' }); }
      catch (err) { file = blob; try { file.name = name; } catch (e2) { /* noop */ } }
      cb(null, file);
    }, function () {
      cb('이 이미지는 다른 출처의 임시 주소라 브라우저에서 직접 옮길 수 없어요. 이미지를 길게 눌러 저장한 뒤 직접 첨부해 주세요.');
    });
  }

  function sendImageToEdit() {
    var chain = currentImageChain();
    if (!chain) return;
    var step = chain.steps[chain.activeIndex] || chain.steps[0];
    imageUrlToFile(step.imageUrl, 'grok-image' + (step.ext || '.jpg'), function (err, file) {
      if (err) { showToast(err, 4600); return; }
      processPhotoFile(file, { maxSide: EDIT_PHOTO_MAX_LONG_SIDE, quality: EDIT_PHOTO_JPEG_QUALITY }, function (perr, photo) {
        if (perr) { showToast('사진을 옮기지 못했어요: ' + perr, 4600); return; }
        state.editPhotos = [photo];
        state.editPending = null;
        state.editOriginalView = false;
        state.editActiveId = null;
        state.editChainId = null;
        clearEditPhotoError();
        renderEditPhotos();
        updateEditCost();
        renderEditResult();
        setMode('edit');
        var promptEl = $('edit-prompt');
        if (promptEl) { try { promptEl.focus(); } catch (e) { /* noop */ } }
        var panel = $('edit-panel');
        if (panel) panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
        showToast('이 사진을 🖼️ 사진 수정 탭에 1번 · 원본으로 옮겼어요. 참고 사진을 더하거나 고칠 내용을 적어 주세요.', 4600);
      });
    });
  }

  function sendImageToVideo() {
    var chain = currentImageChain();
    if (!chain) return;
    var step = chain.steps[chain.activeIndex] || chain.steps[0];
    var note = $('image-to-video-note');
    note.hidden = true;
    imageUrlToFile(step.imageUrl, 'grok-image' + (step.ext || '.jpg'), function (err, file) {
      if (err) { note.textContent = err; note.hidden = false; return; }
      readPhotoFile(file);
      setMode('video');
      var card = $('studio-card');
      if (card) card.scrollIntoView({ behavior: 'smooth', block: 'start' });
      showToast('이 사진을 🎬 영상 만들기 탭에 첨부했어요. 어떻게 움직일지 적어 보세요.', 4200);
    });
  }

  // ═══════════════════════════════════ 사진 수정 — 단계 스트립 · 계속 수정
  function editChainItems(chainId) {
    if (!chainId) return [];
    return state.editRecent.filter(function (it) { return it.chainId === chainId; })
      .sort(function (a, b) { return (a.stepIndex || 1) - (b.stepIndex || 1); });
  }

  function updateEditFollowupCount() {
    var field = $('edit-followup-prompt');
    var cnt = $('edit-followup-count');
    if (field && cnt) cnt.textContent = String(field.value || '').length + ' / 2000';
  }

  function editChainOfItem(item) {
    var cid = (item && item.chainId) || state.editChainId;
    if (!cid) return null;
    if (!state.editChains[cid]) {
      // 세션 메모리에 기준 이미지가 없으면(예: 같은 체인의 첫 단계) 그 단계의 beforeUrl 로 복구를 시도한다
      var first = null;
      for (var i = 0; i < state.editRecent.length; i += 1) {
        var it = state.editRecent[i];
        if (it.chainId === cid && (it.stepIndex || 1) === 1) { first = it; break; }
      }
      var res = first ? state.editResults[first.id] : null;
      if (res && res.beforeUrl) {
        state.editChains[cid] = {
          id: cid, anchorUrl: res.beforeUrl, anchorName: '', anchorWidth: null, anchorHeight: null, blobUrl: null
        };
      } else {
        return null;
      }
    }
    return state.editChains[cid];
  }

  function editAnchorAvailable() {
    if (state.editOriginalView) return false;
    var item = state.editActiveId ? currentEditItem() : null;
    if (!item) return false;
    var chain = editChainOfItem(item);
    return !!(chain && chain.anchorUrl);
  }

  function editFollowupInputCount() {
    if (state.editOriginalView) return 1;                 // 원본 자체를 다시 고침 → 원본 1장
    var n = 1;                                            // 직전 결과 1장
    if (state.editAnchor && editAnchorAvailable()) n += 1; // + 1번 원본 기준 사진 1장
    return n;
  }

  function editFollowupEstimate() {
    var m = currentEditModel();
    var n = editFollowupInputCount();
    return Math.round((m.inputPrice * n + m.outputPrice) * 10000) / 10000;
  }

  function updateEditFollowupCost() {
    var btn = $('edit-followup-btn');
    if (!btn) return;
    if (state.editSubmitting) {
      btn.disabled = true;
      btn.textContent = '수정하는 중…';
      return;
    }
    btn.disabled = false;
    var m = currentEditModel();
    var n = editFollowupInputCount();
    btn.textContent = '🔁 바로 수정 적용 · 약 ' + money3(editFollowupEstimate());

    var originalView = !!state.editOriginalView;
    var anchorRow = $('edit-anchor-row');
    var anchorToggle = $('edit-anchor-toggle');
    var anchorAvail = editAnchorAvailable();
    if (anchorRow) anchorRow.hidden = originalView;
    if (anchorToggle) anchorToggle.disabled = originalView || !anchorAvail;
    if (anchorRow) anchorRow.classList.toggle('is-disabled', !originalView && !anchorAvail);

    var title = $('edit-followup-title');
    if (title) title.textContent = originalView ? '🔁 원본(1번)에서 다시 수정' : '🔁 이 결과 계속 수정';

    var sub = $('edit-followup-sub');
    if (sub) {
      var parts = [];
      if (originalView) {
        parts.push('1번 원본 사진을 바탕으로 새로 고쳐요 — 새 1차 결과가 생기고 그 뒤 단계는 새 결과로 바뀌어요');
      } else if (state.editAnchor && anchorAvail) {
        parts.push('지금 결과(직전 단계)를 고치면서 1번 원본도 기준으로 함께 보내요(입력 2장)');
      } else {
        parts.push('지금 결과 1장만 보내요' + (anchorAvail ? ' — 원본 기준 참조 끔' : ''));
      }
      parts.push(m.id + ' · 입력 ' + n + '장 × ' + money3(m.inputPrice) + ' + 출력 ' + money3(m.outputPrice));
      parts.push(state.editPreserve ? '🔒 바탕 유지 ON' : '바탕 유지 OFF(지시문만 전송)');
      sub.textContent = parts.join(' · ');
    }
  }

  function selectEditOriginal(chainId) {
    var chain = chainId ? state.editChains[chainId] : null;
    if (!chain || !chain.anchorUrl) return;
    state.editPending = null;
    state.editActiveId = null;
    state.editOriginalView = true;
    state.editChainId = chainId;
    var errEl = $('edit-followup-error'); if (errEl) errEl.hidden = true;
    renderEditRecent();
    renderEditResult();
    var card = $('edit-result-card');
    if (card) card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  // ───────────────────────────────────────────── 사진 수정 장면 삭제 · 실행 취소
  function editChainAnchorUrl(chainId) {
    if (!chainId) return null;
    var chainInfo = state.editChains[chainId];
    if (chainInfo && chainInfo.anchorUrl) return chainInfo.anchorUrl;
    var items = editChainItems(chainId);
    for (var i = 0; i < items.length; i += 1) {
      var r = state.editResults[items[i].id];
      if (r && r.beforeUrl) return r.beforeUrl;
    }
    return null;
  }

  // 체인에서 빠진 단계가 있으면 번호(1차·2차…)·부모·Before 기준을 순서대로 다시 맞춘다
  function renumberEditChain(chainId, anchorUrl) {
    if (!chainId) return [];
    var remaining = editChainItems(chainId);
    var anchor = anchorUrl || editChainAnchorUrl(chainId);
    for (var j = 0; j < remaining.length; j += 1) {
      var it = remaining[j];
      it.stepIndex = j + 1;
      it.parentId = j === 0 ? null : remaining[j - 1].id;
      var res = state.editResults[it.id];
      if (res) {
        var prevRes = j === 0 ? null : state.editResults[remaining[j - 1].id];
        var nextBefore = j === 0 ? anchor : (prevRes && prevRes.afterUrl);
        if (nextBefore) res.beforeUrl = nextBefore;
      }
    }
    return remaining;
  }

  function cleanupEditChainIfUnused(chainId) {
    if (!chainId) return;
    var used = state.editRecent.some(function (it) { return it.chainId === chainId; });
    if (used) return;
    if (state.editChainId === chainId) return; // 원본 보기 등으로 아직 쓰는 중
    var ch = state.editChains[chainId];
    if (ch) {
      if (ch.blobUrl) { try { URL.revokeObjectURL(ch.blobUrl); } catch (err) { /* noop */ } }
      delete state.editChains[chainId];
    }
  }

  // 수정 결과 장면 즉시 삭제 — 클릭 즉시 지우고 5초 ‘실행 취소’ 토스트로 되돌릴 수 있다
  function deleteEditScene(itemId, opts) {
    opts = opts || {};
    if (state.editSubmitting) {
      showToast('수정이 끝난 뒤에 장면을 삭제할 수 있어요.', 3200);
      return;
    }
    var idx = -1;
    for (var i = 0; i < state.editRecent.length; i += 1) {
      if (state.editRecent[i].id === itemId) { idx = i; break; }
    }
    if (idx < 0) return;
    var item = state.editRecent[idx];
    var chainId = item.chainId || state.editChainId;
    var chainItems = editChainItems(chainId);
    var posInChain = -1;
    for (var k = 0; k < chainItems.length; k += 1) {
      if (chainItems[k].id === itemId) { posInChain = k; break; }
    }
    if (posInChain < 0) return;

    var stepNo = item.stepIndex || (posInChain + 1);
    var anchorUrl = editChainAnchorUrl(chainId);
    var wasActive = !state.editOriginalView && state.editActiveId === itemId;
    var wasLightbox = !!(opts.fromLightbox && $('lightbox') && !$('lightbox').hidden);
    var lightboxIdx = (typeof opts.lightboxIndex === 'number') ? opts.lightboxIndex : state.lightboxIndex;

    // 실행 취소용 스냅샷 (5초 동안 보관)
    var snapshot = {
      chainId: chainId,
      recent: JSON.parse(JSON.stringify(state.editRecent)),
      results: {},
      chain: null,
      activeId: state.editActiveId,
      chainIdActive: state.editChainId,
      originalView: state.editOriginalView
    };
    chainItems.forEach(function (ci) {
      var rr = state.editResults[ci.id];
      if (rr) {
        snapshot.results[ci.id] = {
          beforeUrl: rr.beforeUrl, afterUrl: rr.afterUrl,
          mimeType: rr.mimeType, ext: rr.ext, blobUrl: null
        };
      }
    });
    var ch = state.editChains[chainId];
    if (ch) {
      snapshot.chain = {
        id: ch.id, anchorUrl: ch.anchorUrl, anchorName: ch.anchorName,
        anchorWidth: ch.anchorWidth, anchorHeight: ch.anchorHeight, blobUrl: null
      };
    }

    // 1) 목록·결과 이미지에서 제거
    state.editRecent.splice(idx, 1);
    revokeEditResult(itemId);

    // 2) 남은 단계 번호·부모·Before 기준 재정렬
    var remaining = renumberEditChain(chainId, anchorUrl);
    saveEditRecent();

    // 3) 지금 보던 장면이면 바로 앞 장면(없으면 원본 1번)으로 전환
    if (wasActive) {
      var prevTarget = null;
      for (var p = posInChain - 1; p >= 0; p -= 1) {
        if (state.editResults[chainItems[p].id]) { prevTarget = chainItems[p]; break; }
      }
      state.editPending = null;
      state.editChainId = chainId;
      if (prevTarget) {
        state.editOriginalView = false;
        state.editActiveId = prevTarget.id;
      } else if (anchorUrl) {
        state.editActiveId = null;
        state.editOriginalView = true;
      } else if (remaining.length && state.editResults[remaining[0].id]) {
        state.editOriginalView = false;
        state.editActiveId = remaining[0].id;
      } else {
        state.editActiveId = null;
        state.editOriginalView = false;
        if (state.editChainId === chainId) state.editChainId = null;
      }
    }

    // 4) 라이트박스가 열려 있으면 남은 다음/이전 장면으로 이동(없으면 원본 1번)
    if (wasLightbox) {
      var newItems = editSceneItems(chainId);
      if (!newItems.length) {
        closeLightbox();
      } else {
        var newIdx = Math.max(0, Math.min(newItems.length - 1, lightboxIdx));
        state.lightboxItems = newItems;
        state.lightboxIndex = newIdx;
        renderLightbox();
      }
    }

    renderEditRecent();
    renderEditResult();
    cleanupEditChainIfUnused(chainId);
    showUndoToast('🗑 ' + stepNo + '차 수정 장면을 삭제했어요.', function () {
      undoDeleteEditScene(snapshot, itemId);
    }, 5000);
  }

  function undoDeleteEditScene(snapshot, itemId) {
    if (!snapshot) return;
    state.editRecent = JSON.parse(JSON.stringify(snapshot.recent));
    Object.keys(snapshot.results).forEach(function (id) {
      state.editResults[id] = snapshot.results[id];
    });
    if (snapshot.chain) state.editChains[snapshot.chainId] = snapshot.chain;
    state.editPending = null;
    state.editActiveId = snapshot.activeId;
    state.editChainId = snapshot.chainIdActive || snapshot.chainId;
    state.editOriginalView = !!snapshot.originalView;

    var lb = $('lightbox');
    if (lb && !lb.hidden) {
      var newItems = editSceneItems(state.editChainId || snapshot.chainId);
      if (!newItems.length) {
        closeLightbox();
      } else {
        var newIdx = 0;
        for (var i = 0; i < newItems.length; i += 1) {
          if (newItems[i].itemId === itemId) { newIdx = i; break; }
        }
        state.lightboxItems = newItems;
        state.lightboxIndex = newIdx;
        renderLightbox();
      }
    }
    saveEditRecent();
    renderEditRecent();
    renderEditResult();
    showToast('↩️ 삭제를 취소했어요 — 장면을 되돌렸어요.', 3200);
  }

  function renderEditSteps(chainId, activeId, originalView) {
    var wrap = $('edit-steps-wrap');
    var host = $('edit-steps');
    if (!wrap || !host) return;
    host.textContent = '';
    var chain = chainId ? editChainItems(chainId) : [];
    var anchorUrl = editChainAnchorUrl(chainId);
    if (anchorUrl) {
      var origActive = !!originalView;
      var orig = el('button', 'step-item step-original' + (origActive ? ' is-active' : ''));
      orig.type = 'button';
      orig.setAttribute('role', 'option');
      orig.setAttribute('aria-selected', origActive ? 'true' : 'false');
      orig.title = '1번 원본 사진 보기 · 여기서 다시 수정하기';
      var oimg = el('img', 'step-thumb');
      oimg.src = anchorUrl;
      oimg.alt = '1번 원본 사진';
      orig.appendChild(oimg);
      orig.appendChild(el('span', 'step-name', '원본(1번)'));
      if (!origActive) {
        orig.addEventListener('click', function () { selectEditOriginal(chainId); });
      } else {
        orig.addEventListener('click', function () { openEditLightboxFor(anchorUrl); });
      }
      host.appendChild(orig);
    }

    chain.forEach(function (ci, idx) {
      var r = state.editResults[ci.id];
      var stepNo = ci.stepIndex || (idx + 1);
      var active = !originalView && ci.id === activeId;
      var stepWrap = el('div', 'step-item step-with-del' + (active ? ' is-active' : '') + (r ? '' : ' is-missing'));
      stepWrap.setAttribute('role', 'option');
      stepWrap.setAttribute('aria-selected', active ? 'true' : 'false');

      var btn = el('button', 'step-open');
      btn.type = 'button';
      btn.title = stepNo + '차 수정 · ' + truncate(ci.prompt || '', 80) + (r ? '' : ' (이미지 미보관)');
      btn.setAttribute('aria-label', stepNo + '차 수정 결과 보기 · ' + truncate(ci.prompt || '', 80));
      if (r) {
        var img = el('img', 'step-thumb');
        img.src = r.afterUrl;
        img.alt = stepNo + '차 수정 결과';
        btn.appendChild(img);
      } else {
        btn.appendChild(el('span', 'step-thumb step-thumb-empty', '🗂'));
      }
      btn.appendChild(el('span', 'step-name', stepNo + '차'));
      if (!r) {
        btn.disabled = true;
      } else if (!active) {
        btn.addEventListener('click', function () {
          state.editPending = null;
          state.editOriginalView = false;
          state.editActiveId = ci.id;
          state.editChainId = ci.chainId || state.editChainId;
          var errEl = $('edit-followup-error'); if (errEl) errEl.hidden = true;
          renderEditRecent();
          renderEditResult();
          var card = $('edit-result-card');
          if (card) card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        });
      } else {
        // 지금 보고 있는 단계를 한 번 더 누르면 바로 크게 보기(라이트박스)
        btn.addEventListener('click', function () { openEditLightboxFor(r.afterUrl); });
      }
      stepWrap.appendChild(btn);

      if (r) {
        // 🗑 수정 결과 장면 바로 삭제 (원본 1번에는 두지 않는다)
        var delBtn = el('button', 'step-del', '✕');
        delBtn.type = 'button';
        delBtn.title = stepNo + '차 수정 장면 삭제';
        delBtn.setAttribute('aria-label', stepNo + '차 수정 장면 삭제');
        delBtn.addEventListener('click', function (e) {
          e.stopPropagation();
          deleteEditScene(ci.id);
        });
        stepWrap.appendChild(delBtn);
      }
      host.appendChild(stepWrap);
    });

    wrap.hidden = host.children.length === 0;
  }

  function renderEditHistory(chainId, activeId, originalView) {
    var wrap = $('edit-history-wrap');
    var host = $('edit-history');
    if (!wrap || !host) return;
    host.textContent = '';
    var chain = chainId ? editChainItems(chainId) : [];
    if (!chain.length) { wrap.hidden = true; return; }
    wrap.hidden = false;
    var chainInfo = chainId ? state.editChains[chainId] : null;

    var origLi = el('li', 'edit-history-item');
    var origBtn = el('button', 'edit-history-btn' + (originalView ? ' is-active' : ''));
    origBtn.type = 'button';
    origBtn.disabled = !(chainInfo && chainInfo.anchorUrl);
    origBtn.appendChild(el('span', 'edit-history-step', '원본(1번)'));
    var oname = (chainInfo && chainInfo.anchorName) ? (' · ' + chainInfo.anchorName) : '';
    origBtn.appendChild(el('span', 'edit-history-prompt', '처음 올린 1번 사진 — 모든 수정의 바탕' + oname));
    origBtn.appendChild(el('span', 'edit-history-meta', '기준'));
    if (chainInfo && chainInfo.anchorUrl && !originalView) {
      origBtn.addEventListener('click', function () { selectEditOriginal(chainId); });
    }
    origLi.appendChild(origBtn);
    host.appendChild(origLi);

    chain.forEach(function (ci, idx) {
      var stepNo = ci.stepIndex || (idx + 1);
      var r = state.editResults[ci.id];
      var active = !originalView && ci.id === activeId;
      var li = el('li', 'edit-history-item');
      var btn = el('button', 'edit-history-btn' + (active ? ' is-active' : ''));
      btn.type = 'button';
      if (!r) btn.disabled = true;
      btn.title = '누적 수정 이력 · ' + stepNo + '차: ' + (ci.prompt || '');
      btn.appendChild(el('span', 'edit-history-step', stepNo + '차'));
      var noteParts = [];
      if (ci.anchorUsed) noteParts.push('🧷 원본 기준 참조');
      if (ci.preserve === false) noteParts.push('바탕 유지 OFF');
      btn.appendChild(el('span', 'edit-history-prompt', '“' + (ci.prompt || '') + '”' + (noteParts.length ? ' · ' + noteParts.join(' · ') : '')));
      var meta = fmtDateTime(ci.createdAt);
      if (ci.costUsd !== null && ci.costUsd !== undefined) meta += ' · ' + money3(ci.costUsd);
      btn.appendChild(el('span', 'edit-history-meta', meta));
      if (r && !active) {
        btn.addEventListener('click', function () {
          state.editPending = null;
          state.editOriginalView = false;
          state.editActiveId = ci.id;
          state.editChainId = ci.chainId || state.editChainId;
          var errEl = $('edit-followup-error'); if (errEl) errEl.hidden = true;
          renderEditRecent();
          renderEditResult();
        });
      }
      li.appendChild(btn);
      host.appendChild(li);
    });
  }

  // 사진 수정 결과를 처음 공통 성공 처리 (첫 수정·계속 수정·원본에서 다시 수정 모두 여기로)
  function completeEditSuccess(opts) {
    if (state.toastUndo) hideToast(); // 삭제 직후 새 수정이 끝나면 이전 ‘실행 취소’는 의미가 없으니 닫는다
    var prompt = opts.prompt;
    var model = opts.model;
    var inputUrls = opts.inputUrls || [];
    var res = opts.res;
    var parentItem = opts.parentItem || null;
    var mimeType = 'image/jpeg';
    var after = null;
    if (res && typeof res.b64_json === 'string' && res.b64_json) {
      mimeType = (res.mime_type && /^image\//i.test(res.mime_type)) ? res.mime_type : 'image/jpeg';
      after = 'data:' + mimeType + ';base64,' + res.b64_json;
    } else if (res && safeUrl(res.image_url)) {
      after = safeUrl(res.image_url);
    }
    if (!after) {
      showEditFailure('서버 응답에 편집된 이미지가 없어요.');
      return false;
    }
    var now = new Date().toISOString();
    var stepIndex = parentItem ? ((parentItem.stepIndex || 0) + 1) : 1;
    var chainId = (parentItem && parentItem.chainId) ? parentItem.chainId : genId('gc');
    var anchorUsed = !!opts.anchorUsed;
    var totalInputs = (typeof opts.inputCount === 'number') ? opts.inputCount : (inputUrls.length + (anchorUsed ? 1 : 0));

    // 체인 기준(1번 원본) 이미지 — 첫 수정이면 지금 올린 1번 사진, 연속 수정이면 이미 있던 기준을 그대로 둔다
    var chain = state.editChains[chainId];
    if (!chain) {
      chain = {
        id: chainId,
        anchorUrl: (opts.anchorUrl && anchorUsed) ? opts.anchorUrl : (inputUrls.length ? inputUrls[0] : null),
        anchorName: opts.anchorName || '',
        anchorWidth: opts.anchorWidth || null,
        anchorHeight: opts.anchorHeight || null,
        blobUrl: null
      };
      state.editChains[chainId] = chain;
    } else {
      if (opts.anchorName && !chain.anchorName) chain.anchorName = opts.anchorName;
      if (opts.anchorWidth && !chain.anchorWidth) chain.anchorWidth = opts.anchorWidth;
      if (opts.anchorHeight && !chain.anchorHeight) chain.anchorHeight = opts.anchorHeight;
    }

    var item = {
      id: genId('ge'),
      prompt: prompt,
      model: res.model || model,
      inputCount: totalInputs,
      anchorUsed: anchorUsed,
      preserve: (res && typeof res.preserve === 'boolean') ? res.preserve : !!opts.preserve,
      revisedPrompt: res.revised_prompt || null,
      costUsd: (typeof res.cost_usd === 'number') ? res.cost_usd : null,
      width: null,
      height: null,
      createdAt: now,
      chainId: chainId,
      stepIndex: stepIndex,
      parentId: (parentItem && parentItem.id) ? parentItem.id : null
    };
    state.editResults[item.id] = {
      beforeUrl: inputUrls.length ? inputUrls[0] : null,
      afterUrl: after,
      mimeType: mimeType,
      ext: mimeType === 'image/png' ? '.png' : (mimeType === 'image/webp' ? '.webp' : '.jpg'),
      blobUrl: null
    };
    state.editPending = null;
    state.editActiveId = item.id;
    state.editChainId = chainId;
    state.editOriginalView = false;
    // 같은 체인에서 되돌아간 단계(또는 원본)에서 다시 고쳤으면 그 뒤 단계들은 새 결과로 바뀐다(가지 정리)
    if (parentItem) {
      for (var i = state.editRecent.length - 1; i >= 0; i -= 1) {
        var it = state.editRecent[i];
        if (it.chainId === chainId && (it.stepIndex || 1) >= stepIndex) {
          state.editRecent.splice(i, 1);
          revokeEditResult(it.id);
        }
      }
    }
    state.editRecent.unshift(item);
    if (state.editRecent.length > EDIT_RECENT_MAX) {
      var dropped = state.editRecent.splice(EDIT_RECENT_MAX);
      dropped.forEach(function (d) { revokeEditResult(d.id); });
    }
    saveEditRecent();
    if (opts.clearField) opts.clearField.value = '';
    if (opts.countFn) opts.countFn();
    updateEditPromptCount();
    updateEditCost();
    renderEditRecent();
    renderEditResult();
    var card = $('edit-result-card');
    if (card && opts.scroll !== false) card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    showToast(parentItem
      ? (stepIndex === 1
        ? '원본(1번)에서 다시 수정했어요 — 새 1차 결과가 생겼어요. 1번 원본은 그대로 남아 있어요.'
        : '수정본을 ' + stepIndex + '차로 이어 붙였어요. 1번 원본은 그대로 남아 있어요 — 마음에 들 때까지 계속 고칠 수 있어요.')
      : '사진 수정이 끝났어요. 1번 사진은 바탕으로 그대로 남아 있어요 — 아래 🔁 이 결과 계속 수정으로 이어서 더 고칠 수 있어요.', 4600);
    probeImageSize(after, function (w, h) {
      if (!w || !h) return;
      var cur = currentEditItem();
      if (!cur || cur.id !== item.id) return;
      cur.width = w;
      cur.height = h;
      saveEditRecent();
      renderEditRecent();
      renderEditResult();
    });
    return true;
  }

  function submitEditFollowup() {
    if (state.editSubmitting) return;
    var originalView = !!state.editOriginalView;
    var item = (!originalView && state.editActiveId) ? currentEditItem() : null;
    var result = item ? state.editResults[item.id] : null;
    var promptEl = $('edit-followup-prompt');
    var prompt = String(promptEl.value || '').trim();
    var errEl = $('edit-followup-error');
    errEl.hidden = true;
    if (!originalView && (!item || !result)) return;

    var chainId = originalView ? state.editChainId : (item.chainId || state.editChainId);
    var chain = chainId ? state.editChains[chainId] : null;
    if (chainId && !chain && item) chain = editChainOfItem(item);
    var anchorUrl = chain && chain.anchorUrl ? chain.anchorUrl : null;
    var baseUrl = originalView ? anchorUrl : result.afterUrl;
    if (!baseUrl) return;

    if (!prompt) {
      errEl.textContent = '어떻게 수정할지 글로 적어 주세요.';
      errEl.hidden = false;
      promptEl.focus();
      return;
    }
    if (!relayBaseUrl() || !state.session) {
      errEl.textContent = '로그인 정보나 서버 주소가 없어요. 다시 로그인해 주세요.';
      errEl.hidden = false;
      return;
    }

    var parentItem = originalView
      ? { id: null, chainId: chainId, stepIndex: 0 }
      : { id: item.id, chainId: chainId, stepIndex: item.stepIndex || 1 };
    var model = state.editModel;
    var useAnchor = !originalView && state.editAnchor && !!anchorUrl;

    function send(baseDataUrl, anchorDataUrl) {
      state.editSubmitting = true;
      var mainBtn = $('edit-btn');
      if (mainBtn) mainBtn.disabled = true;
      updateEditFollowupCost();

      var payload = {
        prompt: prompt,
        model: model,
        image_data_urls: [baseDataUrl],
        preserve: !!state.editPreserve
      };
      if (anchorDataUrl) payload.anchor_data_url = anchorDataUrl;

      api('POST', '/api/grok-image/edit', payload).then(function (res) {
        state.editSubmitting = false;
        if (mainBtn) mainBtn.disabled = false;
        var ok = completeEditSuccess({
          prompt: prompt,
          model: model,
          inputUrls: [baseDataUrl],
          anchorUrl: anchorDataUrl || anchorUrl || null,
          anchorUsed: !!anchorDataUrl,
          inputCount: anchorDataUrl ? 2 : 1,
          preserve: !!state.editPreserve,
          res: res,
          parentItem: parentItem,
          clearField: promptEl,
          countFn: updateEditFollowupCount,
          scroll: true
        });
        if (!ok) {
          updateEditCost();
          updateEditFollowupCost();
          errEl.textContent = '서버 응답에 편집된 이미지가 없어요.';
          errEl.hidden = false;
        }
      }, function (err2) {
        state.editSubmitting = false;
        if (mainBtn) mainBtn.disabled = false;
        updateEditCost();
        updateEditFollowupCost();
        if (err2 && err2.status === 401) { handleUnauthorized(); return; }
        var text = (err2 && err2.detail) ? err2.detail : ((err2 && err2.message) || '요청을 보내지 못했어요.');
        if (err2 && err2.status === 403) text = '이 계정으로는 사용할 수 없어요.';
        errEl.textContent = text;
        errEl.hidden = false;
      });
    }

    imageUrlToDataUrl(baseUrl, function (err, dataUrl) {
      if (err) { errEl.textContent = err; errEl.hidden = false; return; }
      if (!useAnchor) { send(dataUrl, null); return; }
      imageUrlToDataUrl(anchorUrl, function (errA, anchorDataUrl) {
        if (errA || !anchorDataUrl) {
          // 기준 사진을 읽지 못하면 직전 결과 1장만이라도 보낸다
          showToast('원본 기준 사진을 함께 보내지 못해 직전 결과 1장만으로 수정해요.', 4200);
          send(dataUrl, null);
          return;
        }
        send(dataUrl, anchorDataUrl);
      });
    });
  }

  // ────────────────────────────────────────────────────── 이미지 크게 보기 (라이트박스)
  function editSceneItems(chainId) {
    var items = [];
    var chainInfo = chainId ? state.editChains[chainId] : null;
    var anchorUrl = editChainAnchorUrl(chainId);
    var chain = chainId ? editChainItems(chainId) : [];
    var oname = (chainInfo && chainInfo.anchorName) ? (' · ' + chainInfo.anchorName) : '';
    if (anchorUrl) items.push({ url: anchorUrl, label: '원본(1번) — 모든 수정의 바탕' + oname, isOriginal: true, chainId: chainId });
    chain.forEach(function (ci, idx) {
      var r = state.editResults[ci.id];
      if (!r || !r.afterUrl) return;
      var stepNo = ci.stepIndex || (idx + 1);
      items.push({
        url: r.afterUrl,
        label: stepNo + '차 수정 · “' + truncate(ci.prompt || '', 90) + '”' + (ci.anchorUsed ? ' · 🧷 원본 기준 참조' : '') + (ci.preserve === false ? ' · 바탕 유지 OFF' : ''),
        itemId: ci.id,
        chainId: chainId,
        stepNo: stepNo,
        isOriginal: false
      });
    });
    return items;
  }

  function imageSceneItems(chain) {
    var items = [];
    if (!chain || !chain.steps) return items;
    chain.steps.forEach(function (st, idx) {
      if (!st || !st.imageUrl) return;
      items.push({
        url: st.imageUrl,
        label: (idx === 0 ? '원본 — 처음 만든 이미지' : idx + '차 수정') + ' · “' + truncate(st.prompt || '', 90) + '”'
      });
    });
    return items;
  }

  function renderLightbox() {
    var items = state.lightboxItems || [];
    if (!items.length) return;
    var idx = Math.max(0, Math.min(items.length - 1, state.lightboxIndex));
    state.lightboxIndex = idx;
    var cur = items[idx];
    var img = $('lightbox-img');
    if (img) { img.src = cur.url; img.alt = cur.label || '크게 보는 이미지'; }
    var cap = $('lightbox-caption');
    if (cap) cap.textContent = cur.label || '';
    var nav = $('lightbox-nav');
    if (nav) nav.hidden = items.length < 2;
    var pos = $('lightbox-pos');
    if (pos) pos.textContent = (idx + 1) + ' / ' + items.length;
    var prev = $('lightbox-prev');
    var next = $('lightbox-next');
    if (prev) prev.disabled = idx <= 0;
    if (next) next.disabled = idx >= items.length - 1;
    var del = $('lightbox-delete');
    if (del) del.hidden = !(cur && cur.itemId);
  }

  function openLightbox(items, index) {
    if (!items || !items.length) return;
    var idx = (typeof index === 'number' && index >= 0 && index < items.length) ? index : 0;
    state.lightboxItems = items;
    state.lightboxIndex = idx;
    var box = $('lightbox');
    if (!box) return;
    box.hidden = false;
    document.body.classList.add('lightbox-open');
    renderLightbox();
    var closeBtn = $('lightbox-close');
    if (closeBtn) { try { closeBtn.focus(); } catch (e) { /* noop */ } }
  }

  function closeLightbox() {
    var box = $('lightbox');
    if (!box || box.hidden) return;
    box.hidden = true;
    document.body.classList.remove('lightbox-open');
    var img = $('lightbox-img');
    if (img) img.removeAttribute('src');
  }

  function stepLightbox(dir) {
    var items = state.lightboxItems || [];
    if (items.length < 2) return;
    var idx = state.lightboxIndex + dir;
    if (idx < 0 || idx >= items.length) return;
    state.lightboxIndex = idx;
    renderLightbox();
  }

  function openEditLightboxFor(url) {
    var items = editSceneItems(state.editChainId);
    if (!items.length) return;
    var idx = 0;
    for (var i = 0; i < items.length; i += 1) { if (items[i].url === url) { idx = i; break; } }
    openLightbox(items, idx);
  }

  function openImageLightboxFor(url) {
    var items = imageSceneItems(currentImageChain());
    if (!items.length) return;
    var idx = 0;
    for (var i = 0; i < items.length; i += 1) { if (items[i].url === url) { idx = i; break; } }
    openLightbox(items, idx);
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

  function readSavedMode() {
    try {
      var v = sessionStorage.getItem(MODE_KEY);
      if (v === 'edit' || v === 'video' || v === 'image') return v;
      return 'image';   // 첫 화면은 ✨ 이미지 만들기
    } catch (err) { return 'image'; }
  }

  function setMode(mode) {
    var next = (mode === 'edit' || mode === 'video') ? mode : 'image';
    state.mode = next;
    var panels = { image: $('image-panel'), edit: $('edit-panel'), video: $('video-panel') };
    var tabs = { image: $('tab-image'), edit: $('tab-edit'), video: $('tab-video') };
    Object.keys(panels).forEach(function (key) {
      if (panels[key]) panels[key].hidden = key !== next;
      if (tabs[key]) {
        tabs[key].classList.toggle('is-active', key === next);
        tabs[key].setAttribute('aria-selected', key === next ? 'true' : 'false');
      }
    });
    try { sessionStorage.setItem(MODE_KEY, next); } catch (err) { /* noop */ }
  }

  function enterApp() {
    $('gate').hidden = true;
    $('app').hidden = false;
    var me = $('me');
    if (me) me.textContent = state.session && state.session.email ? state.session.email : '';
    state.recent = loadRecent();
    if (state.recent.length && !state.activeId) state.activeId = state.recent[0].id;
    state.editRecent = loadEditRecent();
    loadEditPrefs();
    syncEditToggles();
    renderModelList();
    syncPills();
    renderPhoto();
    updateCost();
    updatePromptCount();
    renderRecent();
    renderStatusCard();
    resumePendingPolls();
    state.imageRecent = loadImageRecent();
    renderImageModelList();
    syncImagePills();
    updateImageCost();
    updateImagePromptCount();
    updateImageFollowupCount();
    renderImageRecent();
    renderImageResult();
    renderEditModelList();
    renderEditPhotos();
    updateEditCost();
    updateEditPromptCount();
    updateEditFollowupCount();
    updateEditFollowupCost();
    renderEditRecent();
    renderEditResult();
    setMode(readSavedMode());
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
    state.editSubmitting = false;
    state.editPending = null;
    state.extendFor = null;
    state.extending = false;
    Object.keys(state.editResults).forEach(function (id) { revokeEditResult(id); });
    Object.keys(state.editChains).forEach(function (cid) {
      var ch = state.editChains[cid];
      if (ch && ch.blobUrl) { try { URL.revokeObjectURL(ch.blobUrl); } catch (err) { /* noop */ } }
    });
    state.editChains = {};
    state.editChainId = null;
    state.editOriginalView = false;
    clearEditPhotos();
    closeLightbox();
    if ($('edit-btn')) $('edit-btn').disabled = false;
    if ($('edit-followup-btn')) $('edit-followup-btn').disabled = false;
    state.imageSubmitting = false;
    state.imagePending = null;
    state.imageFollowupSubmitting = false;
    Object.keys(state.imageChains).forEach(function (cid) { revokeImageChain(cid); });
    state.imageChains = {};
    state.imageActiveChainId = null;
    if ($('image-btn')) $('image-btn').disabled = false;
    renderImageRecent();
    renderImageResult();
    updateImageCost();
    updateEditFollowupCost();
    renderEditRecent();
    renderEditResult();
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
    var undoBtn = $('toast-undo');
    if (undoBtn) undoBtn.hidden = true;
    state.toastUndo = null;
    $('toast-text').textContent = text;
    $('toast').hidden = false;
    window.clearTimeout(state.toastTimer);
    state.toastTimer = window.setTimeout(hideToast, ms || 3200);
  }

  // 5초 동안 ‘실행 취소’ 버튼을 눌러 되돌릴 수 있는 토스트 (수정 장면 삭제 등)
  function showUndoToast(text, onUndo, ms) {
    $('toast-text').textContent = text;
    var undoBtn = $('toast-undo');
    if (undoBtn) {
      undoBtn.hidden = false;
      undoBtn.disabled = false;
      undoBtn.textContent = '실행 취소';
    }
    state.toastUndo = (typeof onUndo === 'function') ? onUndo : null;
    $('toast').hidden = false;
    window.clearTimeout(state.toastTimer);
    state.toastTimer = window.setTimeout(hideToast, ms || 5000);
  }

  function hideToast() {
    window.clearTimeout(state.toastTimer);
    state.toastUndo = null;
    var undoBtn = $('toast-undo');
    if (undoBtn) undoBtn.hidden = true;
    var t = $('toast');
    if (t) t.hidden = true;
  }

  // ───────────────────────────────────────────────────────── 사진 칸 연결
  function bindPhotoSlot(slot) {
    var isEdit = slot === 'edit';
    var prefix = isEdit ? 'edit-photo' : 'photo';
    var input = $(prefix + '-input');
    var drop = $(prefix + '-drop');

    function openPicker() {
      if (!input) return;
      if (isEdit && state.editPhotos.length >= EDIT_MAX_PHOTOS) {
        showToast('사진은 최대 ' + EDIT_MAX_PHOTOS + '장까지 넣을 수 있어요.');
        return;
      }
      input.click();
    }

    if (input) {
      input.addEventListener('change', function () {
        var files = Array.prototype.slice.call(input.files || []);
        input.value = '';
        if (!files.length) return;
        if (isEdit) addEditPhotos(files);
        else readPhotoFile(files[0]);
      });
    }
    if (drop) {
      drop.addEventListener('click', function (e) {
        // input.click() 이벤트가 버블링돼 다시 호출되는 것을 막는다
        if (e.target === input) return;
        // 썸네일 안의 버튼(삭제·순서 이동·원본으로)은 각자 처리한다
        if (e.target && e.target.closest && e.target.closest('button')) return;
        openPicker();
      });
      drop.addEventListener('keydown', function (e) {
        if (e.target !== drop) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          openPicker();
        }
      });
      drop.addEventListener('dragenter', function (e) {
        e.preventDefault();
        state.dragDepth[slot] += 1;
        drop.classList.add('is-dragover');
      });
      drop.addEventListener('dragover', function (e) {
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
        drop.classList.add('is-dragover');
      });
      drop.addEventListener('dragleave', function () {
        state.dragDepth[slot] = Math.max(0, state.dragDepth[slot] - 1);
        if (state.dragDepth[slot] === 0) drop.classList.remove('is-dragover');
      });
      drop.addEventListener('drop', function (e) {
        e.preventDefault();
        state.dragDepth[slot] = 0;
        drop.classList.remove('is-dragover');
        var files = Array.prototype.slice.call((e.dataTransfer && e.dataTransfer.files) || []);
        if (!files.length) return;
        if (isEdit) addEditPhotos(files);
        else readPhotoFile(files[0]);
      });
    }
  }

  // ───────────────────────────────────────────────────────── 이벤트 연결
  function bindEvents() {
    $('gen-form').addEventListener('submit', submitGenerate);
    $('prompt').addEventListener('input', updatePromptCount);

    bindPhotoSlot('video');
    bindPhotoSlot('edit');

    var editPhotoAdd = $('edit-photo-add');
    if (editPhotoAdd) {
      editPhotoAdd.addEventListener('click', function () {
        var input = $('edit-photo-input');
        if (input && state.editPhotos.length < EDIT_MAX_PHOTOS) input.click();
      });
    }

    var photoRemove = $('photo-remove');
    if (photoRemove) {
      photoRemove.addEventListener('click', function (e) {
        e.stopPropagation();
        clearPhoto();
        showToast('사진 첨부를 해제했어요.');
        var drop = $('photo-drop');
        if (drop) drop.focus();
      });
    }
    // 사진을 카드 밖에 떨어뜨렸을 때 브라우저가 이미지 파일을 열어 버리지 않게 막는다
    document.addEventListener('dragover', function (e) {
      if (e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types || [], 'Files') >= 0) {
        e.preventDefault();
      }
    });
    document.addEventListener('drop', function (e) {
      // 사진 칸 안에서 이미 처리한 드롭은 여기까지 오지 않는다
      if (e.defaultPrevented) return;
      if (e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types || [], 'Files') >= 0) {
        e.preventDefault();
        showToast(state.mode === 'edit'
          ? '사진은 위의 “사진 올리기” 칸에 끌어다 놓아 주세요.'
          : (state.mode === 'image'
            ? '사진은 🖼️ 사진 수정 탭의 “사진 올리기” 칸에 끌어다 놓아 주세요.'
            : '사진은 위의 “사진 첨부” 칸에 끌어다 놓아 주세요.'));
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

    // 영상 이어서 연장
    Array.prototype.forEach.call(document.querySelectorAll('#extend-duration-pills .pill'), function (p) {
      p.addEventListener('click', function () {
        state.extendDuration = Number(p.getAttribute('data-extend-duration')) || EXTEND_DEFAULT_DURATION;
        var item = state.activeId ? findItem(state.activeId) : null;
        if (item) renderExtendPanel(item);
      });
    });
    $('extend-btn').addEventListener('click', submitExtend);
    $('extend-prompt').addEventListener('input', function () {
      $('extend-prompt-count').textContent = String($('extend-prompt').value || '').length + ' / 2000';
    });

    // 모드 전환 (이미지 만들기 ↔ 사진 수정 ↔ 영상 만들기)
    $('tab-image').addEventListener('click', function () { setMode('image'); });
    $('tab-edit').addEventListener('click', function () { setMode('edit'); });
    $('tab-video').addEventListener('click', function () { setMode('video'); });

    // 이미지 만들기
    $('image-form').addEventListener('submit', submitImageGenerate);
    $('image-prompt').addEventListener('input', updateImagePromptCount);
    $('image-followup-prompt').addEventListener('input', updateImageFollowupCount);
    $('image-followup-btn').addEventListener('click', submitImageFollowup);
    $('image-to-edit').addEventListener('click', sendImageToEdit);
    $('image-to-video').addEventListener('click', sendImageToVideo);
    Array.prototype.forEach.call(document.querySelectorAll('#image-aspect-pills .pill'), function (p) {
      p.addEventListener('click', function () {
        state.imageAspect = p.getAttribute('data-image-aspect') || '1:1';
        syncImagePills();
        updateImageCost();
      });
    });

    // 사진 수정
    $('edit-form').addEventListener('submit', submitEdit);
    $('edit-prompt').addEventListener('input', updateEditPromptCount);
    $('edit-to-video').addEventListener('click', sendEditToVideo);
    $('edit-followup-prompt').addEventListener('input', updateEditFollowupCount);
    $('edit-followup-btn').addEventListener('click', submitEditFollowup);

    // 🔒 1번 사진 바탕 유지 (기본 ON) 토글
    var preserveToggle = $('edit-preserve-toggle');
    if (preserveToggle) {
      preserveToggle.addEventListener('change', function () {
        state.editPreserve = !!preserveToggle.checked;
        saveEditPrefs();
        syncEditToggles();
        updateEditCost();
        updateEditFollowupCost();
        updateImageFollowupCost();
        showToast(state.editPreserve
          ? '🔒 1번 사진 바탕 유지 ON — 시킨 부분만 바뀌고 나머지는 그대로예요.'
          : '바탕 유지 OFF — 입력한 지시문만 그대로 보내요.', 3200);
      });
    }
    // 🧷 원본 기준 함께 참조 토글 (사진 수정 · 이미지 만들기 공통 설정)
    Array.prototype.forEach.call(document.querySelectorAll('#edit-anchor-toggle, #image-anchor-toggle'), function (toggle) {
      toggle.addEventListener('change', function () {
        state.editAnchor = !!toggle.checked;
        saveEditPrefs();
        syncEditToggles();
        updateEditFollowupCost();
        updateImageFollowupCost();
        showToast(state.editAnchor
          ? '🧷 원본 기준 함께 참조 ON — 1번 원본도 기준으로 함께 보내요.'
          : '원본 기준 참조 OFF — 직전 결과 1장만 보내요.', 3200);
      });
    });
    // 🔍 이미지 클릭 → 크게 보기(라이트박스) · 단계 장면을 넘겨 보며 비교
    [['edit-before-img', openEditLightboxFor], ['edit-after-img', openEditLightboxFor], ['edit-original-img', openEditLightboxFor], ['image-result-img', openImageLightboxFor]].forEach(function (pair) {
      var node = $(pair[0]);
      if (!node) return;
      node.addEventListener('click', function () {
        var u = node.getAttribute('src');
        if (u) pair[1](u);
      });
    });
    // 🗑 수정 장면 바로 삭제 — 메인 미리보기 · 라이트박스 · 토스트 ‘실행 취소’
    var sceneDelBtn = $('edit-scene-delete');
    if (sceneDelBtn) sceneDelBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      if (state.editActiveId && !state.editOriginalView) deleteEditScene(state.editActiveId);
    });
    var lbDelete = $('lightbox-delete');
    if (lbDelete) lbDelete.addEventListener('click', function (e) {
      e.stopPropagation();
      var items = state.lightboxItems || [];
      var cur = items[state.lightboxIndex];
      if (!cur || !cur.itemId) return;
      deleteEditScene(cur.itemId, { fromLightbox: true, lightboxIndex: state.lightboxIndex });
    });
    var toastUndo = $('toast-undo');
    if (toastUndo) toastUndo.addEventListener('click', function (e) {
      e.stopPropagation();
      var fn = state.toastUndo;
      hideToast();
      if (fn) fn();
    });
    var lbBox = $('lightbox');
    if (lbBox) {
      lbBox.addEventListener('click', function (e) {
        if (e.target === lbBox) closeLightbox(); // 배경 클릭으로 닫기
      });
    }
    var lbClose = $('lightbox-close');
    if (lbClose) lbClose.addEventListener('click', function (e) { e.stopPropagation(); closeLightbox(); });
    var lbPrev = $('lightbox-prev');
    if (lbPrev) lbPrev.addEventListener('click', function (e) { e.stopPropagation(); stepLightbox(-1); });
    var lbNext = $('lightbox-next');
    if (lbNext) lbNext.addEventListener('click', function (e) { e.stopPropagation(); stepLightbox(1); });
    document.addEventListener('keydown', function (e) {
      var box = $('lightbox');
      if (!box || box.hidden) return;
      if (e.key === 'Escape') { e.preventDefault(); closeLightbox(); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); stepLightbox(-1); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); stepLightbox(1); }
    });

    // 명령 예시 칩: 누르면 입력칸에 채워 준다
    Array.prototype.forEach.call(document.querySelectorAll('.example-chip[data-edit-example]'), function (chip) {
      chip.addEventListener('click', function () {
        var field = $('edit-prompt');
        if (!field) return;
        field.value = chip.getAttribute('data-edit-example') || '';
        updateEditPromptCount();
        field.focus();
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
