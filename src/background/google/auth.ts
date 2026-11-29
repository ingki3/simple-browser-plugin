import { GOOGLE_AUTH_VERSION_KEY } from "@/lib/googleAuthKey";
import { debugLog } from "../debug";
import { identityApi } from "../auth/identity";
import { AUTH_FETCH_LIMIT_MS, fetchLimited } from "../auth/http";

function getManifestClientId(): string {
  const mf = chrome.runtime.getManifest() as chrome.runtime.Manifest & {
    oauth2?: { client_id?: string; scopes?: string[] };
  };
  return mf.oauth2?.client_id ?? "";
}

// 빌드 시 GOOGLE_OAUTH_CLIENT_ID가 없으면 Google 도구를 모델에 노출하지 않는다.
export function isGoogleConfigured(): boolean {
  return !!getManifestClientId() && !!identityApi();
}

function requireOauthConfigured(): void {
  if (!getManifestClientId()) {
    throw new Error(
      "Google 연동은 직접 빌드한 확장에서만 쓸 수 있습니다(이 빌드에는 OAuth 클라이언트 ID가 없습니다). 설치 안내(docs/install.md)의 \"Google 연동\"대로 GOOGLE_OAUTH_CLIENT_ID를 넣어 다시 빌드해 주세요. 클라이언트 유형은 'Chrome 확장 프로그램'입니다.",
    );
  }
  if (!identityApi()) {
    throw new Error(
      "chrome.identity API가 없습니다. 확장에 'identity' 권한이 아직 적용되지 않았다는 뜻입니다. chrome://extensions 에서 이 확장을 삭제 후 다시 '압축해제된 확장 프로그램 로드'로 재설치해 주세요.",
    );
  }
}

