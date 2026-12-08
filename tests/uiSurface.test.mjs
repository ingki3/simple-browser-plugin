import { test } from "node:test";
import assert from "node:assert/strict";
import {
  HandoffBuffer,
  isPanelUrl,
  parseRect,
  placePopup,
  POPUP_MIN_HEIGHT,
  POPUP_MIN_WIDTH,
  surfaceActive,
  surfaceBrowserWindow,
  surfaceKey,
  surfaceOf,
  validSnapshot,
} from "../src/lib/uiSurface.ts";

const PANEL = "chrome-extension://abc/src/sidepanel/index.html";
const B = [{ popupWindowId: 50, browserWindowId: 1 }];

test("isPanelUrl: 쿼리·해시는 무시하고 패널 페이지만", () => {
  assert.equal(isPanelUrl(PANEL, PANEL), true);
  assert.equal(isPanelUrl(`${PANEL}?x=1#y`, PANEL), true);
  assert.equal(isPanelUrl("chrome-extension://abc/src/options/index.html", PANEL), false);
  assert.equal(isPanelUrl("https://example.com/", PANEL), false);
  assert.equal(isPanelUrl(undefined, PANEL), false);
});

test("surfaceOf: 등록한 팝업 창의 최상위 패널 문서만 묶인 창을 가진다", () => {
  assert.deepEqual(surfaceOf({ tabWindowId: 50, tabWindowType: "popup", frameId: 0, url: PANEL }, PANEL, B, null), { kind: "popup", popupWindowId: 50, browserWindowId: 1 });
  // 하위 프레임·다른 페이지는 묶인 창 없음
  assert.deepEqual(surfaceOf({ tabWindowId: 50, frameId: 3, url: PANEL }, PANEL, B, null), { kind: "popup", popupWindowId: 50, browserWindowId: null });
  assert.deepEqual(surfaceOf({ tabWindowId: 50, frameId: 0, url: "chrome-extension://abc/src/options/index.html" }, PANEL, B, null), { kind: "popup", popupWindowId: 50, browserWindowId: null });
  // 묶인 창이 닫힘
  assert.deepEqual(surfaceOf({ tabWindowId: 50, frameId: 0, url: PANEL }, PANEL, [{ ...B[0], detached: true }], null), { kind: "popup", popupWindowId: 50, browserWindowId: null });
  // 등록부에 없는 팝업 종류 창
  assert.deepEqual(surfaceOf({ tabWindowId: 77, tabWindowType: "popup", frameId: 0, url: PANEL }, PANEL, B, null), { kind: "popup", popupWindowId: 77, browserWindowId: null });
  // 일반 창의 탭(하네스·수동)
  assert.deepEqual(surfaceOf({ tabWindowId: 1, tabWindowType: "normal", frameId: 0, url: PANEL }, PANEL, B, 9), { kind: "tab", windowId: 1 });
  // 사이드 패널은 hello의 창 id(탭 정보가 없으므로)
  assert.deepEqual(surfaceOf({ frameId: 0, url: PANEL }, PANEL, B, 1), { kind: "sidepanel", windowId: 1 });
  assert.deepEqual(surfaceOf({ url: PANEL }, PANEL, B, null), { kind: "sidepanel", windowId: null });
});

test("surfaceActive: 브라우저 창 하나에 화면 하나", () => {
  const popup = { kind: "popup", popupWindowId: 50, browserWindowId: 1 };
  assert.equal(surfaceActive(popup, B), true);
  assert.equal(surfaceActive(popup, [{ ...B[0], detached: true }]), false);
  assert.equal(surfaceActive(popup, []), false);
  assert.equal(surfaceActive({ kind: "popup", popupWindowId: 50, browserWindowId: null }, B), false);
  // 같은 창의 사이드 패널·탭은 쉼, 다른 창은 그대로
  assert.equal(surfaceActive({ kind: "sidepanel", windowId: 1 }, B), false);
  assert.equal(surfaceActive({ kind: "tab", windowId: 1 }, B), false);
  assert.equal(surfaceActive({ kind: "sidepanel", windowId: 2 }, B), true);
  // 묶인 창이 닫힌 팝업이 남아 있어도 그 창 id의 패널은 없으니 상관없다
  assert.equal(surfaceActive({ kind: "sidepanel", windowId: null }, B), true);
  assert.equal(surfaceActive({ kind: "sidepanel", windowId: 1 }, []), true);
});

