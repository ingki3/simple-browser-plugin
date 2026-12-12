import { defineManifest } from "@crxjs/vite-plugin";
import { googleManifestParts, optionalPermissions } from "./src/lib/manifestGoogle.ts";

// Google Workspace 통합(Sheets/Docs/Drive)을 쓰려면 여기에 client_id만 붙여넣고
// 다시 빌드·재설치하세요. 비워두면 해당 기능만 비활성화됩니다.
// - Google Cloud 콘솔 → 사용자 인증 정보 → OAuth 클라이언트 ID
// - 애플리케이션 유형: "Chrome 확장 프로그램"
// - Application ID 에는 chrome://extensions 에서 확인한 확장 ID 입력
// - redirect URI 등록 불필요 (Chrome이 내부적으로 처리)
// 값은 비밀이 아닙니다 — Application ID와 묶여 있어 다른 확장은 사용 불가.
// 값이 없으면 identity 권한과 oauth2를 함께 뺀다(src/lib/manifestGoogle.ts).
const GOOGLE = googleManifestParts(process.env.GOOGLE_OAUTH_CLIENT_ID ?? "");

export default defineManifest({
  manifest_version: 3,
  name: "간편 브라우저 도우미",
  short_name: "간편 도우미",
  description: "사이드 패널에서 말로 시키는 브라우저 도우미. 페이지 요약·번역, 입력칸 채우기, 클릭·이동, 파일 읽기와 저장을 대신합니다.",
  version: "0.2.56",
  icons: {
    "16": "icons/icon-16.png",
    "32": "icons/icon-32.png",
    "48": "icons/icon-48.png",
    "128": "icons/icon-128.png",
  },
  action: {
    default_title: "간편 브라우저 도우미 열기",
    default_icon: {
      "16": "icons/icon-16.png",
      "32": "icons/icon-32.png",
    },
  },
  side_panel: {
    default_path: "src/sidepanel/index.html",
  },
  options_page: "src/options/index.html",
  background: {
    service_worker: "src/background/index.ts",
    type: "module",
  },
  content_scripts: [
    {
      matches: ["<all_urls>"],
      js: ["src/content/index.ts"],
      run_at: "document_idle",
      all_frames: true,
    },
  ],
  permissions: [
    "sidePanel",
    "storage",
    "scripting",
    // activeTab은 두지 않는다: host_permissions <all_urls>가 같은 범위(캡처·스크립트 주입)를 이미 준다.
    "downloads",
    "tabs",
    "alarms",
    "webNavigation",
    // read_document 변환을 강제 종료할 수 있는 Worker에서 돌리기 위한 offscreen 문서.
    "offscreen",
    // read_document가 리다이렉트를 따라가지 않을 때 목적지 주소를 알려 주려고 응답 헤더를 관찰한다.
    "webRequest",
    // 실제 입력 클릭(0.2.0, 설정에서 켤 때만 사용). Chrome은 debugger를 선택 권한(optional_permissions)으로 둘 수 없다.
    "debugger",
    // 도우미 팝업 창(#349)의 기억한 위치를 모니터 작업 영역 안으로 맞춘다(창 정보만 읽음, 설치 경고 없음).
    "system.display",
    // Google 연동을 넣어 빌드했을 때만 identity.
    ...GOOGLE.permissions,
  ],
  // 자동 로그인의 KeePassXC 연결(native messaging). 설정에서 켤 때만 요청한다.
  // 방문 기록에서 기억할 페이지 찾기(#175, history)도 설정에서 누를 때만 요청한다.
  // 카카오톡 나에게 보내기(#310)의 카카오 로그인(identity — launchWebAuthFlow)도 설정에서 '카카오 연결'을 누를 때만 요청한다(Google 빌드는 이미 필수).
  optional_permissions: optionalPermissions(["nativeMessaging", "history"], GOOGLE),
  host_permissions: ["<all_urls>"],
  // read_document의 문서 변환기(docling.rs-wasm)가 offscreen 문서의 Worker에서 WebAssembly를 쓴다. MV3는 'wasm-unsafe-eval'만 따로 허용할 수 있다.
  content_security_policy: {
    extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'",
  },
  minimum_chrome_version: "116",
  ...(GOOGLE.oauth2 ? { oauth2: GOOGLE.oauth2 } : {}),
});
