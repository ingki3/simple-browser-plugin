// Google 인증(background/google/auth.ts) 시험. U1~U7은 #319 PR ①의 특성 시험이고, ④에서 U4에 단언을 더하고 U7을 새 동작으로 바꿨으며
// G1~G12(401 재시도·오류 문구·시간 제한·중단·연결 끊기)를 더했다.
// chrome.identity·chrome.storage·fetch는 모두 대역이고 토큰은 가짜 값이다(실제 Google로 요청하지 않는다).
// 모듈은 부를 때마다 globalThis.chrome을 읽으므로 시험마다 대역을 새로 건다.
import test from "node:test";
import assert from "node:assert/strict";
import "./helpers/tsLoader.mjs";

const FAKE_TOKEN = "fake-google-token-aaaa";
const FAKE_TOKEN_2 = "fake-google-token-bbbb";
const FAKE_CLIENT_ID = "fake-client-id.apps.googleusercontent.com";
const VERSION_KEY = "googleAuthVersion";
const MARK_KEY = "googleDisconnected";
const RECON_PREFIX = "googleReconnected:";
// 다시 연결하지 않은 해제가 저장소에 있는가(새 워커가 보는 값).
const markBlocks = (local) => local.has(MARK_KEY) && !local.has(RECON_PREFIX + local.get(MARK_KEY));

// 대역을 걸고 호출 기록을 돌려준다.
// - clientId: manifest oauth2.client_id(빈 값이면 미설정 빌드)
// - identity: false면 chrome.identity가 없다(권한 없는 기본 빌드)
// - tokenReply(interactive): getAuthToken 콜백에 넘길 값. { lastError } 를 주면 chrome.runtime.lastError로 실패시킨다.
// - fetchReply(url, init): fetch 응답(Response) 또는 throw.
// - holdRemove: true면 removeCachedAuthToken 콜백을 calls.finishRemove()까지 부르지 않는다(삭제가 끝나기 전의 순서를 본다).
// - signInEvent: false면 identity.onSignInChanged가 없다(로그인 상태 변화를 볼 수 없는 환경). calls.signInChanged()로 변화를 알린다.
// - local: chrome.storage.local에 담긴 값(Map, #335 해제 표시). 앞 워커가 남긴 값을 흉내 내려면 미리 넣어 준다.
//   localGet: 주면 get 대신 부른다(지연·실패). markSetFails·reconnectSetFails: 해제 표시·다시 연결 기록 저장을 실패시킨다.
//   reconnectSetHold: 주면 다시 연결 기록이 그 promise를 기다린 뒤 반영된다(늦게 반영되는 순서를 본다).
// - session: 주면 chrome.storage.session 대역(Map). 없으면 storage.session이 없는 환경이다.
function install({ clientId = FAKE_CLIENT_ID, identity = true, tokenReply = () => FAKE_TOKEN, fetchReply = () => new Response("{}", { status: 200 }), holdRemove = false, signInEvent = true, local = new Map(), localGet, markSetFails = false, reconnectSetFails = false, reconnectSetHold, session } = {}) {
  // order: 해제 표시 저장(markSet)·캐시 삭제·fetch·알림 저장이 일어난 순서(한 배열에 적는다).
  // storageSet: 알림(VERSION_KEY) 저장만 적는다(해제 표시·다시 연결 기록은 order의 markSet·reconnectSet과 local로 본다).
  // storageValuesOk: 저장한 값이 모두 유한한 숫자(바뀐 시각)였는지 — 값 자체는 기록하지 않는다(토큰이 값으로 저장되는 회귀를 잡는다).
  const calls = { getAuthToken: [], removeCached: [], storageSet: [], storageValuesOk: true, fetch: [], order: [], local };
  const runtime = {
    lastError: undefined,
    getManifest: () => (clientId ? { oauth2: { client_id: clientId, scopes: [] } } : {}),
  };
  const chromeStub = {
    runtime,
    storage: {
      local: {
        get: async (key) => {
          if (localGet) return localGet(key);
          const out = {};
          for (const k of Array.isArray(key) ? key : [key]) if (local.has(k)) out[k] = local.get(k);
          return out;
        },
        set: async (obj) => {
          if (!Object.values(obj).every((v) => typeof v === "number" && Number.isFinite(v))) calls.storageValuesOk = false;
          const keys = Object.keys(obj);
          if (keys.includes(MARK_KEY)) {
            if (markSetFails) throw new Error("quota");
            calls.order.push("markSet");
          } else if (keys.some((k) => k.startsWith(RECON_PREFIX))) {
            calls.order.push("reconnectSet");
            if (reconnectSetHold) await reconnectSetHold;
            if (reconnectSetFails) throw new Error("quota");
          } else {
            calls.storageSet.push(keys);
            calls.order.push("storageSet");
          }
          for (const [k, v] of Object.entries(obj)) local.set(k, v);
        },
        remove: async (key) => {
          local.delete(key);
        },
      },
    },
  };
  if (session) {
    chromeStub.storage.session = {
      get: async (key) => {
        const out = {};
        for (const k of Array.isArray(key) ? key : [key]) if (session.has(k)) out[k] = session.get(k);
        return out;
      },
      set: async (obj) => {
        if (!Object.values(obj).every((v) => typeof v === "number" && Number.isFinite(v))) calls.storageValuesOk = false;
        for (const [k, v] of Object.entries(obj)) session.set(k, v);
      },
    };
  }
  if (identity) {
    chromeStub.identity = {
      getAuthToken: ({ interactive }, cb) => {
        calls.getAuthToken.push(interactive);
        const r = tokenReply(interactive, calls.getAuthToken.length);
        if (r && typeof r === "object" && "lastError" in r) {
          runtime.lastError = { message: r.lastError };
          cb(undefined);
          runtime.lastError = undefined;
          return;
        }
        cb(r);
      },
      removeCachedAuthToken: ({ token }, cb) => {
        calls.removeCached.push(token);
        calls.order.push("removeCached");
        if (holdRemove) calls.finishRemove = cb;
        else cb();
      },
    };
    if (signInEvent) {
      const listeners = [];
      chromeStub.identity.onSignInChanged = { addListener: (fn) => listeners.push(fn) };
      calls.signInListeners = listeners;
      calls.signInChanged = () => {
        for (const fn of listeners) fn({ id: "fake-account" }, true);
      };
    }
  }
  globalThis.chrome = chromeStub;
  globalThis.fetch = async (url, init) => {
    calls.fetch.push({ url: String(url), init });
    calls.order.push("fetch");
    return fetchReply(String(url), init);
  };
  return calls;
}

const realFetch = globalThis.fetch;
test.after(() => {
  globalThis.fetch = realFetch;
  delete globalThis.chrome;
});

const auth = await import("../src/background/google/auth.ts");
// bumpAuthVersion은 void로 저장을 부른다 — 마이크로태스크 한 바퀴 뒤에 기록을 본다.
const tick = () => new Promise((r) => setImmediate(r));

test("U1 getAuthToken 응답: 문자열·{token} 객체는 토큰으로 읽고, lastError·빈 값이면 거부한다", async () => {
  install({ tokenReply: () => FAKE_TOKEN });
  assert.equal(await auth.getGoogleToken(), FAKE_TOKEN);
  install({ tokenReply: () => ({ token: FAKE_TOKEN }) });
  assert.equal(await auth.getGoogleToken(), FAKE_TOKEN);
  install({ tokenReply: () => ({ lastError: "OAuth2 not granted or revoked." }) });
  await assert.rejects(auth.getGoogleToken(), /OAuth2 not granted or revoked\./);
  for (const empty of [undefined, "", {}]) {
    install({ tokenReply: () => empty });
    await assert.rejects(auth.getGoogleToken(), /액세스 토큰이 비어 있습니다\./);
  }
});

test("U2 connectGoogle: interactive 한 번, getAuthToken을 부른 뒤에는 성공·실패 모두 알림 저장 1회, 사전 조건 실패는 호출·저장 0회", async () => {
  let c = install();
  assert.deepEqual(await auth.connectGoogle(), { ok: true });
  await tick();
  assert.deepEqual(c.getAuthToken, [true]);
  assert.deepEqual(c.storageSet, [[VERSION_KEY]]);
  assert.equal(c.storageValuesOk, true, "알림 값은 숫자(시각)뿐 — 토큰을 저장하지 않는다");

  c = install({ tokenReply: () => ({ lastError: "The user did not approve access." }) });
  await assert.rejects(auth.connectGoogle(), /The user did not approve access\./);
  await tick();
  assert.deepEqual(c.getAuthToken, [true]);
  assert.deepEqual(c.storageSet, [[VERSION_KEY]], "실패해도 알림 1회");
  assert.equal(c.storageValuesOk, true);

  // 클라이언트 ID 없음: try에 들어가기 전에 던진다.
  c = install({ clientId: "" });
  await assert.rejects(auth.connectGoogle(), /직접 빌드한 확장에서만 쓸 수 있습니다/);
  await tick();
  assert.deepEqual(c.getAuthToken, []);
  assert.deepEqual(c.storageSet, []);

  // identity 없음.
  c = install({ identity: false });
  await assert.rejects(auth.connectGoogle(), /chrome\.identity API가 없습니다/);
  await tick();
  assert.deepEqual(c.storageSet, []);
});

test("U3 getGoogleToken: interactive false, 실패 문구에 다시 연결 안내와 원인이 있다", async () => {
  const c = install({ tokenReply: () => ({ lastError: "OAuth2 not granted or revoked." }) });
  await assert.rejects(auth.getGoogleToken(), (err) => {
    assert.match(err.message, /설정에서 'Google 연결' 버튼을 눌러 재인증해 주세요\./);
    assert.match(err.message, /\(원인: OAuth2 not granted or revoked\.\)/);
    return true;
  });
  assert.deepEqual(c.getAuthToken, [false]);
  assert.deepEqual(c.storageSet, [], "조용한 조회는 알림을 쓰지 않는다");
});