test("surfaceActive: 아이콘으로 연 팝업이 패널 소유(owner panel)면 팝업은 쉬고 패널이 맡는다(#349 추가 결정)", () => {
  const P = [{ popupWindowId: 50, browserWindowId: 1, owner: "panel" }];
  assert.equal(surfaceActive({ kind: "popup", popupWindowId: 50, browserWindowId: 1 }, P), false);
  assert.equal(surfaceActive({ kind: "sidepanel", windowId: 1 }, P), true);
  assert.equal(surfaceActive({ kind: "tab", windowId: 1 }, P), true);
  const Q = [{ popupWindowId: 50, browserWindowId: 1, owner: "popup" }];
  assert.equal(surfaceActive({ kind: "popup", popupWindowId: 50, browserWindowId: 1 }, Q), true);
  assert.equal(surfaceActive({ kind: "sidepanel", windowId: 1 }, Q), false);
});

test("surfaceBrowserWindow·surfaceKey", () => {
  assert.equal(surfaceBrowserWindow({ kind: "popup", popupWindowId: 50, browserWindowId: 1 }), 1);
  assert.equal(surfaceBrowserWindow({ kind: "sidepanel", windowId: 3 }), 3);
  assert.equal(surfaceKey({ kind: "popup", popupWindowId: 50, browserWindowId: 1 }), "popup:50");
  assert.equal(surfaceKey({ kind: "sidepanel", windowId: 3 }), "sidepanel:3");
  assert.equal(surfaceKey({ kind: "tab", windowId: 3 }), "tab:3");
  assert.notEqual(surfaceKey({ kind: "sidepanel", windowId: 3 }), surfaceKey({ kind: "popup", popupWindowId: 3, browserWindowId: 3 }));
});

test("parseRect: 모양이 맞을 때만", () => {
  assert.deepEqual(parseRect({ left: 1.4, top: 2, width: 300, height: 400 }), { left: 1, top: 2, width: 300, height: 400 });
  assert.equal(parseRect({ left: 1, top: 2, width: 0, height: 400 }), null);
  assert.equal(parseRect({ left: "1", top: 2, width: 3, height: 4 }), null);
  assert.equal(parseRect(null), null);
});

const SCREEN = { left: 0, top: 0, width: 1920, height: 1080 };
const RIGHT = { left: 1920, top: 0, width: 1280, height: 1024 };

test("placePopup: 화면 안의 기억한 위치는 그대로, 다른 모니터도 그대로", () => {
  assert.deepEqual(placePopup({ left: 100, top: 100, width: 420, height: 700 }, [SCREEN, RIGHT], SCREEN), { left: 100, top: 100, width: 420, height: 700 });
  assert.deepEqual(placePopup({ left: 2000, top: 50, width: 420, height: 700 }, [SCREEN, RIGHT], SCREEN), { left: 2000, top: 50, width: 420, height: 700 });
});

