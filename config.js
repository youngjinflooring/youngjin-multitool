/**
 * 영진플로링 멀티툴 PWA 설정 파일
 * - 두 값 모두 공개 클라이언트 식별자입니다(비밀 키가 아님).
 * - 실제 접근 제어는 Apps Script(ApiRouter.gs)의 Google ID 토큰 검증 + ALLOWED_EMAILS가 수행합니다.
 */
window.YOUNGJIN_PWA_CONFIG = {
  // 1) Apps Script에서 [새 배포 -> 웹 앱 (실행: 나 / 액세스: 모든 사용자)]으로 발급받은 /exec 주소
  API_URL: 'https://script.google.com/macros/s/AKfycbymcns8oDvpfQThzpNgc-k5X0arwrMS-Xl2HbFJxZ0AtHpx2HNqGliDzcu6iP0rdn7u/exec',

  // 2) Google Cloud Console -> OAuth 2.0 클라이언트 ID (웹 애플리케이션)
  GOOGLE_CLIENT_ID: '444626306826-198prtvq320qccic182t3g8mh1brm44a.apps.googleusercontent.com',
};