test("U4 clearGoogleToken: 캐시 삭제 → 폐기 요청 → 알림, 토큰이 없으면 삭제·폐기 없이 알림만, identity가 없으면 알림도 없다", async () => {
  let c = install();
  await auth.clearGoogleToken();
  await tick();
  assert.deepEqual(c.getAuthToken, [false]);
  assert.deepEqual(c.removeCached, [FAKE_TOKEN]);
  assert.equal(c.fetch.length, 1);
  const u = new URL(c.fetch[0].url);
  assert.equal(`${u.origin}${u.pathname}`, "https://oauth2.googleapis.com/revoke");
  assert.equal(c.fetch[0].init?.method, "POST");
  // #319 ④: 토큰은 주소(쿼리)가 아니라 form 본문에 싣는다. 본문의 토큰은 캐시에서 지운 그 토큰이다(값은 실패 문구에 넣지 않고 일치 여부만 본다).
  assert.equal(u.search, "", "폐기 주소에 쿼리가 없다");
  assert.equal(c.fetch[0].url.includes(FAKE_TOKEN), false, "폐기 주소에 토큰이 없다");
  assert.equal(new Headers(c.fetch[0].init.headers).get("content-type"), "application/x-www-form-urlencoded");
  const form = new URLSearchParams(String(c.fetch[0].init.body));
  assert.deepEqual([...form.keys()], ["token"], "본문 필드는 token 하나");
  assert.ok(form.get("token") === c.removeCached[0] && form.get("token") === FAKE_TOKEN, "폐기 본문의 토큰이 캐시에서 지운 토큰과 같다");
  assert.deepEqual(c.storageSet, [[VERSION_KEY]]);
  // 순서: 캐시 삭제 → 원격 폐기 → 알림(알림이 먼저 나가면 다른 설정 화면이 아직 남은 캐시를 읽는다).
  assert.deepEqual(c.order, ["markSet", "removeCached", "fetch", "storageSet"]);

  // 캐시 삭제가 끝나기 전에는 폐기 요청도 알림도 나가지 않는다(삭제를 기다리지 않는 회귀를 잡는다).
  c = install({ holdRemove: true });
  const clearing = auth.clearGoogleToken();
  await tick();
  assert.deepEqual(c.removeCached, [FAKE_TOKEN]);
  assert.equal(c.fetch.length, 0, "삭제가 끝나기 전 폐기 요청 0회");
  assert.deepEqual(c.storageSet, [], "삭제가 끝나기 전 알림 0회");
  c.finishRemove();
  await clearing;
  await tick();
  assert.deepEqual(c.order, ["markSet", "removeCached", "fetch", "storageSet"]);

  assert.equal(c.storageValuesOk, true, "알림 값은 숫자(시각)뿐");

  // 폐기 응답이 오기 전에는 알림이 나가지 않고 해제도 끝나지 않는다(폐기 요청을 기다리지 않는 회귀를 잡는다).
  let finishRevoke;
  c = install({ fetchReply: () => new Promise((r) => (finishRevoke = () => r(new Response("{}", { status: 200 })))) });
  let cleared = false;
  const revoking = auth.clearGoogleToken().then(() => {
    cleared = true;
  });
  await tick();
  assert.equal(c.fetch.length, 1);
  assert.deepEqual(c.storageSet, [], "폐기 응답 전 알림 0회");
  assert.equal(cleared, false, "폐기 응답 전에는 해제가 끝나지 않는다");
  finishRevoke();
  await revoking;
  await tick();
  assert.deepEqual(c.storageSet, [[VERSION_KEY]]);

  // 토큰이 없으면(조용한 조회 실패) 삭제·폐기 0회, 알림 1회.
  c = install({ tokenReply: () => ({ lastError: "OAuth2 not granted or revoked." }) });
  await auth.clearGoogleToken();
  await tick();
  assert.deepEqual(c.removeCached, []);
  assert.equal(c.fetch.length, 0);
  assert.deepEqual(c.storageSet, [[VERSION_KEY]]);

  // identity가 없으면 아무것도 하지 않는다.
  c = install({ identity: false });
  await auth.clearGoogleToken();
  await tick();
  assert.equal(c.fetch.length, 0);
  assert.deepEqual(c.storageSet, []);

  // 폐기 요청이 실패(연결 실패)해도 삼키고 끝난다.
  c = install({
    fetchReply: () => {
      throw new TypeError("Failed to fetch");
    },
  });
  await auth.clearGoogleToken();
  await tick();
  assert.deepEqual(c.removeCached, [FAKE_TOKEN]);
  assert.equal(c.fetch.length, 1);
  assert.deepEqual(c.storageSet, [[VERSION_KEY]]);
  assert.deepEqual(c.order, ["markSet", "removeCached", "fetch", "storageSet"]);
});

test("U5 getGoogleConnectionState·isGoogleConfigured: 미설정이면 getAuthToken을 부르지 않고, 설정됐고 조용한 토큰이 성공하면 connected", async () => {
  let c = install({ clientId: "" });
  assert.equal(auth.isGoogleConfigured(), false);
  assert.deepEqual(await auth.getGoogleConnectionState(), { configured: false, connected: false, clientId: "" });
  assert.deepEqual(c.getAuthToken, []);

  // 클라이언트 ID가 있어도 identity가 없으면 미설정.
  c = install({ identity: false });
  assert.equal(auth.isGoogleConfigured(), false);
  assert.deepEqual(await auth.getGoogleConnectionState(), { configured: false, connected: false, clientId: FAKE_CLIENT_ID });

  c = install();
  assert.equal(auth.isGoogleConfigured(), true);
  assert.deepEqual(await auth.getGoogleConnectionState(), { configured: true, connected: true, clientId: FAKE_CLIENT_ID });
  assert.deepEqual(c.getAuthToken, [false]);

  c = install({ tokenReply: () => ({ lastError: "OAuth2 not granted or revoked." }) });
  assert.deepEqual(await auth.getGoogleConnectionState(), { configured: true, connected: false, clientId: FAKE_CLIENT_ID });
  assert.deepEqual(c.storageSet, [], "상태 조회는 알림을 쓰지 않는다");
});

test("U6 googleFetch: Bearer 헤더, body가 있을 때만 Content-Type 기본값, 주소 규칙, 성공 응답을 호출자가 읽는다", async () => {
  let c = install({ fetchReply: () => new Response(JSON.stringify({ files: [] }), { status: 200, headers: { "content-type": "application/json", "content-length": "12" } }) });
  const res = await auth.googleFetch("/drive/v3/files?q=x");
  assert.equal(c.fetch[0].url, "https://www.googleapis.com/drive/v3/files?q=x");
  const h = new Headers(c.fetch[0].init.headers);
  assert.equal(h.get("Authorization"), `Bearer ${FAKE_TOKEN}`);
  assert.equal(h.has("Content-Type"), false, "body가 없으면 Content-Type을 넣지 않는다");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-length"), "12");
  assert.deepEqual(await res.json(), { files: [] });
  assert.deepEqual(c.getAuthToken, [false]);

  // body가 있으면 JSON 기본값, 메서드·본문은 그대로.
  c = install();
  await auth.googleFetch("/v4/x", { method: "PUT", body: '{"values":[]}' });
  assert.equal(new Headers(c.fetch[0].init.headers).get("Content-Type"), "application/json");
  assert.equal(c.fetch[0].init.method, "PUT");
  assert.equal(c.fetch[0].init.body, '{"values":[]}');

  // 이미 준 Content-Type은 유지.
  c = install();
  await auth.googleFetch("/v4/x", { method: "POST", body: "a,b", headers: { "Content-Type": "text/csv" } });
  assert.equal(new Headers(c.fetch[0].init.headers).get("Content-Type"), "text/csv");

  // https:// 주소는 그대로.
  c = install({ fetchReply: () => new Response("본문 글자", { status: 200 }) });
  const r2 = await auth.googleFetch("https://sheets.googleapis.com/v4/spreadsheets/abc");
  assert.equal(c.fetch[0].url, "https://sheets.googleapis.com/v4/spreadsheets/abc");
  assert.equal(await r2.text(), "본문 글자");
});

test("U7 googleFetch 실패: 401은 캐시를 지우고 조용히 다시 받아 한 번 다시 보내고, 그 밖의 실패는 상태 번호와 고정 안내만", async () => {
  // 401 → 캐시 삭제 1회 → getAuthToken(false) 다시 → 새 토큰으로 두 번째 요청 → 성공 응답.
  let c = install({
    tokenReply: (_interactive, n) => (n === 1 ? FAKE_TOKEN : FAKE_TOKEN_2),
    fetchReply: (_url, init) =>
      new Headers(init.headers).get("Authorization") === `Bearer ${FAKE_TOKEN}`
        ? new Response('{"error":{"status":"UNAUTHENTICATED"}}', { status: 401, statusText: "Unauthorized" })
        : new Response('{"ok":1}', { status: 200 }),
  });
  const res = await auth.googleFetch("/v4/x");
  assert.deepEqual(await res.json(), { ok: 1 });
  assert.deepEqual(c.removeCached, [FAKE_TOKEN]);
  assert.deepEqual(c.getAuthToken, [false, false], "다시 받을 때도 로그인 창 없이");
  assert.equal(c.fetch.length, 2);
  assert.equal(new Headers(c.fetch[1].init.headers).get("Authorization"), `Bearer ${FAKE_TOKEN_2}`);
  assert.deepEqual(c.order, ["fetch", "removeCached", "fetch"]);

  // 401이 아닌 실패 응답: 상태 번호와 상태별 고정 안내뿐(본문·statusText 없음), 재시도 없음.
  const hints = {
    400: "Google API 오류 400. 요청 값(ID·범위)을 확인하세요.",
    403: "Google API 오류 403. Google이 요청을 거부했습니다. 접근 권한이나 사용 한도를 확인하세요.",
    404: "Google API 오류 404. 파일이나 시트를 찾지 못했습니다.",
    429: "Google API 오류 429. 요청이 많습니다. 잠시 뒤 다시 시도하세요.",
    500: "Google API 오류 500.",
  };
  for (const [status, message] of Object.entries(hints)) {
    c = install({ fetchReply: () => new Response("가".repeat(400), { status: Number(status), statusText: "Some Status Text" }) });
    await assert.rejects(auth.googleFetch("/v4/x"), (err) => {
      assert.equal(err.message, message);
      return true;
    });
    assert.deepEqual(c.removeCached, []);
    assert.equal(c.fetch.length, 1);
    assert.deepEqual(c.getAuthToken, [false]);
  }
});

// #319 ①의 리뷰에서 넘어온 보강: U5는 성공 분기 뒤에 대역을 바꿔 알림 저장 0회를 실패 분기에서만 본다.
test("U5b getGoogleConnectionState: 조용한 토큰이 성공한 분기에서도 알림을 저장하지 않는다", async () => {
  const c = install();
  assert.deepEqual(await auth.getGoogleConnectionState(), { configured: true, connected: true, clientId: FAKE_CLIENT_ID });
  await tick();
  assert.deepEqual(c.getAuthToken, [false]);
  assert.deepEqual(c.storageSet, [], "성공한 상태 조회는 알림을 쓰지 않는다(쓰면 설정 화면이 다시 조회한다)");
  assert.deepEqual(c.removeCached, []);
  assert.equal(c.fetch.length, 0);
});

