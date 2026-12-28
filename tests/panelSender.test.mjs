// 말풍선 전달(#353)을 보낸 곳이 도우미 화면 문서인지(src/lib/panelSender.ts). 순수 함수라 바로 불러온다.
import test from "node:test";
import assert from "node:assert/strict";
import { isPanelSender } from "../src/lib/panelSender.ts";

const ID = "abcdefghijklmnopabcdefghijklmnop";
const PANEL = `chrome-extension://${ID}/src/sidepanel/index.html`;
const from = (sender) => isPanelSender(sender, ID, PANEL);

test("사이드 패널(탭 없음)과 창·탭의 최상위 패널 문서는 통과한다", () => {
  assert.equal(from({ id: ID, url: PANEL }), true);
  assert.equal(from({ id: ID, url: PANEL, frameId: 0 }), true);
  assert.equal(from({ id: ID, url: PANEL, frameId: 0, tab: { id: 3 } }), true);
});

test("다른 확장, 주소 없음, 설정 페이지, 웹 문서, 하위 프레임은 거절한다", () => {
  assert.equal(from({ id: "ponmlkjihgfedcbaponmlkjihgfedcba", url: PANEL }), false, "다른 확장");
  assert.equal(from({ url: PANEL }), false, "확장 ID 없음");
  assert.equal(from({ id: ID }), false, "주소 없음");
  assert.equal(from({ id: ID, url: `chrome-extension://${ID}/src/options/index.html`, frameId: 0, tab: { id: 3 } }), false, "설정 페이지");
  assert.equal(from({ id: ID, url: "https://example.com/", frameId: 0, tab: { id: 3 } }), false, "content script");
  assert.equal(from({ id: ID, url: "https://example.com/src/sidepanel/index.html", frameId: 0, tab: { id: 3 } }), false, "경로만 같은 웹 문서");
  assert.equal(from({ id: ID, url: PANEL, frameId: 4, tab: { id: 3 } }), false, "탭 안의 하위 프레임");
  assert.equal(from({ id: ID, url: PANEL, tab: { id: 3 } }), false, "탭인데 프레임을 모름");
  assert.equal(from({ id: ID, url: PANEL, frameId: 2 }), false, "사이드 패널 안의 하위 프레임");
});
