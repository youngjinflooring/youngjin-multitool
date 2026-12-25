/**
 * 영진플로링 멀티툴 PWA Auth Gate & google.script.run HTTP 어댑터 (고속 부트 최적화)
 * - 유효한 30일 세션 + 캐시 메타가 있으면 <head> 단계에서 즉시 schedule-cache-scope를 복원해
 *   기존 일정이 0.05초 만에 표시되고, 최신 일정 조회가 직렬 대기 없이 즉시 실행됩니다.
 * - 허용 목록에서 제외되거나 토큰이 만료되면 첫 API 응답에서 즉시 차단하고 로그인 창을 띄웁니다.
 */
(function () {
  const cfg = window.YOUNGJIN_PWA_CONFIG || {};
  const API_URL = String(cfg.API_URL || '').trim();
  const CLIENT_ID = String(cfg.GOOGLE_CLIENT_ID || '').trim();
  const PERSIST_KEY = 'youngjin-pwa-session-v1';
  const META_KEY = 'youngjin-pwa-meta-v1';
  const LEGACY_KEY = 'youngjin-pwa-id-token-v1';
  const SLIDE_REFRESH_MS = 12 * 60 * 60 * 1000; // 12시간마다 백그라운드 30일 연장

  let sessionToken = '';
  let sessionUser = null;
  let deferredBootCalls = [];
  let appBooted = false;
  let sessionEnded = false;
  let ephemeralSession = false;

  const getStore = () => (ephemeralSession && typeof sessionStorage !== 'undefined' ? sessionStorage : localStorage);

  const AuthStorage = {
    clearPrivateCache() {
      try {
        globalThis._yjSummaryCache?.clear?.();
        const keys = Object.keys(localStorage).filter(
          (key) =>
            key.startsWith('youngjin-schedules-v1:') ||
            /^youngjin-(workers|product-prices|price-favs|checklist-draft|repair-draft|visit-draft)-v[0-9]+$/.test(
              key,
            ),
        );
        for (const key of keys) localStorage.removeItem(key);
        sessionStorage?.removeItem?.('youngjin-memo-draft-v1');
      } catch (e) {}
    },
    parseSessionExp(token) {
      try {
        const part = String(token || '').split('.')[0];
        if (!part) return 0;
        const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
        const pad = b64.length % 4 ? '='.repeat(4 - (b64.length % 4)) : '';
        const bytes = Uint8Array.from(atob(b64 + pad), (c) => c.charCodeAt(0));
        const json = JSON.parse(new TextDecoder().decode(bytes));
        return Number(json.exp || 0);
      } catch (e) {
        return 0;
      }
    },
    isSessionFresh(token) {
      return !!token && this.parseSessionExp(token) > Date.now() / 1000 + 60;
    },
    readSavedMeta() {
      try {
        let raw = '';
        try {
          raw = (typeof sessionStorage !== 'undefined' && sessionStorage.getItem?.(META_KEY)) || '';
        } catch (e) {}
        if (!raw) raw = localStorage.getItem(META_KEY);
        if (!raw) return null;
        const m = JSON.parse(raw);
        return m && typeof m.email === 'string' && typeof m.cacheScope === 'string' ? m : null;
      } catch (e) {
        return null;
      }
    },
    saveMeta(info) {
      try {
        getStore().setItem(
          META_KEY,
          JSON.stringify({
            email: info.email || '',
            name: info.name || '',
            cacheScope: info.cacheScope || '',
            sheetUrls: info.sheetUrls || null,
            verifiedAt: Date.now(),
          }),
        );
      } catch (e) {}
    },
  };
  const clearPrivateCache = () => AuthStorage.clearPrivateCache();
  const isSessionFresh = (token) => AuthStorage.isSessionFresh(token);
  const readSavedMeta = () => AuthStorage.readSavedMeta();
  const saveMeta = (info) => AuthStorage.saveMeta(info);

  function lockAndReload() {
    if (sessionEnded) return;
    sessionEnded = true;
    sessionToken = '';
    sessionUser = null;
    appBooted = false;
    deferredBootCalls = [];
    globalThis._yjSummaryCache?.clear?.();
    document.body?.classList.add('pwa-locked');
    document.querySelectorAll('dialog[open]').forEach(dialog => dialog.close());
    window.location.reload();
  }

  window.addEventListener('storage', event => {
    if (event.storageArea !== localStorage) return;
    if (event.key === null || (event.key === PERSIST_KEY && !event.newValue)) {
      lockAndReload();
    }
  });

  const ACTIONS = [
    'getWorkers',
    'loadSiteSchedules',
    'parseChecklistMemo',
    'createSiteChecklist',
    'updateSiteScheduleDates',
    'getProductPrices',
    'saveRepairSchedule',
    'completeRepairSchedule',
    'readRepairDetails',
  ];

  // ★ 고속 부트: <head> 파싱 단계에서 유효 세션을 즉시 활성화해 Measurements의 로컬 캐시 복원 + 즉시 fetch 허용
  (function fastBootFromStorage() {
    if (!API_URL || !CLIENT_ID) return;
    let saved = '';
    try {
      const ses = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem?.(PERSIST_KEY) : '';
      if (ses) {
        saved = ses;
        ephemeralSession = true;
      }
    } catch (e) {}
    if (!saved) {
      try {
        saved = localStorage.getItem(PERSIST_KEY) || '';
      } catch (e) {}
    }
    if (!isSessionFresh(saved)) {
      clearPrivateCache();
      return;
    }
    const meta = readSavedMeta();
    if (meta && meta.cacheScope) {
      sessionToken = saved;
      sessionUser = meta;
      appBooted = true;
      const scopeMeta = document.querySelector('meta[name="schedule-cache-scope"]');
      if (scopeMeta) scopeMeta.setAttribute('content', meta.cacheScope);
    }
  })();

  const READ_ONLY_ACTIONS = new Set([
    'getWorkers',
    'loadSiteSchedules',
    'getProductPrices',
    'verifySession',
    'readRepairDetails',
  ]);
  const LONG_ACTIONS = new Set(['createSiteChecklist', 'parseChecklistMemo', 'updateSiteScheduleDates']);
  const inflightReads = new Map();

  async function fetchWithTimeout(url, options, timeoutMs) {
    if (typeof AbortController !== 'function') return fetch(url, options);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  async function callApi(action, args, authOverride) {
    if (!authOverride && READ_ONLY_ACTIONS.has(action) && action !== 'verifySession') {
      const dedupeKey = action + ':' + JSON.stringify(args || []);
      const existing = inflightReads.get(dedupeKey);
      if (existing) return existing;
      const promise = executeCallApi(action, args, authOverride).finally(() => {
        if (inflightReads.get(dedupeKey) === promise) inflightReads.delete(dedupeKey);
      });
      inflightReads.set(dedupeKey, promise);
      return promise;
    }
    return executeCallApi(action, args, authOverride);
  }

  async function executeCallApi(action, args, authOverride) {
    if (sessionEnded) throw new Error('로그아웃된 세션입니다.');
    if (!API_URL) {
      throw new Error('config.js에 Apps Script API_URL이 설정되지 않았습니다.');
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      throw new Error('오프라인 상태입니다. 인터넷 연결을 확인한 뒤 다시 시도해주세요.');
    }
    const body = { action, args: args || [] };
    if (authOverride?.idToken) {
      body.idToken = authOverride.idToken;
    } else if (authOverride?.sessionToken) {
      body.sessionToken = authOverride.sessionToken;
    } else if (sessionToken) {
      body.sessionToken = sessionToken;
    } else {
      showAuthGate('회사 Google 계정으로 로그인해주세요.');
      throw new Error('로그인이 필요합니다.');
    }

    const timeoutMs = LONG_ACTIONS.has(action) ? 25000 : 15000;
    const maxAttempts = READ_ONLY_ACTIONS.has(action) ? 2 : 1;
    let response = null;
    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (sessionEnded) throw new Error('로그아웃된 세션입니다.');
      try {
        response = await fetchWithTimeout(
          API_URL,
          {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain;charset=utf-8' },
            redirect: 'follow',
            body: JSON.stringify(body),
          },
          timeoutMs,
        );
        if (response && response.ok === false && response.status >= 500 && attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, 800));
          continue;
        }
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (attempt < maxAttempts && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
          await new Promise((r) => setTimeout(r, 800));
          continue;
        }
      }
    }
    if (lastErr || !response) {
      if (lastErr?.name === 'AbortError') {
        throw new Error('서버 응답 시간이 초과되었습니다. 네트워크 상태를 확인하고 다시 시도해주세요.');
      }
      throw new Error('네트워크 연결이 불안정합니다. 잠시 후 다시 시도해주세요.');
    }
    if (response.ok === false) {
      throw new Error('서버 응답 오류(HTTP ' + response.status + ')가 발생했습니다. 잠시 후 다시 시도해주세요.');
    }
    const text = await response.text();
    if (sessionEnded) throw new Error('로그아웃된 세션입니다.');
    let payload;
    try {
      payload = JSON.parse(text);
    } catch (e) {
      throw new Error('서버 응답을 읽지 못했습니다. Apps Script API 배포 설정(액세스: 모든 사용자)을 확인해주세요.');
    }
    if (!payload || payload.ok !== true) {
      const code = payload?.code || '';
      const msg = payload?.error || '서버 요청이 실패했습니다.';
      if (body.sessionToken && body.sessionToken !== sessionToken) throw new Error(msg);
      if (code === 'AUTH_MISSING' || code === 'AUTH_EXPIRED' || code === 'FORBIDDEN') {
        clearSession();
        if (!sessionEnded) {
          showAuthGate(msg, true);
          initGoogleButton();
        }
      }
      throw new Error(msg);
    }
    return payload.data;
  }

  function clearSession() {
    const shouldReload = appBooted || !!sessionToken;
    sessionToken = '';
    sessionUser = null;
    appBooted = false;
    clearPrivateCache();
    try {
      localStorage.removeItem(PERSIST_KEY);
      localStorage.removeItem(META_KEY);
      sessionStorage.removeItem(PERSIST_KEY);
      sessionStorage.removeItem(META_KEY);
      sessionStorage.removeItem(LEGACY_KEY);
    } catch (e) {}
    updateAccountBadge();
    if (shouldReload) lockAndReload();
  }

  const SHEET_URL_RE = /^https:\/\/docs\.google\.com\/spreadsheets\/d\/[A-Za-z0-9_-]+(?:[/?#][^\s"'<>]*)?$/;
  function applySheetUrls(urls) {
    if (!urls) return;
    document.querySelectorAll('[data-sheet-link]').forEach((el) => {
      const key = el.getAttribute('data-sheet-link');
      const nextUrl = typeof urls[key] === 'string' ? urls[key].trim() : '';
      if (nextUrl && SHEET_URL_RE.test(nextUrl)) {
        el.setAttribute('href', nextUrl);
      }
    });
  }

  function updateAccountBadge() {
    const badge = document.getElementById('pwaUserBadge');
    const emailEl = document.getElementById('pwaUserEmail');
    if (!badge || !emailEl) return;
    if (sessionUser?.email) {
      emailEl.textContent = sessionUser.email;
      badge.classList.remove('hidden');
    } else {
      emailEl.textContent = '';
      badge.classList.add('hidden');
    }
  }

  function setAuthStatus(msg, isError) {
    const el = document.getElementById('pwaAuthStatus');
    if (!el) return;
    el.textContent = msg || '';
    el.classList.toggle('is-error', !!isError);
    el.classList.toggle('hidden', !msg);
  }

  function showAuthGate(msg, isError) {
    const gate = document.getElementById('pwaAuthGate');
    if (gate) gate.classList.remove('hidden');
    document.body?.classList.add('pwa-locked');
    setAuthStatus(msg, isError);
  }

  function hideAuthGate() {
    const gate = document.getElementById('pwaAuthGate');
    if (gate) gate.classList.add('hidden');
    document.body.classList.remove('pwa-locked');
    setAuthStatus('', false);
  }

  function finishBoot(info) {
    if (sessionEnded) return;
    const ephBox = document.getElementById('pwaEphemeralLogin');
    if (ephBox && ephBox.checked) ephemeralSession = true;
    if (info.sessionToken) {
      sessionToken = info.sessionToken;
      try {
        getStore().setItem(PERSIST_KEY, sessionToken);
        if (ephemeralSession) {
          localStorage.removeItem(PERSIST_KEY);
          localStorage.removeItem(META_KEY);
        }
      } catch (e) {}
    }
    sessionUser = info;
    saveMeta(info);
    if (info.cacheScope) {
      const meta = document.querySelector('meta[name="schedule-cache-scope"]');
      if (meta) meta.setAttribute('content', info.cacheScope);
    }
    applySheetUrls(info.sheetUrls);
    updateAccountBadge();
    hideAuthGate();

    if (!appBooted) {
      appBooted = true;
      const pending = deferredBootCalls.slice();
      deferredBootCalls = [];
      for (const fn of pending) fn();
    }
  }

  async function signInWithGoogle(credential) {
    setAuthStatus('회사 계정 권한을 확인하는 중…', false);
    try {
      const info = await callApi('verifySession', [], { idToken: credential });
      finishBoot(info);
    } catch (err) {
      clearSession();
      showAuthGate(err.message || '로그인 확인에 실패했습니다.', true);
      initGoogleButton();
    }
  }

  async function restorePersistentSession(savedToken) {
    sessionToken = savedToken;
    setAuthStatus('로그인 유지 확인 중…', false);
    try {
      const info = await callApi('verifySession', [], { sessionToken: savedToken });
      finishBoot(info);
    } catch (err) {
      if (sessionEnded) return;
      clearSession();
      showAuthGate(err.message || '다시 로그인해주세요.', true);
      initGoogleButton();
    }
  }

  let googleBtnAttempts = 0;
  const MAX_GOOGLE_BTN_ATTEMPTS = 30;

  function ensureGsiScript() {
    if (window.google?.accounts?.id) return;
    if (!document.head || document.querySelector?.('script[src*="accounts.google.com/gsi/client"]')) return;
    const s = document.createElement('script');
    s.src = 'https://accounts.google.com/gsi/client';
    s.async = true;
    s.defer = true;
    document.head.appendChild(s);
  }

  function initGoogleButton(resetAttempts) {
    if (resetAttempts) googleBtnAttempts = 0;
    const btnWrap = document.getElementById('pwaGoogleBtn');
    if (!btnWrap) return;
    if (!API_URL || !CLIENT_ID) {
      showAuthGate(
        '초기 설정이 필요합니다. config.js에 Apps Script API_URL과 GOOGLE_CLIENT_ID를 입력한 뒤 다시 열어주세요.',
        true,
      );
      return;
    }
    ensureGsiScript();
    if (!window.google?.accounts?.id) {
      googleBtnAttempts++;
      if (googleBtnAttempts <= MAX_GOOGLE_BTN_ATTEMPTS) {
        setTimeout(initGoogleButton, 150);
        return;
      }
      setAuthStatus('Google 로그인 모듈을 불러오지 못했습니다. 네트워크를 확인한 뒤 다시 시도해주세요.', true);
      btnWrap.innerHTML = '';
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'pwa-update-btn';
      retryBtn.textContent = '로그인 버튼 다시 불러오기';
      retryBtn.onclick = () => {
        setAuthStatus('Google 로그인 모듈을 다시 확인하는 중…', false);
        if (!document.querySelector('script[src*="accounts.google.com/gsi/client"]')) {
          const s = document.createElement('script');
          s.src = 'https://accounts.google.com/gsi/client';
          s.async = true;
          s.defer = true;
          document.head.appendChild(s);
        }
        initGoogleButton(true);
      };
      btnWrap.appendChild(retryBtn);
      return;
    }
    googleBtnAttempts = 0;
    window.google.accounts.id.initialize({
      client_id: CLIENT_ID,
      callback: (resp) => {
        if (resp?.credential) signInWithGoogle(resp.credential);
        else showAuthGate('Google 로그인 응답을 받지 못했습니다. 다시 시도해주세요.', true);
      },
      auto_select: false,
      cancel_on_tap_outside: true,
    });
    btnWrap.innerHTML = '';
    window.google.accounts.id.renderButton(btnWrap, {
      theme: document.documentElement.dataset.theme === 'dark' ? 'filled_black' : 'outline',
      size: 'large',
      shape: 'pill',
      text: 'signin_with',
      locale: 'ko',
      width: 280,
    });
  }

  // Expose google.script.run compatible bridge BEFORE Measurements/Prices/Index scripts run
  window.google = window.google || {};
  window.google.script = {
    get run() {
      let onOk = () => {};
      let onFail = () => {};
      const runner = {
        withSuccessHandler(fn) {
          onOk = typeof fn === 'function' ? fn : () => {};
          return runner;
        },
        withFailureHandler(fn) {
          onFail = typeof fn === 'function' ? fn : () => {};
          return runner;
        },
      };
      for (const action of ACTIONS) {
        runner[action] = (...args) => {
          const invoke = () => {
            callApi(action, args)
              .then((data) => onOk(data))
              .catch((err) => onFail({ message: err?.message || String(err) }));
          };
          if (
            !appBooted &&
            (action === 'loadSiteSchedules' || action === 'getProductPrices' || action === 'getWorkers')
          ) {
            deferredBootCalls.push(invoke);
            return;
          }
          invoke();
        };
      }
      return runner;
    },
  };

  // Sync mobile status bar (theme-color) with One UI light/dark header surface.
  let lastThemeColor = '';
  function syncThemeColor(force) {
    const dark = document.documentElement.dataset.theme === 'dark';
    const color = dark ? '#010101' : '#FFFFFF';
    if (!force && color === lastThemeColor) return;
    lastThemeColor = color;
    document.querySelectorAll('meta[name="theme-color"]').forEach((m) => m.remove());
    const meta = document.createElement('meta');
    meta.id = 'pwaThemeColor';
    meta.name = 'theme-color';
    meta.content = color;
    document.head.appendChild(meta);
    const apple = document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]');
    if (apple) apple.setAttribute('content', dark ? 'black-translucent' : 'default');
  }

  try {
    new MutationObserver(() => syncThemeColor(false)).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
  } catch (e) {}
  syncThemeColor(true);

  // Mount Auth Gate & Logout handling on DOM ready
  document.addEventListener('DOMContentLoaded', () => {
    syncThemeColor(true);
    const themeSel = document.getElementById('themeSelect');
    if (themeSel) {
      themeSel.addEventListener('change', () => setTimeout(() => syncThemeColor(true), 0));
    }
    const logoutBtn = document.getElementById('pwaLogoutBtn');
    if (logoutBtn) {
      logoutBtn.onclick = () => {
        if (window.google?.accounts?.id) {
          try {
            window.google.accounts.id.disableAutoSelect();
          } catch (e) {}
        }
        clearSession();
        if (!sessionEnded) {
          showAuthGate('로그아웃했습니다. 회사 Google 계정으로 다시 로그인해주세요.', false);
          initGoogleButton();
        }
      };
    }

    // Unified Status Banners (Offline/Online + New Version Update)
    const StatusBanners = {
      initOffline() {
        const banner = document.createElement('div');
        banner.id = 'pwaOfflineBanner';
        banner.className = 'pwa-offline-banner hidden';
        banner.setAttribute('role', 'status');
        banner.setAttribute('aria-live', 'polite');
        banner.innerHTML =
          '<span class="pwa-offline-dot" aria-hidden="true"></span><span>오프라인 · 저장된 데이터 표시 중</span>';
        document.body.appendChild(banner);

        let wasOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
        const sync = () => {
          const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
          banner.classList.toggle('hidden', !offline);
          document.body.classList.toggle('pwa-offline', offline);
          if (!offline && wasOffline) {
            if (typeof window.toast === 'function') {
              window.toast('인터넷 연결 복구 · 최신 일정을 동기화합니다.', 3200);
            }
            if (appBooted && window.MeasurementUI?.reload) {
              window.MeasurementUI.reload();
            }
          }
          wasOffline = offline;
        };
        window.addEventListener('offline', sync);
        window.addEventListener('online', sync);
        sync();
      },
      showUpdate(waitingWorker) {
        if (document.getElementById('pwaUpdateBanner')) return;
        const banner = document.createElement('div');
        banner.id = 'pwaUpdateBanner';
        banner.className = 'pwa-update-banner';
        banner.setAttribute('role', 'status');
        banner.innerHTML =
          '<span>새 버전이 준비되었습니다</span>' +
          '<button type="button" class="pwa-update-btn">새로고침</button>' +
          '<button type="button" class="pwa-update-close" aria-label="닫기">×</button>';
        banner.querySelector('.pwa-update-btn').onclick = () => {
          if (waitingWorker) {
            let reloaded = false;
            const doReload = () => {
              if (reloaded) return;
              reloaded = true;
              location.reload();
            };
            navigator.serviceWorker?.addEventListener?.('controllerchange', doReload, { once: true });
            try {
              waitingWorker.postMessage({ type: 'SKIP_WAITING' });
            } catch (e) {}
            setTimeout(doReload, 800);
          } else {
            location.reload();
          }
        };
        banner.querySelector('.pwa-update-close').onclick = () => banner.remove();
        document.body.appendChild(banner);
      },
    };
    StatusBanners.initOffline();
    const showUpdateBanner = (w) => StatusBanners.showUpdate(w);

    // Strip one-time cache-bust query (?v=...) after force refresh
    try {
      if (typeof location !== 'undefined' && /^\?v=\d+$/.test(location.search || '') && history.replaceState) {
        history.replaceState(null, '', location.pathname + (location.hash || ''));
      }
    } catch (e) {}

    // Footer Force App Refresh button (clears SW app cache only; preserves login session & prefs)
    const forceRefreshBtn = document.getElementById('pwaForceRefreshBtn');
    if (forceRefreshBtn) {
      forceRefreshBtn.classList.remove('hidden');
      forceRefreshBtn.onclick = async () => {
        if (forceRefreshBtn.disabled) return;
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          if (typeof window.toast === 'function') {
            window.toast('오프라인 상태에서는 앱 새로고침을 할 수 없습니다.', 3200);
          }
          return;
        }
        forceRefreshBtn.disabled = true;
        forceRefreshBtn.textContent = '새로고침 중…';
        try {
          if (typeof caches !== 'undefined' && caches.keys) {
            const keys = await caches.keys();
            await Promise.all(
              keys.filter((k) => k.startsWith('youngjin-multitool-v')).map((k) => caches.delete(k)),
            );
          }
          if (navigator.serviceWorker?.getRegistrations) {
            const regs = await navigator.serviceWorker.getRegistrations();
            await Promise.all(regs.map((r) => r.unregister().catch(() => {})));
          }
        } catch (e) {}
        const basePath = (typeof location !== 'undefined' && location.pathname) || './';
        const hash = (typeof location !== 'undefined' && location.hash) || '';
        if (typeof location !== 'undefined' && location.replace) {
          location.replace(basePath + '?v=' + Date.now() + hash);
        } else if (window.location?.reload) {
          window.location.reload();
        }
      };
    }

    // Register Service Worker for PWA installability + reliable update detection
    if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
      const hadController = !!navigator.serviceWorker.controller;
      let shownWorker = null;
      let reloadingForUpdate = false;
      const notifyUpdate = (worker) => {
        if (reloadingForUpdate) return;
        if (worker && shownWorker === worker && document.getElementById('pwaUpdateBanner')) return;
        shownWorker = worker || true;
        showUpdateBanner(worker || null);
      };
      const watchInstalling = (worker) => {
        if (!worker || worker._yjWatched) return;
        worker._yjWatched = true;
        const onState = () => {
          if (worker.state === 'installed' && navigator.serviceWorker.controller) {
            notifyUpdate(worker);
          }
        };
        if (worker.state === 'installed') onState();
        else worker.addEventListener('statechange', onState);
      };
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (reloadingForUpdate) return;
        if (hadController && !shownWorker) {
          notifyUpdate(null);
        }
      });
      navigator.serviceWorker
        .register('./sw.js', { updateViaCache: 'none' })
        .then((reg) => {
          if (reg.waiting && navigator.serviceWorker.controller) {
            notifyUpdate(reg.waiting);
          }
          if (reg.installing) {
            watchInstalling(reg.installing);
          }
          reg.addEventListener('updatefound', () => {
            watchInstalling(reg.installing);
          });
          let lastCheck = Date.now();
          const checkSwUpdate = (force) => {
            if (document.visibilityState === 'hidden') return;
            if (!force && Date.now() - lastCheck < 15 * 1000) return;
            lastCheck = Date.now();
            reg
              .update()
              .then(() => {
                if (reg.waiting && navigator.serviceWorker.controller) notifyUpdate(reg.waiting);
                else if (reg.installing) watchInstalling(reg.installing);
              })
              .catch(() => {});
          };
          reg.update().catch(() => {});
          document.addEventListener('visibilitychange', () => checkSwUpdate(false));
          window.addEventListener('focus', () => checkSwUpdate(false));
          window.addEventListener('pageshow', (e) => {
            if (e && e.persisted) checkSwUpdate(true);
          });
        })
        .catch(() => {});
    }

    // 고속 부트 완료 상태면 로그인 게이트 즉시 숨김 + 12시간 경과 시에만 조용히 30일 연장
    if (appBooted && sessionUser) {
      applySheetUrls(sessionUser.sheetUrls);
      updateAccountBadge();
      hideAuthGate();
      if (!sessionUser.verifiedAt || Date.now() - sessionUser.verifiedAt > SLIDE_REFRESH_MS) {
        callApi('verifySession', [], { sessionToken })
          .then((info) => {
            if (sessionEnded || !appBooted) return;
            if (info.sessionToken) {
              sessionToken = info.sessionToken;
              try {
                getStore().setItem(PERSIST_KEY, sessionToken);
              } catch (e) {}
            }
            sessionUser = info;
            saveMeta(info);
            applySheetUrls(info.sheetUrls);
          })
          .catch(() => {});
      }
      return;
    }

    // 메타 없이 토큰만 남아있는 기존 세션 복원
    let saved = '';
    try {
      const ses = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem?.(PERSIST_KEY) : '';
      if (ses) {
        saved = ses;
        ephemeralSession = true;
      }
    } catch (e) {}
    if (!saved) {
      try {
        saved = localStorage.getItem(PERSIST_KEY) || '';
      } catch (e) {}
    }

    if (API_URL && CLIENT_ID && isSessionFresh(saved)) {
      restorePersistentSession(saved);
    } else {
      showAuthGate('최초 1회 회사 Google 계정으로 로그인하면 30일간 자동 유지됩니다.', false);
      initGoogleButton();
    }
  });
})();