// ---- #319 ④: 401 재시도·오류 문구·시간 제한·중단·연결 끊기 ----

const REAUTH = "Google 인증이 만료됐습니다. 설정에서 'Google 연결'을 다시 눌러 주세요.";
const NO_RESPONSE = "Google 응답을 받지 못했습니다. 쓰기 요청이었다면 반영됐는지 확인한 뒤 다시 시도하세요.";
const UNREADABLE = "Google 응답을 읽지 못했습니다. 쓰기 요청이었다면 반영됐는지 확인한 뒤 다시 시도하세요.";
const CHANGED = "Google 연결이 바뀌어 멈췄습니다. 다시 시도하세요.";
const DISCONNECTING = "Google 연결을 끊는 중이라 보내지 않았습니다.";
const DISCONNECTED = "Google 연결을 해제해 보내지 않았습니다. 다시 쓰려면 설정에서 'Google 연결'을 눌러 주세요.";
const CONNECT_DURING = "Google 연결을 끊는 중입니다. 해제가 끝난 뒤 'Google 연결'을 다시 눌러 주세요.";
const CONNECT_STALE = "연결하는 사이 연결 해제가 있어 이 연결은 쓰지 않았습니다. 'Google 연결'을 다시 눌러 주세요.";
const MARK_NOT_CLEARED = "Google 로그인은 됐지만 연결 해제 상태를 지우지 못했습니다. 'Google 연결'을 다시 눌러 주세요.";
const MARK_NOT_SAVED = "연결 해제 상태를 저장하지 못했습니다. 설정에서 '연결 해제'를 다시 눌러 주세요.";
const ABORTED = "중단되어 다시 보내지 않았습니다.";
const NOT_SENT = "중단되어 보내지 않았습니다.";
const unauthorized = () => new Response('{"error":{"status":"UNAUTHENTICATED"}}', { status: 401, statusText: "Unauthorized" });
const bearer = (call) => new Headers(call.init.headers).get("Authorization");
const apiCalls = (c) => c.fetch.filter((f) => !f.url.startsWith("https://oauth2.googleapis.com/"));
const rejectsWith = (p, message) =>
  assert.rejects(p, (err) => {
    assert.equal(err.message, message);
    return true;
  });
// 풀 때까지 기다리는 값. hold.promise를 기다리게 하고 hold.open(v)로 푼다.
function gate() {
  let open;
  const promise = new Promise((r) => (open = r));
  return { promise, open };
}
// 헤더가 오지 않는 요청 / 헤더 뒤 본문이 멈춘 응답. 실제 fetch처럼 요청 신호와 이어져 있다(abort되면 끝난다).
const neverResponds = (init) =>
  new Promise((_, reject) => {
    const fail = () => reject(new DOMException("aborted", "AbortError"));
    if (init.signal.aborted) fail();
    else init.signal.addEventListener("abort", fail, { once: true });
  });
function stalledBody(init, status = 200) {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"partial":'));
      const fail = () => controller.error(new DOMException("aborted", "AbortError"));
      if (init.signal.aborted) fail();
      else init.signal.addEventListener("abort", fail, { once: true });
    },
  });
  return new Response(stream, { status });
}
test.afterEach(() => auth.setGoogleFetchLimitForTest());
// 시험마다 워커 메모리(#335 해제 세대)를 비운다.
test.beforeEach(() => auth.resetGoogleAuthMemoryForTest());

test("G1 두 번째도 401이면 거기서 멈춘다: 요청 2회, 두 토큰 모두 캐시에서 지우고 다시 연결 안내", async () => {
  const c = install({ tokenReply: (_i, n) => (n === 1 ? FAKE_TOKEN : FAKE_TOKEN_2), fetchReply: unauthorized });
  await rejectsWith(auth.googleFetch("/v4/x"), REAUTH);
  assert.equal(c.fetch.length, 2);
  assert.deepEqual(c.removeCached, [FAKE_TOKEN, FAKE_TOKEN_2]);
  assert.deepEqual(c.getAuthToken, [false, false]);
});

test("G2 401 뒤 조용한 재발급이 실패하면 다시 보내지 않는다: 요청 1회, 로그인 창 0회", async () => {
  const c = install({ tokenReply: (_i, n) => (n === 1 ? FAKE_TOKEN : { lastError: "OAuth2 not granted or revoked." }), fetchReply: unauthorized });
  await assert.rejects(auth.googleFetch("/v4/x"), (err) => {
    assert.equal(err.message, REAUTH);
    assert.equal(err.message.includes("OAuth2 not granted"), false, "재발급 실패의 원인 글은 넣지 않는다");
    return true;
  });
  assert.equal(c.fetch.length, 1);
  assert.deepEqual(c.getAuthToken, [false, false]);
  assert.equal(c.getAuthToken.includes(true), false);
  assert.deepEqual(c.removeCached, [FAKE_TOKEN]);
});

test("G3 401 뒤 같은 토큰 문자열이 다시 와도 한 번은 다시 보낸다: 요청은 정확히 2회", async () => {
  let n = 0;
  const c = install({ fetchReply: () => (++n === 1 ? unauthorized() : new Response("{}", { status: 200 })) });
  const res = await auth.googleFetch("/v4/x");
  assert.equal(res.status, 200);
  assert.equal(c.fetch.length, 2);
  assert.equal(bearer(c.fetch[0]), bearer(c.fetch[1]));
  // 계속 401이어도 세 번째는 없다.
  const c2 = install({ fetchReply: unauthorized });
  await rejectsWith(auth.googleFetch("/v4/x"), REAUTH);
  assert.equal(c2.fetch.length, 2);
});

test("G4 401이 아닌 실패는 다시 보내지 않는다: 500·429·연결 실패 모두 요청 1회", async () => {
  for (const status of [500, 429, 403]) {
    const c = install({ fetchReply: () => new Response("x", { status }) });
    await assert.rejects(auth.googleFetch("/v4/x", { method: "POST", body: "{}" }));
    assert.equal(c.fetch.length, 1, `${status}: 재시도 없음`);
    assert.deepEqual(c.getAuthToken, [false]);
  }
  const c = install({
    fetchReply: () => {
      throw new TypeError("Failed to fetch");
    },
  });
  await assert.rejects(auth.googleFetch("/v4/x", { method: "POST", body: "{}" }));
  assert.equal(c.fetch.length, 1, "연결 실패: 재시도 없음");
});

test("G5 401 재시도는 본문 없는 조회와 문자열 본문 쓰기 모두 같은 메서드·주소·본문으로 다시 보낸다", async () => {
  for (const init of [undefined, { method: "PUT", body: '{"values":[["a"]]}' }, { method: "POST", body: '{"values":[["b"]]}', headers: { "Content-Type": "application/json" } }]) {
    let n = 0;
    const c = install({ tokenReply: (_i, k) => (k === 1 ? FAKE_TOKEN : FAKE_TOKEN_2), fetchReply: () => (++n === 1 ? unauthorized() : new Response('{"ok":1}', { status: 200 })) });
    const res = await auth.googleFetch("/v4/x", init);
    assert.equal(res.status, 200);
    assert.equal(c.fetch.length, 2);
    assert.equal(c.fetch[1].url, c.fetch[0].url);
    assert.equal(c.fetch[1].init.method, c.fetch[0].init.method);
    assert.equal(c.fetch[1].init.body, c.fetch[0].init.body);
    assert.equal(c.fetch[1].init.body, init?.body);
    assert.equal(new Headers(c.fetch[1].init.headers).get("Content-Type"), new Headers(c.fetch[0].init.headers).get("Content-Type"));
    assert.equal(bearer(c.fetch[1]), `Bearer ${FAKE_TOKEN_2}`);
  }
  // 다시 쓸 수 없는 본문(스트림 등)은 다시 보내지 않는다.
  const c = install({ fetchReply: unauthorized });
  await rejectsWith(auth.googleFetch("/v4/x", { method: "POST", body: new Blob(["x"]) }), REAUTH);
  assert.equal(c.fetch.length, 1);
  assert.deepEqual(c.getAuthToken, [false], "재발급도 하지 않는다");
});

test("G6 오류에 응답 원문을 넣지 않는다: 실패 응답의 본문·statusText, 깨진 JSON의 본문 모두 없다", async () => {
  const MARK = "LEAK_MARK_VALUE";
  const body = JSON.stringify({ error: { code: 400, status: MARK, message: `Unable to parse range: ${MARK}` } });
  for (const status of [400, 403, 404, 429, 500, 503]) {
    install({ fetchReply: () => new Response(body, { status, statusText: MARK }) });
    await assert.rejects(auth.googleFetch("/v4/x"), (err) => {
      assert.equal(err.message.includes(MARK), false, `${status}: 본문·statusText의 글자가 없다`);
      assert.equal(err.message.includes("Unable to parse"), false);
      assert.match(err.message, new RegExp(`^Google API 오류 ${status}\\.`));
      return true;
    });
  }
  // 401(재시도 뒤에도)도 고정 문구뿐이다.
  install({ fetchReply: () => new Response(body, { status: 401, statusText: MARK }) });
  await rejectsWith(auth.googleFetch("/v4/x"), REAUTH);

  // 성공 응답인데 JSON이 아니면 고정 문구(파싱 오류의 글에는 본문 앞부분이 들어갈 수 있다).
  for (const broken of [`${MARK} not json`, `{"a": ${MARK}`, ""]) {
    const c = install({ fetchReply: () => new Response(broken, { status: 200 }) });
    await assert.rejects(auth.googleJson("/v4/x"), (err) => {
      assert.equal(err.message, UNREADABLE);
      return true;
    });
    assert.equal(c.fetch.length, 1);
  }
  // 정상 JSON은 그대로 읽는다.
  install({ fetchReply: () => new Response('{"files":[1]}', { status: 200 }) });
  assert.deepEqual(await auth.googleJson("/v4/x"), { files: [1] });
});