function callGetAuthToken(interactive: boolean): Promise<string> {
  return new Promise((resolve, reject) => {
    try {
      chrome.identity.getAuthToken({ interactive }, (token) => {
        const lastErr = chrome.runtime.lastError?.message;
        if (lastErr) {
          reject(new Error(lastErr));
          return;
        }
        // Chromium sometimes returns { token: "..." } object form instead of string
        const t =
          typeof token === "string"
            ? token
            : (token as unknown as { token?: string } | undefined)?.token;
        if (!t) {
          reject(new Error("액세스 토큰이 비어 있습니다."));
          return;
        }
        resolve(t);
      });
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

function callRemoveCachedAuthToken(token: string): Promise<void> {
  return new Promise((resolve) => {
    try {
      chrome.identity.removeCachedAuthToken({ token }, () => resolve());
    } catch {
      resolve();
    }
  });
}

// 연결·해제를 다른 설정 화면에 알린다(#127 — 연결 상태는 chrome.identity에만 있어 저장소 알림이 없다). 값은 바뀐 시각.
function bumpAuthVersion(): void {
  void chrome.storage.local.set({ [GOOGLE_AUTH_VERSION_KEY]: Date.now() }).catch(() => {});
}

export async function connectGoogle(): Promise<{ ok: true }> {
  requireOauthConfigured();
  // 해제가 진행 중이면 로그인 창을 열지 않는다(#335 — 해제 중에 시작한 연결이 해제를 무르지 않게).
  if (disconnecting > 0) throw new Error(CONNECT_DURING_DISCONNECT);
  debugLog("google:auth:start", "interactive");
  // 이 연결 시도와 겹친 요청은 401이어도 다시 보내지 않는다(로그인 창에서 다른 계정을 골랐을 수 있다).
  authChangeSeq += 1;
  authChanging += 1;
  // 이 연결 시도가 시작된 뒤에 해제가 시작됐으면 이 연결로 해제를 무르지 않는다(늦게 끝난 로그인 창이 해제를 무르지 않게, #335).
  const startedDisconnectSeq = disconnectSeq;
  try {
    // 이 연결이 무를 수 있는 해제는 시작할 때 본 해제(세대 번호) 하나뿐이다(카카오의 연결 세대와 같은 방식). 읽지 못하면 연결하지 않는다.
    const seen = await readMarks();
    if (!seen) throw new Error(CONNECT_MARK_UNREADABLE);
    // 읽는 사이 해제가 시작됐으면 로그인 창을 열지 않는다.
    const stale = () => disconnectSeq !== startedDisconnectSeq || disconnecting > 0;
    if (stale()) throw new Error(CONNECT_STALE);
    try {
      await callGetAuthToken(true);
    } finally {
      // 로그인 창이 닫혔다(고른 계정이 바뀌었을 수 있다). 표시를 읽고 있던 요청이 토큰을 받지 않게 센다.
      connectDoneSeq += 1;
    }
    // 로그인 창을 기다리는 사이 해제가 있었으면 무르지 않는다. 토큰은 Chrome에 남지만 요청은 막힌 채다.
    if (stale()) throw new Error(CONNECT_STALE);
    if (seen.unresolved.length > 0) {
      // 막힌 상태를 푸는 기록이다. 기록 전에 올려, 막힌 상태에서 시작해 표시를 읽고 있던 요청이 이 연결로 풀리지 않게 한다.
      // 기록이 반영되기 전·도중에 시작한 요청도 막힌 상태에서 시작한 것이다(그 번호가 저장 중이면 보내지 않는다).
      reconnectSeq += 1;
      for (const id of seen.unresolved) {
        resolvingSince.set(id, reconnectSeq);
        pendingResolve.set(id, (pendingResolve.get(id) ?? 0) + 1);
      }
      let ok: boolean;
      try {
        ok = await saveReconnected(seen.unresolved);
      } finally {
        for (const id of seen.unresolved) {
          const n = (pendingResolve.get(id) ?? 1) - 1;
          if (n > 0) pendingResolve.set(id, n);
          else pendingResolve.delete(id);
        }
      }
      // 기록을 기다리는 사이 해제가 시작됐으면(성공·실패 모두) 이 연결은 지금 상태를 바꾸지 않고 바뀌었다고 알린다.
      if (stale()) throw new Error(CONNECT_STALE);
      if (!ok) {
        // 같은 세대를 다른 연결이 이미 풀었으면(설정 탭 두 곳에서 겹침) 이 실패로 다시 막지 않는다.
        const now = await readMarks();
        if (stale()) throw new Error(CONNECT_STALE);
        if (!now || now.unresolved.length > 0) {
          disconnectUnsaved = true;
          throw new Error(CONNECT_MARK_NOT_CLEARED);
        }
      }
      for (const id of seen.unresolved) resolvedHere.add(id);
    }
    if (stale()) throw new Error(CONNECT_STALE);
    disconnectUnsaved = false;
  } finally {
    authChanging -= 1;
    bumpAuthVersion();
  }
  debugLog("google:auth:ok");
  return { ok: true };
}

const CONNECT_DURING_DISCONNECT = "Google 연결을 끊는 중입니다. 해제가 끝난 뒤 'Google 연결'을 다시 눌러 주세요.";
const CONNECT_STALE = "연결하는 사이 연결 해제가 있어 이 연결은 쓰지 않았습니다. 'Google 연결'을 다시 눌러 주세요.";
const CONNECT_MARK_UNREADABLE = "연결 해제 상태를 읽지 못해 연결하지 않았습니다. 'Google 연결'을 다시 눌러 주세요.";
const CONNECT_MARK_NOT_CLEARED = "Google 로그인은 됐지만 연결 해제 상태를 지우지 못했습니다. 'Google 연결'을 다시 눌러 주세요.";
const DISCONNECT_MARK_NOT_SAVED = "연결 해제 상태를 저장하지 못했습니다. 설정에서 '연결 해제'를 다시 눌러 주세요.";

export async function getGoogleToken(): Promise<string> {
  requireOauthConfigured();
  try {
    return await callGetAuthToken(false);
  } catch (silentErr) {
    const msg = silentErr instanceof Error ? silentErr.message : String(silentErr);
    throw new Error(
      `Google 토큰을 가져올 수 없습니다. 설정에서 'Google 연결' 버튼을 눌러 재인증해 주세요. (원인: ${msg})`,
    );
  }
}

// 설정의 연결·끊기와 진행 중인 요청의 401 재시도가 엇갈리지 않게 하는 메모리 값(#319). 서비스 워커가 다시 뜨면 진행 중이던 요청도
// 사라지므로 저장하지 않는다. 연결도 넣는 이유: 로그인 창(동의 화면)에서 다른 계정을 고르면 Chrome이 그 계정을 이 확장의 계정으로
// 바꾸는데, 두 계정의 로그인 상태는 그대로라 로그인 상태 변화로는 잡히지 않는다.
// - authChangeSeq: 연결·끊기가 시작될 때마다 1 오른다. 요청이 시작된 뒤에 시작한 연결·끊기를 잡는다.
// - authChanging: 진행 중인 연결·끊기의 수(로그인 창·폐기 응답을 기다리는 동안에도 올라가 있다. 여러 설정 탭에서 겹쳐도 맞다).
//   요청이 시작될 때 이미 진행 중이던 연결·끊기를 잡는다.
let authChangeSeq = 0;
let authChanging = 0;
// 로그인 창(대화형 연결)이 끝난 횟수(메모리, #335). 요청이 표시를 읽는 사이 끝났으면 다른 계정일 수 있어 첫 요청도 보내지 않는다.
let connectDoneSeq = 0;

// 연결 해제 세대(#335, 카카오의 연결 세대와 같은 뜻: 해제가 시작되면 다시 연결할 때까지 보내지 않는다). 위 값은 401 재시도에만 쓰고
// (연결도 센다), 아래 값은 첫 전송에도 쓴다. 연결 시도는 첫 전송 검사에 넣지 않는다(확정 사항의 범위는 해제뿐).
// - disconnectSeq: 해제가 시작될 때마다 1 오른다. 토큰을 기다리는 사이 시작한 해제를 잡는다. disconnecting: 진행 중인 해제의 수.
let disconnectSeq = 0;
let disconnecting = 0;

// 해제 세대 표시(chrome.storage.local, 값은 숫자뿐). 지우지 않고 두 값만 쓴다.
// - googleDisconnected: 해제마다 새 세대 번호(해제마다 다름)를 남긴다. 해제는 순번을 올린 그 자리에서(기다리기 전에) 저장을 부른다.
// - googleReconnected:<번호>: 연결이 성공하면 그 연결이 시작할 때 본 해제 세대 번호의 키에 1을 남긴다. 세대마다 키가 달라 서로 덮어쓰지
//   않는다 — 늦게 끝난(또는 늦게 반영된) 옛 연결의 기록은 옛 번호의 키라 새 해제를 풀지도, 새 연결의 기록을 지우지도 못한다.
// 해제 번호가 있고 그 번호의 다시 연결 기록이 없으면 보내지 않는다. 옛 기록 키는 지우지 않는다(세대마다 몇 바이트).
// 저장하는 이유: 해제 도중 서비스 워커가 내려가면 메모리 값이 사라지고, 오프라인 등으로 원격 폐기를 확인하지 못하면 Chrome이 조용히
// 새 토큰을 내줄 수 있다 — 그래도 사용자가 다시 연결할 때까지는 보내지 않는다. 브라우저를 다시 켜도 남는다.
const DISCONNECTED_KEY = "googleDisconnected";
const reconnectedKey = (id: number) => `googleReconnected:${id}`;
// 표시를 저장하지 못한 해제, 또는 기록하지 못한 연결이 이 워커에 있었다(메모리). 다시 연결해 기록할 때까지 이 워커에서는 보내지 않는다.
// 저장소 쓰기 실패와 워커·브라우저 재시작이 겹치면 막지 못한다(실패를 알리고 다시 누르게 한다 — docs/security.md).
let disconnectUnsaved = false;
// 막힌 해제 세대를 연결이 풀기 시작한 횟수(메모리). 요청이 시작할 때와 표시를 읽은 뒤가 다르면, 막힌 상태에서 시작한 요청일 수 있어 보내지 않는다.
let reconnectSeq = 0;
// 이 워커의 연결이 막힌 세대 번호를 풀기 시작한 순번(번호 → reconnectSeq)과, 그 번호를 푸는 기록을 저장 중인 연결의 수(메모리).
// 요청은 자기가 시작한 뒤에 이 워커가 풀기 시작한 번호, 또는 시작할 때 저장 중이던(아직 풀리지 않은) 번호로 읽힌 상태를 믿지 않는다.
// 앞 워커가 풀어 둔 번호는 여기에 없으므로 막지 않는다.
const resolvingSince = new Map<number, number>();
const pendingResolve = new Map<number, number>();
// 이 워커에서 연결이 푼 해제 세대 번호들(메모리). 요청이 시작할 때 이미 풀린 세대였는지 가린다(다른 설정 탭의 기록이 아직 저장 중이어도
// 이미 풀린 세대에서 시작한 요청은 막지 않는다).
const resolvedHere = new Set<number>();

// 시험 전용: 서비스 워커가 다시 뜬 것처럼 메모리 값을 비운다(진행 중인 연결·해제·요청이 없을 때만 부른다).
export function resetGoogleAuthMemoryForTest(): void {
  disconnectUnsaved = false;
  reconnectSeq = 0;
  resolvingSince.clear();
  pendingResolve.clear();
  resolvedHere.clear();
}

// 해제 표시는 local(브라우저를 다시 켜도 남음)과 session(워커가 다시 떠도 남음, local 쓰기가 실패했을 때의 예비) 두 곳에 같이 쓴다. 성공
// 여부는 local로만 판단한다(local에 못 쓰면 실패로 알린다). 어느 곳의 해제 번호든 local에 다시 연결 기록이 없으면 막는다.
function areaOk(a: chrome.storage.StorageArea | undefined): a is chrome.storage.StorageArea {
  return !!a && typeof a.get === "function" && typeof a.set === "function";
}
function localArea(): chrome.storage.StorageArea | null {
  const a = chrome.storage?.local;
  return areaOk(a) ? a : null;
}
function markAreas(): chrome.storage.StorageArea[] {
  const st = chrome.storage as { local?: chrome.storage.StorageArea; session?: chrome.storage.StorageArea } | undefined;
  return [st?.local, st?.session].filter(areaOk);
}

// 두 곳에 같은 값을 쓴다(둘 다 첫 기다림 전에 부른다). local에 썼으면 true. local이 없으면 none을 돌려준다.
async function writeMarks(obj: Record<string, number>, none: boolean): Promise<boolean> {
  const local = localArea();
  const writes = markAreas().map((area) => area.set(obj).then(() => true, () => false));
  const results = await Promise.all(writes);
  if (!local) return none;
  return results[0] === true;
}

function randomMarkId(): number {
  const a = new Uint32Array(2);
  crypto.getRandomValues(a);
  return (a[0] & 0x1fffff) * 0x100000000 + a[1];
}

// 새 해제 세대 번호를 저장했으면(local) true. storage.set은 첫 기다림 전에 부른다.
async function saveDisconnectedMark(): Promise<boolean> {
  // 시각과 무관한 무작위 정수(53비트)라 워커 재시작·시스템 시각 변경에도 이전 번호와 겹치지 않는다(저장 값은 숫자만).
  return writeMarks({ [DISCONNECTED_KEY]: randomMarkId() }, false);
}

// 다시 연결했다는 기록(그 연결이 본 해제 번호들). local에만 쓴다 — 해제를 푸는 기록은 브라우저를 다시 켜도 남는 곳에 있어야 한다(session에만
// 남은 기록으로 풀리면 워커·브라우저 재시작 뒤 연결 실패를 알린 해제가 풀린다). 저장소가 없으면 기록할 것도 없다.
async function saveReconnected(ids: number[]): Promise<boolean> {
  const local = localArea();
  if (!local) return true;
  try {
    await local.set(Object.fromEntries(ids.map((id) => [reconnectedKey(id), 1])));
    return true;
  } catch {
    return false;
  }
}

// 두 곳의 해제 번호와, 그중 local에 다시 연결 기록이 없는 번호를 읽는다. 곳마다 따로 본다(번호의 크기는 비교하지 않는다 — 시스템 시각이
// 바뀌어도 맞다). 저장소가 없으면 빈 값(표시를 남길 수도 없었다 — 메모리 값이 막는다). 어느 한 곳이라도 읽지 못하면 null.
async function readMarks(): Promise<{ ids: number[]; unresolved: number[] } | null> {
  const local = localArea();
  try {
    const ids: number[] = [];
    for (const area of markAreas()) {
      const got = ((await area.get(DISCONNECTED_KEY)) ?? {}) as Record<string, unknown>;
      const v = got[DISCONNECTED_KEY];
      if (typeof v === "number" && Number.isFinite(v) && !ids.includes(v)) ids.push(v);
    }
    const unresolved: number[] = [];
    for (const id of ids) {
      const key = reconnectedKey(id);
      const rec = local ? (((await local.get(key)) ?? {}) as Record<string, unknown>) : {};
      if (rec[key] === undefined) unresolved.push(id);
    }
    return { ids, unresolved };
  } catch {
    return null;
  }
}

// Chrome 프로필의 로그인 상태가 바뀐 횟수(메모리). getAuthToken은 계정을 지정하지 않으면 Chrome 프로필의 계정(동기화 계정, 없으면 첫
// Google 웹 계정)을 쓰므로, 401 뒤 다시 받은 토큰이 처음 요청과 같은 계정의 것인지 토큰만으로는 알 수 없다. 요청이 도는 사이
// 프로필의 계정 로그인·로그아웃이 한 번도 없었을 때만 같은 계정으로 보고 다시 보낸다(다른 계정의 권한으로 조회·쓰기가 실행되지 않게).
let signInSeq = 0;
let watchedIdentity: object | null = null;
// 로그인 상태 변화 감시를 건다(요청을 보내기 전에 부른다). 걸지 못하면 false — 그러면 같은 계정인지 확인할 수 없어 다시 보내지 않는다.
// 모듈 최상위에서 걸지 않는다: 값은 진행 중인 요청과 수명이 같고(워커가 내려가면 요청도 사라진다), identity는 부를 때 읽는다.
function watchSignIn(): boolean {
  const id = identityApi();
  const ev = id?.onSignInChanged;
  if (!id || !ev || typeof ev.addListener !== "function") return false;
  if (watchedIdentity !== id) {
    try {
      ev.addListener(() => {
        signInSeq += 1;
      });
    } catch {
      return false;
    }
    watchedIdentity = id;
  }
  return true;
}

const REVOKE_URL = "https://oauth2.googleapis.com/revoke";

export async function clearGoogleToken(): Promise<void> {
  if (!identityApi()) return;
  // 순번·진행 중인 수는 기다리기 전에 함께 올린다 — 이 뒤에 시작한 요청은 첫 전송부터 막힌다.
  authChangeSeq += 1;
  authChanging += 1;
  disconnectSeq += 1;
  disconnecting += 1;
  let saved = false;
  try {
    // 표시를 저장하지 못해도 토큰은 지운다(사용자가 끊으려 한다). 이 워커에서는 메모리 값으로 막고, 끝난 뒤 실패를 알린다.
    // saveDisconnectedMark는 첫 기다림 전에 storage.local.set을 부른다(위 순번 증가와 같은 동기 구간).
    saved = await saveDisconnectedMark();
    if (!saved) disconnectUnsaved = true;
    await clearGoogleTokenInner();
  } finally {
    authChanging -= 1;
    disconnecting -= 1;
    bumpAuthVersion();
  }
  if (!saved) {
    debugLog("google:disconnect:mark_unsaved", undefined, "warn");
    throw new Error(DISCONNECT_MARK_NOT_SAVED);
  }
}

async function clearGoogleTokenInner(): Promise<void> {
  try {
    const token = await callGetAuthToken(false);
    await callRemoveCachedAuthToken(token);
    // 토큰은 주소(쿼리)가 아니라 본문에 싣는다 — 주소는 로그·기록에 남기 쉽다. 응답 본문은 읽지 않고, 실패(연결 실패·시간 초과)는 삼킨다.
    // 성공 응답을 받았을 때만 폐기됐다고 기록한다(그 밖에는 로컬 캐시만 지운 것이고 원격 폐기 여부는 모른다).
    const revoked = await fetchLimited(
      REVOKE_URL,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token }).toString(),
      },
      { timeoutMs: fetchLimitMs },
      async (res) => {
        void res.body?.cancel().catch(() => {});
        return res.ok;
      },
    ).catch(() => false);
    if (revoked) debugLog("google:disconnect:revoked");
    else debugLog("google:disconnect:revoke_unconfirmed", undefined, "warn");
  } catch {
    debugLog("google:disconnect:no_token");
  }
}

export interface GoogleConnectionState {
  configured: boolean;
  connected: boolean;
  clientId: string;
}

export async function getGoogleConnectionState(): Promise<GoogleConnectionState> {
  const clientId = getManifestClientId();
  const configured = isGoogleConfigured();
  let connected = false;
  if (configured) {
    try {
      await callGetAuthToken(false);
      connected = true;
    } catch {
      connected = false;
    }
  }
  return { configured, connected, clientId };
}

// 요청 하나의 시간 제한(헤더와 본문 읽기까지). 시험이 줄일 수 있게 변수로 둔다.
let fetchLimitMs = AUTH_FETCH_LIMIT_MS;
// 시험 전용: 시간 제한을 바꾼다(인자 없이 부르면 기본값으로 되돌린다).
export function setGoogleFetchLimitForTest(ms: number = AUTH_FETCH_LIMIT_MS): void {
  fetchLimitMs = ms;
}

// 오류에는 고정 문구와 HTTP 상태 번호만 넣는다(#319). Google이 보낸 본문·statusText, fetch가 던진 글은 넣지 않는다 — 도구 실패는
// 모델·패널·로그로 가고, 응답 본문에는 문서 내용이나 요청에 넣은 값이 섞여 있을 수 있다.
const NO_RESPONSE = "Google 응답을 받지 못했습니다. 쓰기 요청이었다면 반영됐는지 확인한 뒤 다시 시도하세요.";
const UNREADABLE = "Google 응답을 읽지 못했습니다. 쓰기 요청이었다면 반영됐는지 확인한 뒤 다시 시도하세요.";
const REAUTH = "Google 인증이 만료됐습니다. 설정에서 'Google 연결'을 다시 눌러 주세요.";
const CONNECTION_CHANGED = "Google 연결이 바뀌어 멈췄습니다. 다시 시도하세요.";
const DISCONNECTING = "Google 연결을 끊는 중이라 보내지 않았습니다.";
const DISCONNECTED = "Google 연결을 해제해 보내지 않았습니다. 다시 쓰려면 설정에서 'Google 연결'을 눌러 주세요.";
const ABORTED_BEFORE_SEND = "중단되어 보내지 않았습니다.";
const ABORTED_BEFORE_RETRY = "중단되어 다시 보내지 않았습니다.";

// 상태 번호로만 고르는 안내(본문은 보지 않는다).
function statusHint(status: number): string {
  if (status === 400) return " 요청 값(ID·범위)을 확인하세요.";
  // 403은 권한 부족일 수도, 사용 한도 초과일 수도 있다(본문을 보지 않으므로 원인을 단정하지 않는다).
  if (status === 403) return " Google이 요청을 거부했습니다. 접근 권한이나 사용 한도를 확인하세요.";
  if (status === 404) return " 파일이나 시트를 찾지 못했습니다.";
  if (status === 429) return " 요청이 많습니다. 잠시 뒤 다시 시도하세요.";
  return "";
}

export interface GoogleFetchOptions {
  // 도구 중단 신호. 보내기 직전(토큰을 받은 뒤)과 401 뒤 다시 보내기 직전에 본다(중단됐으면 보내지 않는다). 진행 중인 요청을 끊지는 않는다.
  signal?: AbortSignal;
}

type Attempt = { ok: true; res: Response } | { ok: false; status: number };

// 한 번 보낸다. 성공 응답은 본문을 끝까지 받아(시간 제한 안에서) 새 Response로 돌려준다 — 호출자가 읽을 때 더 기다리지 않는다.
// 실패 응답은 본문을 읽지 않고 상태 번호만 돌려준다. 응답을 받지 못했거나 본문을 다 받지 못하면 고정 문구로 던진다.
async function sendOnce(url: string, init: RequestInit, token: string): Promise<Attempt> {
  const { signal, ...rest } = init;
  const headers = new Headers(init.headers ?? {});
  headers.set("Authorization", `Bearer ${token}`);
  if (init.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  try {
    return await fetchLimited<Attempt>(url, { ...rest, headers }, { timeoutMs: fetchLimitMs, signal: signal ?? undefined }, async (res) => {
      if (!res.ok) {
        void res.body?.cancel().catch(() => {});
        return { ok: false, status: res.status };
      }
      const buf = await res.arrayBuffer();
      return { ok: true, res: new Response(buf.byteLength ? buf : null, { status: res.status, statusText: res.statusText, headers: res.headers }) };
    });
  } catch {
    throw new Error(NO_RESPONSE);
  }
}

// Google API 요청. 401이면 캐시에서 그 토큰을 지우고 조용히(로그인 창 없이) 다시 받아 한 번만 다시 보낸다.
// 다시 보내지 않는 경우: 그 사이 설정에서 연결·끊기를 시작했거나 요청을 시작할 때 연결·끊기가 진행 중이었음(늦은 재발급이 새 연결이나
// 다른 계정의 토큰을 얻어, 그 전에 시작한 쓰기가 그 권한으로 실행되지 않게), 그 사이 Chrome 프로필의 로그인 상태가 바뀜(다시 받은 토큰이 다른 계정의 것일 수 있다),
// 중단됨(opts.signal), 본문을 다시 쓸 수 없음. 401이 아닌 실패·응답 없음·본문 읽기 실패는
// 다시 보내지 않는다(쓰기가 이미 반영됐을 수 있다).
export async function googleFetch(
  path: string,
  init: RequestInit = {},
  opts: GoogleFetchOptions = {},
): Promise<Response> {
  const startedSeq = authChangeSeq;
  const startedDuringChange = authChanging > 0;
  const startedDisconnectSeq = disconnectSeq;
  const startedReconnectSeq = reconnectSeq;
  // 시작할 때 이 워커가 이미 푼 번호와 푸는 기록을 저장 중이던 번호.
  const startedResolved = new Set(resolvedHere);
  const startedPending = new Set(pendingResolve.keys());
  // 해제가 진행 중이거나 해제한 뒤 다시 연결하지 않았으면 토큰도 받지 않고 멈춘다(#335).
  if (disconnecting > 0) throw new Error(DISCONNECTING);
  if (disconnectUnsaved) throw new Error(DISCONNECTED);
  const signInWatched = watchSignIn();
  const startedSignIn = signInSeq;
  const startedConnectDone = connectDoneSeq;
  const url = path.startsWith("https://")
    ? path
    : `https://www.googleapis.com${path}`;
  // 읽기가 실패하면 막혔다고 본다(보내지 않는 쪽).
  const m = await readMarks();
  const marked = !m || m.unresolved.length > 0;
  // 표시를 읽는 사이 이 워커에서 해제가 시작됐으면(이미 끝났어도) 토큰을 받지 않는다 — 방금 비운 토큰 캐시를 다시 채우지 않게.
  if (disconnectSeq !== startedDisconnectSeq || disconnecting > 0) throw new Error(DISCONNECTING);
  if (marked) throw new Error(DISCONNECTED);
  // 풀린 세대로 읽혔어도, 이 요청이 시작한 뒤(또는 기록 저장 중에) 연결이 그 세대를 풀었으면 막힌 상태에서 시작한 요청이다 — 뒤의 연결을
  // 소급하지 않는다. 요청이 시작할 때 이미 이 워커가 그 세대를 풀어 두었으면 상관없다.
  const resolvedAfterStart = (id: number) =>
    !startedResolved.has(id) && (startedPending.has(id) || (resolvingSince.get(id) ?? 0) > startedReconnectSeq);
  if (m.ids.some(resolvedAfterStart)) {
    throw new Error(DISCONNECTED);
  }
  // 표시를 읽는 사이 Chrome 프로필의 로그인 상태가 바뀌었거나, 설정의 연결이 시작·완료됐으면(로그인 창에서 다른 계정을 골랐을 수 있다)
  // 토큰을 받지 않는다 — 표시 읽기 전에는 바로 토큰을 받았으므로, 이 기다림이 새로 만든 틈을 막는다(다른 계정의 토큰으로 첫 요청이 나가지 않게).
  if (signInSeq !== startedSignIn || authChangeSeq !== startedSeq || connectDoneSeq !== startedConnectDone) throw new Error(CONNECTION_CHANGED);
  const token = await getGoogleToken();
  // 토큰을 기다리는 사이 중단됐으면 처음부터 보내지 않는다.
  if (opts.signal?.aborted) throw new Error(ABORTED_BEFORE_SEND);
  // 표시·토큰을 기다리는 사이 해제가 시작됐으면 보내지 않는다. 이 검사와 fetch 호출 사이에는 기다림이 없다(sendOnce → fetchLimited → fetch).
  if (disconnectSeq !== startedDisconnectSeq || disconnecting > 0) throw new Error(DISCONNECTING);
  let attempt = await sendOnce(url, init, token);
  if (!attempt.ok && attempt.status === 401) {
    await callRemoveCachedAuthToken(token);
    if (startedDuringChange || authChangeSeq !== startedSeq || signInSeq !== startedSignIn) throw new Error(CONNECTION_CHANGED);
    // 로그인 상태 변화를 볼 수 없으면 다시 받은 토큰이 같은 계정의 것인지 확인할 수 없다 — 다시 보내지 않는다.
    if (!signInWatched) throw new Error(REAUTH);
    if (opts.signal?.aborted) throw new Error(ABORTED_BEFORE_RETRY);
    // 다시 보낼 수 있는 본문은 없음(조회)·문자열(쓰기)뿐이다.
    if (init.body != null && typeof init.body !== "string") throw new Error(REAUTH);
    let next: string;
    try {
      next = await callGetAuthToken(false);
    } catch {
      throw new Error(REAUTH);
    }
    // 재발급을 기다리는 사이에 끊었거나 Chrome 프로필의 로그인 상태가 바뀌었거나 중단했는지 다시 본다.
    if (authChangeSeq !== startedSeq || signInSeq !== startedSignIn) throw new Error(CONNECTION_CHANGED);
    if (opts.signal?.aborted) throw new Error(ABORTED_BEFORE_RETRY);
    debugLog("google:fetch:retry_401");
    attempt = await sendOnce(url, init, next);
    if (!attempt.ok && attempt.status === 401) {
      await callRemoveCachedAuthToken(next);
      throw new Error(REAUTH);
    }
  }
  if (!attempt.ok) throw new Error(`Google API 오류 ${attempt.status}.${statusHint(attempt.status)}`);
  return attempt.res;
}

// googleFetch 뒤 JSON으로 읽는다. JSON이 아니면 고정 문구로 던진다(파싱 오류의 글에는 본문 앞부분이 들어갈 수 있다).
export async function googleJson<T>(path: string, init: RequestInit = {}, opts: GoogleFetchOptions = {}): Promise<T> {
  const res = await googleFetch(path, init, opts);
  try {
    return (await res.json()) as T;
  } catch {
    throw new Error(UNREADABLE);
  }
}
