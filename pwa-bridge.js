/**
 * 영진플로링 멀티툴 PWA Auth Gate & google.script.run HTTP 어댑터
 * - 기존 Apps Script 프론트 코드(Measurements, Repairs, Prices, Index)를 수정 없이 그대로 동작시킵니다.
 * - 허용된 회사 Google 계정으로 로그인·검증이 끝나기 전까지 앱 화면과 API 호출을 차단합니다.
 */
(function () {
  const cfg = window.YOUNGJIN_PWA_CONFIG || {};
  const API_URL = String(cfg.API_URL || '').trim();
  const CLIENT_ID = String(cfg.GOOGLE_CLIENT_ID || '').trim();
  const SESSION_KEY = 'youngjin-pwa-id-token-v1';

  let idToken = '';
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

  function parseJwtExp(token) {
    try {
      const part = token.split('.')[1];
      if (!part) return 0;
      const json = JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/')));
      return Number(json.exp || 0);
    } catch (e) {
      return 0;
    }
  }

  function isTokenFresh(token) {
    if (!token) return false;
    return parseJwtExp(token) > Date.now() / 1000 + 30;
  }

  async function callApi(action, args, tokenOverride) {
    if (!API_URL) {
      throw new Error('config.js에 Apps Script API_URL이 설정되지 않았습니다.');
    }
    const token = tokenOverride || idToken;
    if (!token) {
      showAuthGate('회사 Google 계정으로 로그인해주세요.');
      throw new Error('로그인이 필요합니다.');
    }
    const response = await fetch(API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      redirect: 'follow',
      body: JSON.stringify({ idToken: token, action, args: args || [] }),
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
      }
      throw new Error(msg);
    }
    return payload.data;
  }

  function clearSession() {
    idToken = '';
    sessionUser = null;
    try {
      sessionStorage.removeItem(SESSION_KEY);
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

  async function completeSignIn(credential) {
    setAuthStatus('회사 계정 권한을 확인하는 중…', false);
    try {
      const info = await callApi('verifySession', [], credential);
      idToken = credential;
      sessionUser = info;
      try {
        sessionStorage.setItem(SESSION_KEY, credential);
      } catch (e) {}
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
    } catch (err) {
      clearSession();
      showAuthGate(err.message || '로그인 확인에 실패했습니다.', true);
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
        if (resp?.credential) completeSignIn(resp.credential);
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

  // Sync mobile status bar (theme-color) with One UI light/dark header surface
  function syncThemeColor() {
    const dark = document.documentElement.dataset.theme === 'dark';
    const color = dark ? '#161D2B' : '#FFFFFF';
    let meta = document.getElementById('pwaThemeColor') || document.querySelector('meta[name="theme-color"]');
    if (!meta) {
      meta = document.createElement('meta');
      meta.name = 'theme-color';
      document.head.appendChild(meta);
    }
    meta.setAttribute('content', color);
    const apple = document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]');
    if (apple) apple.setAttribute('content', dark ? 'black-translucent' : 'default');
  }

  try {
    new MutationObserver(syncThemeColor).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
  } catch (e) {}
  syncThemeColor();

  // Mount Auth Gate & Logout handling on DOM ready
  document.addEventListener('DOMContentLoaded', () => {
    syncThemeColor();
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

    // Restore valid session or show login gate
    let saved = '';
    try {
      saved = sessionStorage.getItem(SESSION_KEY) || '';
    } catch (e) {}

    if (API_URL && CLIENT_ID && isTokenFresh(saved)) {
      completeSignIn(saved);
    } else {
      showAuthGate('허용된 회사 Google 계정으로 로그인하면 앱을 사용할 수 있습니다.', false);
      initGoogleButton();
    }
  });
})();