test("G7 시간 제한: 헤더가 오지 않거나 200 헤더 뒤 본문이 멈추면 고정 문구로 실패하고 요청 신호가 abort된다", async () => {
  auth.setGoogleFetchLimitForTest(30);
  let c = install({ fetchReply: (_url, init) => neverResponds(init) });
  await rejectsWith(auth.googleFetch("/v4/x"), NO_RESPONSE);
  assert.equal(c.fetch.length, 1);
  assert.equal(c.fetch[0].init.signal.aborted, true);

  c = install({ fetchReply: (_url, init) => stalledBody(init) });
  await rejectsWith(auth.googleFetch("/v4/x"), NO_RESPONSE);
  assert.equal(c.fetch.length, 1);
  assert.equal(c.fetch[0].init.signal.aborted, true, "본문 읽기도 제한 안에 든다");

  // 제한 안에 끝난 응답은 호출자가 읽을 때 더 기다리지 않는다(본문을 이미 다 받았다).
  auth.setGoogleFetchLimitForTest();
  c = install({ fetchReply: () => new Response("본문", { status: 200, headers: { "content-length": "6" } }) });
  const res = await auth.googleFetch("/v4/x");
  assert.equal(c.fetch[0].init.signal.aborted, false);
  assert.equal(res.headers.get("content-length"), "6");
  assert.equal(new TextDecoder().decode(await res.arrayBuffer()), "본문");
});

test("G8 연결 실패의 오류는 고정 문구다(fetch가 던진 글이 없다)", async () => {
  install({
    fetchReply: () => {
      throw new TypeError("Failed to fetch: net::ERR_NAME_NOT_RESOLVED https://www.googleapis.com/v4/x");
    },
  });
  await rejectsWith(auth.googleFetch("/v4/x"), NO_RESPONSE);
});

test("G9 쓰기에서 시간 초과·본문 정지·깨진 JSON은 다시 보내지 않는다(이미 반영됐을 수 있다)", async () => {
  auth.setGoogleFetchLimitForTest(30);
  for (const init of [{ method: "POST", body: '{"values":[]}' }, { method: "PUT", body: '{"values":[]}' }]) {
    let c = install({ fetchReply: (_url, i) => neverResponds(i) });
    await rejectsWith(auth.googleJson("/v4/x", init), NO_RESPONSE);
    assert.equal(c.fetch.length, 1, `${init.method} 시간 초과: 재전송 0회`);
    c = install({ fetchReply: (_url, i) => stalledBody(i) });
    await rejectsWith(auth.googleJson("/v4/x", init), NO_RESPONSE);
    assert.equal(c.fetch.length, 1, `${init.method} 본문 정지: 재전송 0회`);
    c = install({ fetchReply: () => new Response("not json", { status: 200 }) });
    await rejectsWith(auth.googleJson("/v4/x", init), UNREADABLE);
    assert.equal(c.fetch.length, 1, `${init.method} 깨진 JSON: 재전송 0회`);
    assert.deepEqual(c.getAuthToken, [false]);
  }
});

test("G10 폐기 요청이 시간 초과여도 연결 해제는 끝나고 알림은 한 번", async () => {
  auth.setGoogleFetchLimitForTest(30);
  const c = install({ fetchReply: (_url, init) => neverResponds(init) });
  await auth.clearGoogleToken();
  await tick();
  assert.equal(c.fetch.length, 1);
  assert.equal(c.fetch[0].init.signal.aborted, true);
  assert.deepEqual(c.removeCached, [FAKE_TOKEN]);
  assert.deepEqual(c.storageSet, [[VERSION_KEY]]);
});

test("G11 401 뒤 재발급을 기다리는 사이 중단되면 다시 보내지 않는다(쓰기 1회뿐), 신호가 없거나 중단되지 않았으면 다시 보낸다", async () => {
  const sheets = await import("../src/background/google/sheets.ts");
  // 재발급(getAuthToken 두 번째 호출)을 보류하는 대역: tokenReply 대신 identity를 직접 감싼다.
  const withHeldReissue = () => {
    const c = install({ fetchReply: unauthorized });
    const hold = gate();
    const orig = globalThis.chrome.identity.getAuthToken;
    let n = 0;
    globalThis.chrome.identity.getAuthToken = (o, cb) => {
      if (++n === 1) return orig(o, cb);
      c.getAuthToken.push(o.interactive);
      hold.promise.then(() => cb(FAKE_TOKEN_2));
    };
    return { c, hold };
  };
  const untilReissueAsked = async (c) => {
    for (let i = 0; i < 50 && c.getAuthToken.length < 2; i++) await tick();
    assert.equal(c.getAuthToken.length, 2, "재발급을 요청함");
  };

  // googleFetch 직접: POST 401 → 재발급 보류 → 중단 → 풀어도 두 번째 요청 없음.
  {
    const { c, hold } = withHeldReissue();
    const ac = new AbortController();
    const p = auth.googleFetch("/v4/x", { method: "POST", body: "{}" }, { signal: ac.signal });
    const settled = rejectsWith(p, ABORTED);
    await untilReissueAsked(c);
    ac.abort();
    hold.open();
    await settled;
    assert.equal(c.fetch.length, 1, "쓰기 요청은 최초 1회뿐");
  }
  // 첫 요청의 응답을 기다리는 사이 중단됐으면(401을 받기 전) 재발급도 하지 않는다.
  {
    const api = gate();
    const c = install({ fetchReply: () => api.promise });
    const ac = new AbortController();
    const settled = rejectsWith(auth.googleFetch("/v4/x", { method: "POST", body: "{}" }, { signal: ac.signal }), ABORTED);
    for (let i = 0; i < 50 && c.fetch.length < 1; i++) await tick();
    ac.abort();
    api.open(unauthorized());
    await settled;
    assert.equal(c.fetch.length, 1);
    assert.deepEqual(c.getAuthToken, [false]);
  }
  // 보내기 전에 이미 중단됐거나 첫 토큰을 기다리는 사이 중단되면 쓰기 요청을 한 번도 보내지 않는다.
  {
    const c = install();
    const ac = new AbortController();
    ac.abort();
    await rejectsWith(sheets.appendRows("sheet-id", "A1", [["a"]], ac.signal), NOT_SENT);
    assert.equal(c.fetch.length, 0, "이미 중단: 전송 0회");

    const c2 = install();
    const hold = gate();
    globalThis.chrome.identity.getAuthToken = (o, cb) => {
      c2.getAuthToken.push(o.interactive);
      hold.promise.then(() => cb(FAKE_TOKEN));
    };
    const ac2 = new AbortController();
    const settled = rejectsWith(sheets.writeRange("sheet-id", "A1", [["a"]], ac2.signal), NOT_SENT);
    await tick();
    ac2.abort();
    hold.open();
    await settled;
    assert.equal(c2.fetch.length, 0, "토큰 대기 중 중단: 전송 0회");
  }
  // 시트 쓰기 두 함수(범위 쓰기·Markdown 표 쓰기가 타는 writeRange, 행 추가 appendRows)가 신호를 끝까지 넘긴다.
  for (const [what, write] of [
    ["appendRows", (signal) => sheets.appendRows("sheet-id", "A1", [["a"]], signal)],
    ["writeRange", (signal) => sheets.writeRange("sheet-id", "A1:B2", [["a"]], signal)],
  ]) {
    const { c, hold } = withHeldReissue();
    const ac = new AbortController();
    const settled = rejectsWith(write(ac.signal), ABORTED);
    await untilReissueAsked(c);
    ac.abort();
    hold.open();
    await settled;
    assert.equal(c.fetch.length, 1, `${what}: 쓰기 요청은 최초 1회뿐`);
    assert.equal(c.fetch[0].init.method, what === "appendRows" ? "POST" : "PUT");
  }
  // 신호를 주지 않았거나 중단되지 않았으면 다시 보낸다.
  for (const signal of [undefined, new AbortController().signal]) {
    let n = 0;
    const c = install({ fetchReply: () => (++n === 1 ? unauthorized() : new Response('{"updates":{"updatedRows":1,"updatedRange":"A1"}}', { status: 200 })) });
    assert.deepEqual(await sheets.appendRows("sheet-id", "A1", [["a"]], signal), { appendedRows: 1, updatedRange: "A1" });
    assert.equal(c.fetch.length, 2);
  }
});

test("G12 연결을 끊은 뒤·끊는 중에 시작한 요청은 401이어도 재발급·재전송하지 않는다", async () => {
  // 대역 하나로 API 요청과 폐기 요청을 따로 보류한다.
  const setup = () => {
    const api = gate();
    const revoke = gate();
    const c = install({
      fetchReply: (url) => (url.startsWith("https://oauth2.googleapis.com/") ? revoke.promise : api.promise),
    });
    return { c, api, revoke };
  };
  const untilApiSent = async (c, n = 1) => {
    for (let i = 0; i < 50 && apiCalls(c).length < n; i++) await tick();
    assert.equal(apiCalls(c).length, n, "API 요청이 나감");
  };
  const post = () => auth.googleFetch("/v4/x", { method: "POST", body: "{}" });

  // (가) 요청을 시작한 뒤 끊기 → 재연결이 끝나고 나서 그 요청에 401.
  {
    const { c, api, revoke } = setup();
    const settled = rejectsWith(post(), CHANGED);
    await untilApiSent(c);
    revoke.open(new Response("{}", { status: 200 }));
    await auth.clearGoogleToken();
    await auth.connectGoogle();
    const tokenCallsBefore = c.getAuthToken.filter((i) => i === false).length;
    api.open(unauthorized());
    await settled;
    assert.equal(apiCalls(c).length, 1, "(가) API 요청은 최초 1회뿐");
    assert.equal(c.getAuthToken.filter((i) => i === false).length, tokenCallsBefore, "(가) 401 뒤 조용한 재발급 0회");
  }
  // (나)·(다) 끊기를 시작해 폐기 응답을 기다리는 사이 시작한 요청은 #335부터 첫 요청도 보내지 않는다(G16). 그 사이 재연결해도 같다.
  {
    const { c, revoke } = setup();
    const clearing = auth.clearGoogleToken();
    for (let i = 0; i < 50 && c.fetch.length < 1; i++) await tick();
    assert.equal(c.fetch.length, 1, "폐기 요청이 나가 보류됨");
    await rejectsWith(post(), DISCONNECTING);
    assert.equal(apiCalls(c).length, 0, "(나) 끊는 중에 시작한 요청은 첫 요청도 0회");
    await rejectsWith(auth.connectGoogle(), CONNECT_DURING);
    assert.equal(c.getAuthToken.includes(true), false, "(다) 끊는 중에는 로그인 창을 열지 않는다");
    await rejectsWith(post(), DISCONNECTING);
    assert.equal(apiCalls(c).length, 0, "(다) 끊기가 끝나지 않았으면 재연결을 시도해도 0회");
    revoke.open(new Response("{}", { status: 200 }));
    await clearing;
  }
  // (라) 재발급을 기다리는 사이 끊으면 두 번째 요청을 보내지 않는다.
  {
    const c = install({ fetchReply: (url) => (url.startsWith("https://oauth2.googleapis.com/") ? new Response("{}", { status: 200 }) : unauthorized()) });
    const hold = gate();
    const orig = globalThis.chrome.identity.getAuthToken;
    let n = 0;
    globalThis.chrome.identity.getAuthToken = (o, cb) => {
      if (++n !== 2) return orig(o, cb);
      c.getAuthToken.push(o.interactive);
      hold.promise.then(() => cb(FAKE_TOKEN_2));
    };
    const settled = rejectsWith(post(), CHANGED);
    for (let i = 0; i < 50 && c.getAuthToken.length < 2; i++) await tick();
    await auth.clearGoogleToken();
    hold.open();
    await settled;
    assert.equal(apiCalls(c).length, 1, "(라) API 요청은 최초 1회뿐");
  }
  // 끊기가 없으면(앞의 끊기는 모두 끝났다) 다시 보낸다 — 끊기 수가 0으로 돌아왔는지도 함께 본다.
  {
    let n = 0;
    const c = install({ fetchReply: () => (++n === 1 ? unauthorized() : new Response("{}", { status: 200 })) });
    const res = await post();
    assert.equal(res.status, 200);
    assert.equal(c.fetch.length, 2);
  }
});

