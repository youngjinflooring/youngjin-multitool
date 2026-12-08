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

  const ACTIONS = [
    'getWorkers',
    'loadSiteSchedules',
    'parseChecklistMemo',
    'createSiteChecklist',
    'updateSiteScheduleDates',
    'getProductPrices',
    'saveRepairSchedule',
    'completeRepairSchedule',
  ];

  function parseSessionExp(token) {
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
  }

  function isSessionFresh(token) {
    if (!token) return false;
    return parseSessionExp(token) > Date.now() / 1000 + 60;
  }

  function readSavedMeta() {
    try {
      const raw = localStorage.getItem(META_KEY);
      if (!raw) return null;
      const m = JSON.parse(raw);
      return m && typeof m.email === 'string' && typeof m.cacheScope === 'string' ? m : null;
    } catch (e) {
      return null;
    }
  }

  function saveMeta(info) {
    try {
      localStorage.setItem(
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
  }

  // ★ 고속 부트: <head> 파싱 단계에서 유효 세션을 즉시 활성화해 Measurements의 로컬 캐시 복원 + 즉시 fetch 허용
  (function fastBootFromStorage() {
    if (!API_URL || !CLIENT_ID) return;
    let saved = '';
    try {
      saved = localStorage.getItem(PERSIST_KEY) || '';
    } catch (e) {}
    const meta = readSavedMeta();
    if (isSessionFresh(saved) && meta && meta.cacheScope) {
      sessionToken = saved;
      sessionUser = meta;
      appBooted = true;
      const scopeMeta = document.querySelector('meta[name="schedule-cache-scope"]');
      if (scopeMeta) scopeMeta.setAttribute('content', meta.cacheScope);
    }
  })();

  async function callApi(action, args, authOverride) {
    if (!API_URL) {
      throw new Error('config.js에 Apps Script API_URL이 설정되지 않았습니다.');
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

    const response = await fetch(API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      redirect: 'follow',
      body: JSON.stringify(body),
    });
    const text = await response.text();
    let payload;
    try {
      payload = JSON.parse(text);
    } catch (e) {
      throw new Error('서버 응답을 읽지 못했습니다. Apps Script API 배포 설정(액세스: 모든 사용자)을 확인해주세요.');
    }
    if (!payload || payload.ok !== true) {
      const code = payload?.code || '';
      const msg = payload?.error || '서버 요청이 실패했습니다.';
      if (code === 'AUTH_MISSING' || code === 'AUTH_EXPIRED' || code === 'FORBIDDEN') {
        clearSession();
        showAuthGate(msg, true);
        initGoogleButton();
      }
      throw new Error(msg);
    }
    return payload.data;
  }

  function clearSession() {
    sessionToken = '';
    sessionUser = null;
    appBooted = false;
    try {
      localStorage.removeItem(PERSIST_KEY);
      localStorage.removeItem(META_KEY);
      sessionStorage.removeItem(LEGACY_KEY);
    } catch (e) {}
    updateAccountBadge();
  }

  function applySheetUrls(urls) {
    if (!urls) return;
    document.querySelectorAll('[data-sheet-link]').forEach((el) => {
      const key = el.getAttribute('data-sheet-link');
      if (urls[key]) {
        el.setAttribute('href', urls[key]);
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
    document.body.classList.add('pwa-locked');
    setAuthStatus(msg, isError);
  }

  function hideAuthGate() {
    const gate = document.getElementById('pwaAuthGate');
    if (gate) gate.classList.add('hidden');
    document.body.classList.remove('pwa-locked');
    setAuthStatus('', false);
  }

  function finishBoot(info) {
    if (info.sessionToken) {
      sessionToken = info.sessionToken;
      try {
        localStorage.setItem(PERSIST_KEY, sessionToken);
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
      clearSession();
      showAuthGate(err.message || '다시 로그인해주세요.', true);
      initGoogleButton();
    }
  }

  function initGoogleButton() {
    const btnWrap = document.getElementById('pwaGoogleBtn');
    if (!btnWrap) return;
    if (!API_URL || !CLIENT_ID) {
      showAuthGate(
        '초기 설정이 필요합니다. config.js에 Apps Script API_URL과 GOOGLE_CLIENT_ID를 입력한 뒤 다시 열어주세요.',
        true,
      );
      return;
    }
    if (!window.google?.accounts?.id) {
      setTimeout(initGoogleButton, 150);
      return;
    }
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
          if (!appBooted && (action === 'loadSiteSchedules' || action === 'getProductPrices')) {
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
    const color = dark ? '#161D2B' : '#FFFFFF';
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
        showAuthGate('로그아웃했습니다. 회사 Google 계정으로 다시 로그인해주세요.', false);
        initGoogleButton();
      };
    }

    // Register Service Worker for PWA installability
    if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }

    // 고속 부트 완료 상태면 로그인 게이트 즉시 숨김 + 12시간 경과 시에만 조용히 30일 연장
    if (appBooted && sessionUser) {
      applySheetUrls(sessionUser.sheetUrls);
      updateAccountBadge();
      hideAuthGate();
      if (!sessionUser.verifiedAt || Date.now() - sessionUser.verifiedAt > SLIDE_REFRESH_MS) {
        callApi('verifySession', [], { sessionToken })
          .then((info) => {
            if (info.sessionToken) {
              sessionToken = info.sessionToken;
              try {
                localStorage.setItem(PERSIST_KEY, sessionToken);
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
      saved = localStorage.getItem(PERSIST_KEY) || '';
    } catch (e) {}

    if (API_URL && CLIENT_ID && isSessionFresh(saved)) {
      restorePersistentSession(saved);
    } else {
      showAuthGate('최초 1회 회사 Google 계정으로 로그인하면 30일간 자동 유지됩니다.', false);
      initGoogleButton();
    }
  });
})();