test("placePopup: 조금 걸친 것은 그 영역 안으로, 화면 밖(뺀 모니터)은 묶인 창 영역의 오른쪽 위로", () => {
  const edge = placePopup({ left: 1800, top: 100, width: 420, height: 700 }, [SCREEN], SCREEN);
  assert.deepEqual(edge, { left: 1500, top: 100, width: 420, height: 700 });
  const off = placePopup({ left: 5000, top: 3000, width: 420, height: 700 }, [SCREEN], SCREEN);
  assert.deepEqual(off, { left: 1500, top: 0, width: 420, height: 700 });
  // 너무 크면 영역에 맞춰 줄인다, 너무 작으면 최소 크기
  const big = placePopup({ left: 0, top: 0, width: 5000, height: 5000 }, [SCREEN], SCREEN);
  assert.deepEqual(big, SCREEN);
  const small = placePopup({ left: 10, top: 10, width: 10, height: 10 }, [SCREEN], SCREEN);
  assert.equal(small.width, POPUP_MIN_WIDTH);
  assert.equal(small.height, POPUP_MIN_HEIGHT);
});

test("placePopup: 작업 영역을 모르면 묶인 창 영역으로 판단, 기억한 값이 없으면 묶인 창 오른쪽 안", () => {
  const anchor = { left: 100, top: 50, width: 1200, height: 800 };
  assert.deepEqual(placePopup({ left: 200, top: 100, width: 420, height: 600 }, [], anchor), { left: 200, top: 100, width: 420, height: 600 });
  const moved = placePopup({ left: 9000, top: 9000, width: 420, height: 600 }, [], anchor);
  assert.deepEqual(moved, { left: 880, top: 50, width: 420, height: 600 });
  const def = placePopup(null, [SCREEN], anchor);
  assert.equal(def.width, 420);
  assert.equal(def.left, 100 + 1200 - 420 - 16);
  assert.ok(def.top >= 0 && def.top + def.height <= 1080);
});

test("HandoffBuffer: 순서대로 흘리고, 한도를 넘으면 overflow", () => {
  const b = new HandoffBuffer(3);
  for (const x of [1, 2, 3, 4]) b.postMessage(x);
  assert.equal(b.overflow, true);
  const got = [];
  assert.equal(b.drainTo((m) => got.push(m)), true);
  assert.deepEqual(got, [1, 2, 3]);
  assert.equal(b.items.length, 0);
  const c = new HandoffBuffer();
  c.postMessage("a");
  c.postMessage("b");
  assert.equal(c.drainTo(() => {
    throw new Error("closed");
  }), false);
});

test("validSnapshot: 대화 id가 같고 모양이 맞을 때만, 필요한 필드만 담는다", () => {
  const ok = validSnapshot({ conversationId: "c1", messages: [{ id: "m1", type: "user", text: "x" }], streaming: true, statusText: "s", hopProgress: { used: 1, limit: 30 }, chatGrants: [{ tool: "x" }], extra: 1 }, "c1");
  assert.deepEqual(ok, { conversationId: "c1", messages: [{ id: "m1", type: "user", text: "x" }], streaming: true, statusText: "s", hopProgress: { used: 1, limit: 30 }, composer: "" });
  assert.equal(validSnapshot({ conversationId: "c1", messages: [], composer: "쓰던 글" }, "c1").composer, "쓰던 글");
  assert.equal(validSnapshot({ conversationId: "c1", messages: [], composer: "가".repeat(30_000) }, "c1").composer.length, 30_000);
  // 크기는 UTF-8 바이트로 잰다(한글 300만 자 ≈ 9MB는 넘는다).
  assert.equal(validSnapshot({ conversationId: "c1", messages: [{ id: "m", type: "user", text: "가".repeat(3_000_000) }] }, "c1"), null);
  assert.equal(validSnapshot({ conversationId: "c2", messages: [] }, "c1"), null);
  assert.equal(validSnapshot({ conversationId: "c1", messages: [{ type: "user" }] }, "c1"), null);
  assert.equal(validSnapshot({ conversationId: "c1", messages: "x" }, "c1"), null);
  assert.equal(validSnapshot(null, "c1"), null);
  const huge = { conversationId: "c1", messages: [{ id: "m", type: "user", text: "x".repeat(9 * 1024 * 1024) }] };
  assert.equal(validSnapshot(huge, "c1"), null);
});