test("G13 요청이 도는 사이 Chrome 프로필의 로그인 상태가 바뀌면(다른 계정일 수 있다) 401이어도 재발급·재전송하지 않는다", async () => {
  const drive = await import("../src/background/google/drive.ts");
  // (가) 첫 요청의 응답을 기다리는 사이 계정이 바뀜 → 401 → 재발급 0회, 요청 1회. 다른 계정의 토큰(FAKE_TOKEN_2)으로는 나가지 않는다.
  {
    const api = gate();
    const c = install({ tokenReply: (_i, n) => (n === 1 ? FAKE_TOKEN : FAKE_TOKEN_2), fetchReply: () => api.promise });
    const settled = rejectsWith(drive.listRecent(undefined, 5), CHANGED);
    for (let i = 0; i < 50 && c.fetch.length < 1; i++) await tick();
    assert.equal(c.signInListeners.length, 1, "요청을 보내기 전에 감시를 건다");
    c.signInChanged();
    api.open(unauthorized());
    await settled;
    assert.equal(c.fetch.length, 1);
    assert.deepEqual(c.getAuthToken, [false], "401 뒤 재발급 0회");
    assert.equal(c.fetch.some((f) => bearer(f) === `Bearer ${FAKE_TOKEN_2}`), false);
  }
  // (나) 재발급을 기다리는 사이 계정이 바뀜 → 다시 받은 토큰으로 보내지 않는다.
  {
    const c = install({ fetchReply: unauthorized });
    const hold = gate();
    const orig = globalThis.chrome.identity.getAuthToken;
    let n = 0;
    globalThis.chrome.identity.getAuthToken = (o, cb) => {
      if (++n === 1) return orig(o, cb);
      c.getAuthToken.push(o.interactive);
      hold.promise.then(() => cb(FAKE_TOKEN_2));
    };
    const settled = rejectsWith(auth.googleFetch("/v4/x", { method: "POST", body: "{}" }), CHANGED);
    for (let i = 0; i < 50 && c.getAuthToken.length < 2; i++) await tick();
    c.signInChanged();
    hold.open();
    await settled;
    assert.equal(c.fetch.length, 1, "두 번째 요청 0회");
  }
  // (다) 로그인 상태 변화를 볼 수 없으면(이벤트 없음) 같은 계정인지 확인할 수 없다 → 다시 보내지 않는다.
  {
    const c = install({ signInEvent: false, fetchReply: unauthorized });
    await rejectsWith(auth.googleFetch("/v4/x"), REAUTH);
    assert.equal(c.fetch.length, 1);
    assert.deepEqual(c.getAuthToken, [false]);
    assert.deepEqual(c.removeCached, [FAKE_TOKEN], "401을 받은 토큰은 캐시에서 지운다");
  }
  // (라) 요청 전의 변화는 상관없다: 변화가 없던 요청은 다시 보낸다. 감시는 identity마다 한 번만 건다.
  {
    let n = 0;
    const c = install({ fetchReply: () => (++n === 1 ? unauthorized() : new Response("{}", { status: 200 })) });
    c.signInChanged();
    assert.equal((await auth.googleFetch("/v4/x")).status, 200);
    c.signInChanged();
    n = 0;
    assert.equal((await auth.googleFetch("/v4/x")).status, 200);
    assert.equal(c.fetch.length, 4);
    assert.equal(c.signInListeners.length, 1, "같은 identity에는 감시를 한 번만 건다");
  }
});

test("G14 설정의 연결 시도와 겹친 요청은 401이어도 재발급·재전송하지 않는다(로그인 창에서 다른 계정을 골랐을 수 있다)", async () => {
  const post = () => auth.googleFetch("/v4/x", { method: "POST", body: "{}" });
  // (가) 요청을 시작한 뒤 연결(끊기 없이)이 끝나고 나서 401. 로그인 상태 변화 이벤트는 없다.
  {
    const api = gate();
    const c = install({ tokenReply: (interactive) => (interactive ? FAKE_TOKEN_2 : FAKE_TOKEN), fetchReply: () => api.promise });
    const settled = rejectsWith(post(), CHANGED);
    for (let i = 0; i < 50 && c.fetch.length < 1; i++) await tick();
    await auth.connectGoogle();
    const silentBefore = c.getAuthToken.filter((i) => i === false).length;
    api.open(unauthorized());
    await settled;
    assert.equal(c.fetch.length, 1, "(가) 요청은 최초 1회뿐");
    assert.equal(c.getAuthToken.filter((i) => i === false).length, silentBefore, "(가) 401 뒤 조용한 재발급 0회");
  }
  // (나) 로그인 창이 열려 있는 동안(연결이 끝나지 않음) 시작한 요청.
  {
    const c = install({ fetchReply: unauthorized });
    const login = gate();
    const orig = globalThis.chrome.identity.getAuthToken;
    globalThis.chrome.identity.getAuthToken = (o, cb) => {
      if (!o.interactive) return orig(o, cb);
      c.getAuthToken.push(true);
      login.promise.then(() => cb(FAKE_TOKEN_2));
    };
    const connecting = auth.connectGoogle();
    await tick();
    await rejectsWith(post(), CHANGED);
    assert.equal(c.fetch.length, 1, "(나) 요청은 최초 1회뿐");
    assert.deepEqual(c.getAuthToken.filter((i) => i === false), [false], "(나) 재발급 0회");
    login.open();
    await connecting;
  }
  // (다) 실패한 연결 시도(창을 닫음)와 겹친 요청도 같다. 연결이 끝난 뒤 시작한 요청은 다시 보낸다(진행 중 수가 0으로 돌아온다).
  {
    const api = gate();
    const c = install({ tokenReply: (interactive) => (interactive ? { lastError: "The user did not approve access." } : FAKE_TOKEN), fetchReply: () => api.promise });
    const settled = rejectsWith(post(), CHANGED);
    for (let i = 0; i < 50 && c.fetch.length < 1; i++) await tick();
    await assert.rejects(auth.connectGoogle());
    api.open(unauthorized());
    await settled;
    assert.equal(c.fetch.length, 1);
    let n = 0;
    const c2 = install({ fetchReply: () => (++n === 1 ? unauthorized() : new Response("{}", { status: 200 })) });
    assert.equal((await post()).status, 200);
    assert.equal(c2.fetch.length, 2);
  }
});

test("G15 연결 해제 로그: 폐기 요청이 성공 응답일 때만 revoked, 실패 응답·응답 없음은 revoke_unconfirmed", async () => {
  const seen = [];
  const realLog = console.log;
  const realWarn = console.warn;
  console.log = (...a) => seen.push(String(a[0]));
  console.warn = (...a) => seen.push(String(a[0]));
  try {
    install();
    await auth.clearGoogleToken();
    assert.deepEqual(seen.filter((l) => l.includes("google:disconnect:")), ["[SBP google:disconnect:revoked]"]);
    for (const fetchReply of [
      () => new Response("x", { status: 500 }),
      () => {
        throw new TypeError("Failed to fetch");
      },
    ]) {
      seen.length = 0;
      const c = install({ fetchReply });
      await auth.clearGoogleToken();
      assert.deepEqual(seen.filter((l) => l.includes("google:disconnect:")), ["[SBP google:disconnect:revoke_unconfirmed]"]);
      assert.deepEqual(c.removeCached, [FAKE_TOKEN], "로컬 캐시는 지운다");
    }
    assert.equal(seen.join("\n").includes(FAKE_TOKEN), false, "로그에 토큰이 없다");
  } finally {
    console.log = realLog;
    console.warn = realWarn;
  }
});

// ---- #335: 연결 해제가 시작되면 다시 연결할 때까지 첫 요청도 보내지 않는다 ----

test("G16 해제가 진행 중이면 시트·드라이브(Docs 내보내기 포함) 요청을 하나도 보내지 않고 토큰도 받지 않으며, 끝난 뒤에도 다시 연결할 때까지 막는다", async () => {
  const sheets = await import("../src/background/google/sheets.ts");
  const drive = await import("../src/background/google/drive.ts");
  const revoke = gate();
  const c = install({ fetchReply: (url) => (url.startsWith("https://oauth2.googleapis.com/") ? revoke.promise : new Response("{}", { status: 200 })) });
  const clearing = auth.clearGoogleToken();
  for (let i = 0; i < 50 && c.fetch.length < 1; i++) await tick();
  assert.equal(c.fetch.length, 1, "폐기 요청이 나가 보류됨");
  assert.equal(c.order[0], "markSet", "토큰을 지우기 전에 해제 표시를 남긴다");
  const all = [
    ["listSheets", () => sheets.listSheets("sheet-id")],
    ["readRange", () => sheets.readRange("sheet-id", "A1")],
    ["writeRange", () => sheets.writeRange("sheet-id", "A1", [["a"]])],
    ["appendRows", () => sheets.appendRows("sheet-id", "A1", [["a"]])],
    ["searchFiles", () => drive.searchFiles("q", 5)],
    ["listRecent", () => drive.listRecent(undefined, 5)],
    ["exportFile", () => drive.exportFile("doc-id", "txt", 100)],
  ];
  const tokenCalls = c.getAuthToken.length;
  for (const [what, call] of all) {
    await rejectsWith(call(), DISCONNECTING);
    assert.equal(apiCalls(c).length, 0, `${what}: 해제 중 전송 0회`);
  }
  assert.equal(typeof c.local.get(MARK_KEY), "number", "해제 표시는 시각(숫자)뿐이다(토큰을 담지 않는다)");
  revoke.open(new Response("{}", { status: 200 }));
  await clearing;
  // 해제가 끝난 뒤에도(Chrome이 조용히 토큰을 내줘도) 다시 연결할 때까지 보내지 않는다.
  for (const [what, call] of all) {
    await rejectsWith(call(), DISCONNECTED);
    assert.equal(apiCalls(c).length, 0, `${what}: 해제 뒤 전송 0회`);
  }
  assert.equal(c.getAuthToken.length, tokenCalls, "막힌 요청은 토큰도 받지 않는다");
  await auth.connectGoogle();
  assert.equal(markBlocks(c.local), false, "연결이 성공하면 그 해제 세대를 다시 연결했다고 남긴다");
  await drive.listRecent(undefined, 5);
  assert.equal(apiCalls(c).length, 1, "다시 연결한 뒤에는 보낸다");
});

test("G17 요청과 해제가 겹치면: 토큰·표시를 기다리는 사이 해제가 시작된 요청은 보내지 않는다", async () => {
  // (가) 토큰을 기다리는 사이 해제 시작 → 토큰이 와도 보내지 않는다(쓰기 0회).
  {
    const c = install();
    const hold = gate();
    const orig = globalThis.chrome.identity.getAuthToken;
    let n = 0;
    globalThis.chrome.identity.getAuthToken = (o, cb) => {
      if (++n !== 1) return orig(o, cb);
      c.getAuthToken.push(o.interactive);
      hold.promise.then(() => cb(FAKE_TOKEN));
    };
    const settled = rejectsWith(auth.googleFetch("/v4/x", { method: "POST", body: "{}" }), DISCONNECTING);
    for (let i = 0; i < 50 && c.getAuthToken.length < 1; i++) await tick();
    const clearing = auth.clearGoogleToken();
    hold.open();
    await settled;
    await clearing;
    assert.equal(apiCalls(c).length, 0, "(가) 쓰기 요청 0회");
  }
  // (나) 해제 표시를 읽는 사이 해제 시작 → 보내지 않고 '끊는 중' 안내.
  {
    const local = new Map();
    const read = gate();
    let held = true;
    const c = install({
      local,
      localGet: async (key) => {
        if (held) {
          held = false;
          await read.promise;
        }
        return local.has(key) ? { [key]: local.get(key) } : {};
      },
    });
    const settled = rejectsWith(auth.googleFetch("/v4/x"), DISCONNECTING);
    await tick();
    const clearing = auth.clearGoogleToken();
    await tick();
    read.open();
    await settled;
    await clearing;
    assert.equal(apiCalls(c).length, 0, "(나) 요청 0회");
  }
  // (다) 해제 시작 전에 이미 나간 요청은 끊지 않고, 401이면 다시 보내지 않는다(#319 그대로).
  {
    const api = gate();
    const c = install({ fetchReply: (url) => (url.startsWith("https://oauth2.googleapis.com/") ? new Response("{}", { status: 200 }) : api.promise) });
    const settled = rejectsWith(auth.googleFetch("/v4/x", { method: "POST", body: "{}" }), CHANGED);
    for (let i = 0; i < 50 && apiCalls(c).length < 1; i++) await tick();
    await auth.clearGoogleToken();
    api.open(unauthorized());
    await settled;
    assert.equal(apiCalls(c).length, 1, "(다) 첫 요청 1회, 재전송 0회");
  }
  // (라) 해제 두 개가 겹쳐도 둘 다 끝난 뒤 다시 연결할 때까지 막는다.
  {
    const revokes = [];
    const c = install({
      fetchReply: (url) => {
        if (!url.startsWith("https://oauth2.googleapis.com/")) return new Response("{}", { status: 200 });
        const g = gate();
        revokes.push(g);
        return g.promise;
      },
    });
    const first = auth.clearGoogleToken();
    const second = auth.clearGoogleToken();
    for (let i = 0; i < 50 && revokes.length < 2; i++) await tick();
    revokes[0].open(new Response("{}", { status: 200 }));
    await first;
    await rejectsWith(auth.googleFetch("/v4/x"), DISCONNECTING);
    revokes[1].open(new Response("{}", { status: 200 }));
    await second;
    await rejectsWith(auth.googleFetch("/v4/x"), DISCONNECTED);
    await auth.connectGoogle();
    await auth.googleFetch("/v4/x");
    assert.equal(apiCalls(c).length, 1, "(라) 다시 연결한 뒤에만 보낸다");
  }
});

test("G18 연결 시도와 해제가 겹치면 그 연결로 해제를 무르지 않는다", async () => {
  // (가) 로그인 창이 열린 사이 해제가 시작·완료 → 로그인이 끝나도 연결 실패로 알리고 계속 막는다.
  {
    const c = install();
    const login = gate();
    const orig = globalThis.chrome.identity.getAuthToken;
    globalThis.chrome.identity.getAuthToken = (o, cb) => {
      if (!o.interactive) return orig(o, cb);
      c.getAuthToken.push(true);
      login.promise.then(() => cb(FAKE_TOKEN_2));
    };
    const connecting = rejectsWith(auth.connectGoogle(), CONNECT_STALE);
    await tick();
    await auth.clearGoogleToken();
    login.open();
    await connecting;
    assert.equal(markBlocks(c.local), true, "(가) 표시가 남는다");
    await rejectsWith(auth.googleFetch("/v4/x"), DISCONNECTED);
    assert.equal(apiCalls(c).length, 0);
    globalThis.chrome.identity.getAuthToken = orig;
    await auth.connectGoogle();
    await auth.googleFetch("/v4/x");
    assert.equal(apiCalls(c).length, 1, "(가) 해제 뒤에 시작한 연결은 푼다");
  }
  // (나) 해제가 진행 중이면 연결을 시작하지 않는다(로그인 창 없음) — 폐기가 먼저 끝나도 그 연결이 해제를 무르지 않는다.
  {
    const revoke = gate();
    const c = install({ fetchReply: (url) => (url.startsWith("https://oauth2.googleapis.com/") ? revoke.promise : new Response("{}", { status: 200 })) });
    const clearing = auth.clearGoogleToken();
    for (let i = 0; i < 50 && c.fetch.length < 1; i++) await tick();
    await rejectsWith(auth.connectGoogle(), CONNECT_DURING);
    assert.equal(c.getAuthToken.includes(true), false, "(나) 로그인 창을 열지 않는다");
    revoke.open(new Response("{}", { status: 200 }));
    await clearing;
    await rejectsWith(auth.googleFetch("/v4/x"), DISCONNECTED);
    assert.equal(apiCalls(c).length, 0);
  }
  // (다) 실패한 연결(창을 닫음)은 표시를 지우지 않는다.
  {
    const c = install({ local: new Map([[MARK_KEY, 1]]), tokenReply: (interactive) => (interactive ? { lastError: "The user did not approve access." } : FAKE_TOKEN) });
    await assert.rejects(auth.connectGoogle());
    assert.equal(markBlocks(c.local), true);
    await rejectsWith(auth.googleFetch("/v4/x"), DISCONNECTED);
    assert.equal(c.fetch.length, 0);
  }
});

test("G19 해제 도중 서비스 워커 재시작·오프라인·저장 실패", async () => {
  const drive = await import("../src/background/google/drive.ts");
  // (가) 앞 워커가 남긴 표시(이 워커의 메모리에는 해제 기록이 없다) → 보내지 않고 토큰도 받지 않는다. 다시 연결하면 풀린다.
  {
    const c = install({ local: new Map([[MARK_KEY, 1]]) });
    await rejectsWith(drive.listRecent(undefined, 5), DISCONNECTED);
    await rejectsWith(auth.googleFetch("/v4/x", { method: "PUT", body: "{}" }), DISCONNECTED);
    assert.equal(c.fetch.length, 0);
    assert.deepEqual(c.getAuthToken, []);
    await auth.connectGoogle();
    await drive.listRecent(undefined, 5);
    assert.equal(apiCalls(c).length, 1);
  }
  // (나) 오프라인으로 폐기 요청이 실패해도(원격 폐기를 확인하지 못함) Chrome이 토큰을 내줘도 다시 연결할 때까지 보내지 않는다.
  {
    let offline = true;
    const c = install({
      fetchReply: () => {
        if (offline) throw new TypeError("Failed to fetch");
        return new Response("{}", { status: 200 });
      },
    });
    await auth.clearGoogleToken();
    offline = false;
    await rejectsWith(auth.googleFetch("/v4/x", { method: "POST", body: "{}" }), DISCONNECTED);
    assert.equal(apiCalls(c).length, 0, "(나) 쓰기 0회");
  }
  // (다) 표시를 읽지 못하면 보내지 않는다(보내지 않는 쪽).
  {
    const c = install({
      localGet: async () => {
        throw new Error("storage failure");
      },
    });
    await rejectsWith(auth.googleFetch("/v4/x"), DISCONNECTED);
    assert.equal(c.fetch.length, 0);
  }
  // (라) 표시를 저장하지 못하면: 토큰은 지우고 폐기 요청도 보낸 뒤 실패를 알리고, 이 워커에서는 다시 연결할 때까지 막는다.
  {
    const c = install({ markSetFails: true });
    await rejectsWith(auth.clearGoogleToken(), MARK_NOT_SAVED);
    assert.deepEqual(c.removeCached, [FAKE_TOKEN], "(라) 캐시는 지운다");
    assert.equal(c.fetch.length, 1, "(라) 폐기 요청은 보낸다");
    assert.deepEqual(c.storageSet, [[VERSION_KEY]], "(라) 알림 1회");
    // 저장소에 표시가 없어도(새 대역) 이 워커의 메모리 값이 막는다.
    const c2 = install();
    await rejectsWith(auth.googleFetch("/v4/x"), DISCONNECTED);
    assert.equal(c2.fetch.length, 0);
    await auth.connectGoogle();
    await auth.googleFetch("/v4/x");
    assert.equal(c2.fetch.length, 1, "(라) 다시 연결하면 풀린다");
  }
  // (마) 연결은 됐지만 다시 연결 기록을 남기지 못하면 연결 실패로 알리고 계속 막는다.
  {
    const c = install({ local: new Map([[MARK_KEY, 1]]), reconnectSetFails: true });
    await rejectsWith(auth.connectGoogle(), MARK_NOT_CLEARED);
    await rejectsWith(auth.googleFetch("/v4/x"), DISCONNECTED);
    assert.equal(c.fetch.length, 0);
  }
  // (사) 연결의 기록이 늦게 반영되는 사이 해제가 시작되면: 해제는 기다리지 않고 바로 새 세대 번호를 남기고(그 사이 워커가 내려가도
  //     저장소에 표시가 있다), 늦게 반영된 옛 연결의 기록은 옛 번호라 새 해제를 풀지 못한다.
  {
    const hold = gate();
    const c = install({ local: new Map([[MARK_KEY, 1]]), reconnectSetHold: hold.promise });
    const connecting = auth.connectGoogle();
    for (let i = 0; i < 50 && !c.order.includes("reconnectSet"); i++) await tick();
    const clearing = auth.clearGoogleToken();
    assert.deepEqual(c.order.filter((o) => o === "reconnectSet" || o === "markSet"), ["reconnectSet", "markSet"], "(사) 해제는 연결의 기록을 기다리지 않고 바로 저장을 부른다");
    assert.equal(markBlocks(c.local), true, "(사) 옛 기록이 반영되기 전 저장소는 막는 상태다(새 워커가 이 값을 본다)");
    hold.open();
    await rejectsWith(connecting, CONNECT_STALE);
    await clearing;
    assert.equal(markBlocks(c.local), true, "(사) 늦게 반영된 옛 기록으로 새 해제가 풀리지 않는다");
    await rejectsWith(auth.googleFetch("/v4/x", { method: "PUT", body: "{}" }), DISCONNECTED);
    assert.equal(apiCalls(c).length, 0, "(사) 쓰기 0회");
  }
  // (사') 옛 연결의 기록이 새 해제·새 연결보다 늦게 반영돼도 새 연결을 다시 막지 않는다(세대마다 키가 다르다).
  {
    const hold = gate();
    const local = new Map([[MARK_KEY, 1]]);
    const c = install({ local, reconnectSetHold: hold.promise });
    const first = auth.connectGoogle();
    for (let i = 0; i < 50 && !c.order.includes("reconnectSet"); i++) await tick();
    // 첫 연결의 기록이 아직 반영되지 않은 채로(보류) 해제를 마친다 — 대역의 보류는 다음 기록에도 걸리므로 새 대역으로 같은 저장소를 쓴다.
    const c2 = install({ local });
    await auth.clearGoogleToken();
    await auth.connectGoogle();
    assert.equal(markBlocks(local), false, "(사') 새 연결이 새 해제를 풀었다");
    hold.open();
    await rejectsWith(first, CONNECT_STALE);
    assert.equal(markBlocks(local), false, "(사') 옛 기록이 늦게 반영돼도 다시 막지 않는다");
    await auth.googleFetch("/v4/x");
    assert.equal(c2.fetch.filter((f) => !f.url.startsWith("https://oauth2.googleapis.com/")).length, 1);
  }
  // (차) 막힌 상태에서 시작한 요청이 표시를 읽는 사이 다시 연결이 끝나도, 그 연결을 소급하지 않고 보내지 않는다.
  {
    // 앞 경우들이 같은 가짜 세대 번호(1)를 이 워커에서 풀어 두었으므로 메모리를 비운다(실제 번호는 해제마다 다르다).
    auth.resetGoogleAuthMemoryForTest();
    const local = new Map([[MARK_KEY, 1]]);
    const read = gate();
    let first = true;
    const c = install({
      local,
      localGet: async (key) => {
        if (first) {
          first = false;
          await read.promise;
        }
        const out = {};
        for (const k of Array.isArray(key) ? key : [key]) if (local.has(k)) out[k] = local.get(k);
        return out;
      },
    });
    const req = rejectsWith(auth.googleFetch("/v4/x", { method: "PUT", body: "{}" }), DISCONNECTED);
    await tick();
    await auth.connectGoogle();
    assert.equal(markBlocks(local), false, "(차) 연결은 풀었다");
    read.open();
    await req;
    assert.equal(apiCalls(c).length, 0, "(차) 막힌 상태에서 시작한 쓰기 0회");
    await auth.googleFetch("/v4/x");
    assert.equal(apiCalls(c).length, 1, "(차) 연결 뒤에 시작한 요청은 보낸다");
  }
  // (카) 옛 연결의 기록이 실패로 늦게 끝나도(그 사이 새 해제·새 연결이 끝남) 지금 연결을 막지 않고, 옛 연결은 바뀌었다고 알린다.
  {
    const local = new Map([[MARK_KEY, 1]]);
    const hold = gate();
    const c = install({ local, reconnectSetHold: hold.promise, reconnectSetFails: true });
    const old = auth.connectGoogle();
    for (let i = 0; i < 50 && !c.order.includes("reconnectSet"); i++) await tick();
    const c2 = install({ local });
    await auth.clearGoogleToken();
    await auth.connectGoogle();
    hold.open();
    await rejectsWith(old, CONNECT_STALE);
    await auth.googleFetch("/v4/x");
    assert.equal(apiCalls(c2).length, 1, "(카) 새 연결의 요청은 막히지 않는다");
  }
  // (타) 연결이 표시를 읽는 사이 해제가 시작되면 로그인 창을 열지 않는다.
  {
    const local = new Map();
    const read = gate();
    const revoke = gate();
    let first = true;
    const c = install({
      local,
      localGet: async (key) => {
        if (first) {
          first = false;
          await read.promise;
        }
        const out = {};
        for (const k of Array.isArray(key) ? key : [key]) if (local.has(k)) out[k] = local.get(k);
        return out;
      },
      fetchReply: (url) => (url.startsWith("https://oauth2.googleapis.com/") ? revoke.promise : new Response("{}", { status: 200 })),
    });
    const connecting = rejectsWith(auth.connectGoogle(), CONNECT_STALE);
    await tick();
    const clearing = auth.clearGoogleToken();
    for (let i = 0; i < 50 && c.fetch.length < 1; i++) await tick();
    read.open();
    await connecting;
    assert.equal(c.getAuthToken.includes(true), false, "(타) 로그인 창 0회");
    revoke.open(new Response("{}", { status: 200 }));
    await clearing;
    install({ local });
    await auth.connectGoogle();
  }
  // (파) 다시 연결 기록을 저장하는 도중에 시작한 요청은 막힌 상태에서 시작한 것이라 보내지 않는다.
  {
    auth.resetGoogleAuthMemoryForTest();
    const local = new Map([[MARK_KEY, 1]]);
    const hold = gate();
    const read = gate();
    let holdNextRead = false;
    const c = install({
      local,
      reconnectSetHold: hold.promise,
      // 요청의 표시 읽기는 기록이 반영된 뒤로 미룬다(읽을 때는 풀린 상태로 보인다).
      localGet: async (key) => {
        if (holdNextRead) {
          holdNextRead = false;
          await read.promise;
        }
        const out = {};
        for (const k of Array.isArray(key) ? key : [key]) if (local.has(k)) out[k] = local.get(k);
        return out;
      },
    });
    const connecting = auth.connectGoogle();
    for (let i = 0; i < 50 && !c.order.includes("reconnectSet"); i++) await tick();
    holdNextRead = true;
    const req = rejectsWith(auth.googleFetch("/v4/x", { method: "PUT", body: "{}" }), DISCONNECTED);
    hold.open();
    await connecting;
    assert.equal(markBlocks(local), false, "(파) 기록이 반영됐다");
    read.open();
    await req;
    assert.equal(apiCalls(c).length, 0, "(파) 기록 저장 중에 시작한 쓰기 0회");
    await auth.googleFetch("/v4/x");
    assert.equal(apiCalls(c).length, 1, "(파) 기록이 끝난 뒤 시작한 요청은 보낸다");
  }
  // (하) 같은 세대를 두 연결이 겹쳐 풀 때 한쪽이 성공한 뒤 다른 쪽 기록이 실패해도 다시 막지 않는다.
  {
    const local = new Map([[MARK_KEY, 1]]);
    const hold = gate();
    const c = install({ local, reconnectSetHold: hold.promise, reconnectSetFails: true });
    const failing = auth.connectGoogle();
    for (let i = 0; i < 50 && !c.order.includes("reconnectSet"); i++) await tick();
    const c2 = install({ local });
    // 첫 연결의 기록이 아직 저장 중이라 두 번째 연결도 같은 세대를 본다.
    await auth.connectGoogle();
    hold.open();
    await failing;
    await auth.googleFetch("/v4/x");
    assert.equal(apiCalls(c2).length, 1, "(하) 성공한 연결의 요청은 막히지 않는다");
  }
  // (거) local에 해제 표시를 못 써도 session에 남아, 워커가 다시 뜬 뒤(메모리 값 없음) 오프라인 폐기라 토큰이 나와도 보내지 않는다.
  {
    const session = new Map();
    let offline = true;
    const fetchReply = () => {
      if (offline) throw new TypeError("Failed to fetch");
      return new Response("{}", { status: 200 });
    };
    const local = new Map();
    install({ local, session, markSetFails: true, fetchReply });
    await rejectsWith(auth.clearGoogleToken(), MARK_NOT_SAVED);
    assert.equal(typeof session.get(MARK_KEY), "number", "(거) session에 표시");
    offline = false;
    auth.resetGoogleAuthMemoryForTest();
    const c = install({ local, session, fetchReply });
    await rejectsWith(auth.googleFetch("/v4/x", { method: "PUT", body: "{}" }), DISCONNECTED);
    assert.equal(c.fetch.length, 0, "(거) 워커 재시작 뒤 쓰기 0회");
    await auth.connectGoogle();
    await auth.googleFetch("/v4/x");
    assert.equal(c.fetch.length, 1, "(거) 다시 연결하면 보낸다");
  }
  // (너) 한 설정 탭의 연결이 같은 세대를 이미 풀었으면, 다른 탭의 기록이 아직 저장 중이어도 그 뒤에 시작한 요청은 보낸다.
  {
    const local = new Map([[MARK_KEY, 1]]);
    const hold = gate();
    const cb = install({ local, reconnectSetHold: hold.promise });
    const slow = auth.connectGoogle();
    for (let i = 0; i < 50 && !cb.order.includes("reconnectSet"); i++) await tick();
    // 앞 기록이 반영되기 전이라 두 번째 연결도 같은 세대를 풀지 않은 것으로 본다.
    const ca = install({ local });
    await auth.connectGoogle();
    await auth.googleFetch("/v4/x");
    assert.equal(apiCalls(ca).length, 1, "(너) 이미 풀린 세대에서 시작한 요청은 보낸다");
    hold.open();
    await slow;
  }
  // (더) 다시 연결 기록을 local에 못 쓰면(연결 실패를 알림) 워커가 다시 떠도 풀리지 않는다(session에는 다시 연결 기록을 두지 않는다).
  {
    const local = new Map([[MARK_KEY, 7]]);
    const session = new Map([[MARK_KEY, 7]]);
    install({ local, session, reconnectSetFails: true });
    await rejectsWith(auth.connectGoogle(), MARK_NOT_CLEARED);
    auth.resetGoogleAuthMemoryForTest();
    const c = install({ local, session });
    await rejectsWith(auth.googleFetch("/v4/x", { method: "PUT", body: "{}" }), DISCONNECTED);
    assert.equal(c.fetch.length, 0, "(더) 워커 재시작 뒤 쓰기 0회");
  }
  // (러) 곳마다 따로 본다: session에 풀린 옛 세대(번호가 더 큼, 시스템 시각이 뒤로 감)가 있어도 local의 새 해제는 막는다.
  {
    const local = new Map([[MARK_KEY, 5]]);
    const session = new Map([[MARK_KEY, 9]]);
    local.set(RECON_PREFIX + 9, 1);
    const c = install({ local, session });
    await rejectsWith(auth.googleFetch("/v4/x", { method: "PUT", body: "{}" }), DISCONNECTED);
    assert.equal(c.fetch.length, 0, "(러) 쓰기 0회");
  }
  // (머) local과 session의 해제 세대가 다르면 연결은 둘 다 풀고, 브라우저를 다시 켜(session이 비어도) 다시 막히지 않는다.
  {
    const local = new Map([[MARK_KEY, 3]]);
    const session = new Map([[MARK_KEY, 4]]);
    install({ local, session });
    await auth.connectGoogle();
    assert.equal(local.has(RECON_PREFIX + 3) && local.has(RECON_PREFIX + 4), true, "(머) 두 세대 모두 기록");
    auth.resetGoogleAuthMemoryForTest();
    const c = install({ local, session: new Map() });
    await auth.googleFetch("/v4/x");
    assert.equal(c.fetch.length, 1, "(머) 브라우저를 다시 켜도 연결된 채다");
  }
  // (버) 표시를 읽는 사이 Chrome 프로필의 로그인 상태가 바뀌면 토큰을 받지 않고 첫 요청도 보내지 않는다.
  {
    const local = new Map();
    const read = gate();
    let first = true;
    const c = install({
      local,
      localGet: async (key) => {
        if (first) {
          first = false;
          await read.promise;
        }
        return {};
      },
    });
    const req = rejectsWith(auth.googleFetch("/v4/x", { method: "PUT", body: "{}" }), CHANGED);
    await tick();
    c.signInChanged();
    read.open();
    await req;
    assert.deepEqual(c.getAuthToken, [], "(버) 토큰을 받지 않는다");
    assert.equal(c.fetch.length, 0, "(버) 쓰기 0회");
  }
  // (서) 앞 워커가 풀어 둔 세대는 막지 않는다: 이 워커의 한 탭이 새 세대를 푼 뒤, 다른 탭의 기록이 저장 중이어도 요청을 보낸다.
  {
    auth.resetGoogleAuthMemoryForTest();
    const local = new Map([[MARK_KEY, 2], [RECON_PREFIX + 2, 1]]);
    const session = new Map([[MARK_KEY, 8]]);
    const hold = gate();
    const cb = install({ local, session, reconnectSetHold: hold.promise });
    const slow = auth.connectGoogle();
    for (let i = 0; i < 50 && !cb.order.includes("reconnectSet"); i++) await tick();
    const ca = install({ local, session });
    await auth.connectGoogle();
    await auth.googleFetch("/v4/x");
    assert.equal(apiCalls(ca).length, 1, "(서) 앞 워커가 푼 세대 때문에 막지 않는다");
    hold.open();
    await slow;
  }
  // (어) 해제 세대 번호는 시각과 무관한 정수다(시각이 같아도 해제마다 다르다).
  {
    const realNow = Date.now;
    Date.now = () => 1_700_000_000_000;
    try {
      const ids = [];
      for (let i = 0; i < 3; i++) {
        const local = new Map();
        install({ local });
        await auth.clearGoogleToken();
        ids.push(local.get(MARK_KEY));
      }
      assert.equal(ids.every((v) => Number.isSafeInteger(v)), true, "(어) 안전한 정수");
      assert.equal(new Set(ids).size, 3, "(어) 같은 시각에도 서로 다르다");
    } finally {
      Date.now = realNow;
    }
  }
  // (저) 로그인 창이 열린 채 시작한 요청이 표시를 읽는 사이 로그인이 끝나면(다른 계정일 수 있다, 로그인 상태 이벤트 없음) 보내지 않는다.
  {
    const local = new Map();
    const read = gate();
    const login = gate();
    let holdRead = false;
    const c = install({
      local,
      tokenReply: (interactive) => (interactive ? FAKE_TOKEN_2 : FAKE_TOKEN),
      localGet: async () => {
        if (holdRead) {
          holdRead = false;
          await read.promise;
        }
        return {};
      },
    });
    const orig = globalThis.chrome.identity.getAuthToken;
    globalThis.chrome.identity.getAuthToken = (o, cb) => {
      if (!o.interactive) return orig(o, cb);
      c.getAuthToken.push(true);
      login.promise.then(() => cb(FAKE_TOKEN_2));
    };
    const connecting = auth.connectGoogle();
    for (let i = 0; i < 50 && !c.getAuthToken.includes(true); i++) await tick();
    holdRead = true;
    const req = rejectsWith(auth.googleFetch("/v4/x", { method: "PUT", body: "{}" }), CHANGED);
    await tick();
    login.open();
    await connecting;
    read.open();
    await req;
    assert.deepEqual(c.getAuthToken.filter((i) => i === false), [], "(저) 조용한 토큰도 받지 않는다");
    assert.equal(apiCalls(c).length, 0, "(저) 쓰기 0회");
  }
  // (처) 풀린 상태로 읽혀도, 읽는 사이 해제가 시작·완료됐으면 토큰을 받지 않는다(비운 캐시를 다시 채우지 않게).
  {
    const local = new Map();
    const read = gate();
    let holdRead = true;
    const c = install({
      local,
      localGet: async (key) => {
        if (holdRead) {
          holdRead = false;
          await read.promise;
          return {};
        }
        const out = {};
        for (const k of Array.isArray(key) ? key : [key]) if (local.has(k)) out[k] = local.get(k);
        return out;
      },
    });
    const req = rejectsWith(auth.googleFetch("/v4/x"), DISCONNECTING);
    await tick();
    await auth.clearGoogleToken();
    const tokenCalls = c.getAuthToken.length;
    read.open();
    await req;
    assert.equal(c.getAuthToken.length, tokenCalls, "(처) 해제 뒤 토큰 조회 0회");
    assert.equal(apiCalls(c).length, 0);
  }
  // (아) 연결 때 기록을 남기지 못하면(실패를 알림) 이 워커에서는 저장소와 관계없이 계속 막는다.
  {
    install({ local: new Map([[MARK_KEY, 1]]), reconnectSetFails: true });
    await rejectsWith(auth.connectGoogle(), MARK_NOT_CLEARED);
    const c = install();
    await rejectsWith(auth.googleFetch("/v4/x"), DISCONNECTED);
    assert.equal(c.fetch.length, 0);
    await auth.connectGoogle();
    await auth.googleFetch("/v4/x");
    assert.equal(c.fetch.length, 1);
  }
  // (바) 오류·로그에 토큰이 없다.
  {
    const seen = [];
    const realWarn = console.warn;
    const realLog = console.log;
    console.warn = (...a) => seen.push(a.map(String).join(" "));
    console.log = (...a) => seen.push(a.map(String).join(" "));
    try {
      install({ markSetFails: true });
      await auth.clearGoogleToken().catch((err) => seen.push(err.message));
      install();
      await auth.connectGoogle();
    } finally {
      console.warn = realWarn;
      console.log = realLog;
    }
    assert.equal(seen.join("\n").includes(FAKE_TOKEN), false);
  }
});

test("시트·드라이브의 JSON 읽기: 응답을 지금과 같은 값으로 돌려주고, JSON이 아니면 고정 문구", async () => {
  const sheets = await import("../src/background/google/sheets.ts");
  const drive = await import("../src/background/google/drive.ts");
  let c = install({ fetchReply: () => new Response(JSON.stringify({ range: "S!A1:B1", values: [["a", "b"]] }), { status: 200 }) });
  assert.deepEqual(await sheets.readRange("sheet-id", "A1:B1"), { range: "S!A1:B1", values: [["a", "b"]] });
  assert.equal(c.fetch[0].url, "https://www.googleapis.com/sheets/v4/spreadsheets/sheet-id/values/A1%3AB1?majorDimension=ROWS");
  install({ fetchReply: () => new Response(JSON.stringify({ updatedCells: 4 }), { status: 200 }) });
  assert.deepEqual(await sheets.writeRange("sheet-id", "A1:B2", [["a"]]), { updatedCells: 4 });
  install({ fetchReply: () => new Response(JSON.stringify({ properties: { title: "문서" }, sheets: [{ properties: { sheetId: 7, title: "시트1", index: 0, gridProperties: { rowCount: 10, columnCount: 3 } } }] }), { status: 200 }) });
  assert.deepEqual(await sheets.listSheets("sheet-id"), { title: "문서", sheets: [{ sheetId: 7, title: "시트1", index: 0, rowCount: 10, columnCount: 3 }] });
  const files = [{ id: "f1", name: "이름", mimeType: "text/plain" }];
  install({ fetchReply: () => new Response(JSON.stringify({ files }), { status: 200 }) });
  assert.deepEqual(await drive.searchFiles("name contains 'x'", 5), files);
  install({ fetchReply: () => new Response(JSON.stringify({ files }), { status: 200 }) });
  assert.deepEqual(await drive.listRecent(undefined, 5), files);
  for (const call of [() => sheets.readRange("sheet-id", "A1"), () => sheets.appendRows("sheet-id", "A1", [["a"]]), () => drive.searchFiles("q", 5)]) {
    c = install({ fetchReply: () => new Response("<html>오류 페이지</html>", { status: 200 }) });
    await rejectsWith(call(), UNREADABLE);
    assert.equal(c.fetch.length, 1);
  }
});
