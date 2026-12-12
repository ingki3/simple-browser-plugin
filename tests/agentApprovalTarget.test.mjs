// 승인 판정의 대상 확인(#349): 클릭·입력·자동 로그인의 승인 판정에서 지금 탭의 대상 확인이 실패하면(따라가던 탭이 앞에 없음·확장 페이지·
// 묶음 깨짐) 그 호출을 끝낸다. "주소 없음"으로 판정을 이어 가면 직접 조작할 사이트 확인을 건너뛰어, 사용자가 돌아와 승인한 일반 카드로
// 확장이 대신 누를 수 있다. 대조: 확인이 통과하고 직접 조작할 사이트면 손 넘기기 카드다.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import "./helpers/agentLoader.mjs";

const { ChatAgent } = await import("../src/background/agent/chatAgent.ts");

const MANUAL = "https://manual.example";
let executed;
beforeEach(() => {
  executed = [];
  globalThis.__agentStubs = {
    "debug.debugLog": () => {},
    "storage.getSettings": async () => ({
      provider: "openrouter",
      openRouterApiKey: "k",
      model: "m",
      runMode: "auto",
      apiKeys: {},
      providerModels: {},
      localServer: {},
      manualSites: [MANUAL],
      remoteSites: [],
      loginSites: [],
    }),
    "dispatcher.buildToolPreview": async () => ({ summary: "시간 보기 누르기", details: "", autoBlock: null, alwaysAsk: null }),
    "dispatcher.executeTool": async (name) => {
      executed.push(name);
      return { ok: true, summary: "눌렀습니다", data: {} };
    },
  };
});

const reads = () => ({ documents: 0, otherTabs: 0, telegramSends: 0, kakaoSends: 0, tabLinkReads: 0 });

function run(agent, posted) {
  const fc = { id: "m-click", type: "function", function: { name: "click_element", arguments: JSON.stringify({ id: "c1" }) } };
  const p = agent.handleCall(fc, agent.currentTurn, { tabId: 1, internal: false }, () => {}, reads());
  return p.then((done) => ({ done, posted }));
}

test("대상 확인이 실패하면 그 클릭은 끝나고(카드 없음·실행 없음), 주소 없이 판정하지 않는다", async () => {
  globalThis.__agentStubs["tabContext.toolTabTarget"] = async () => ({ error: "따라가던 탭이 지금 화면 앞에 있지 않아 작업하지 않았습니다." });
  const posted = [];
  const agent = new ChatAgent({ postMessage: (m) => posted.push(m) });
  await run(agent, posted);
  assert.equal(executed.length, 0, "실행하지 않는다");
  assert.equal(posted.filter((m) => m.kind === "tool_pending").length, 0, "승인 카드를 띄우지 않는다");
  const result = posted.find((m) => m.kind === "tool_result");
  assert.ok(result && result.ok === false && result.summary.includes("화면 앞에 있지 않아"), `실패 결과(${JSON.stringify(result)})`);
});

test("대조: 대상 확인이 통과하고 직접 조작할 사이트면 손 넘기기 카드로 묻고, 확장이 대신 실행하지 않는다", async () => {
  globalThis.__agentStubs["tabContext.toolTabTarget"] = async () => ({ url: `${MANUAL}/booking` });
  // 손 넘기기 표시·감시 대역(사용자가 직접 누를 때까지 기다린다).
  Object.assign(globalThis.__agentStubs, {
    "handlers.resolveTurnTab": async () => 1,
    "popups.watchNewTabs": () => ({ stop: () => [] }),
    "handoff.showHandoff": async () => ({ tabId: 1, documentId: "d", token: "t" }),
    "handoff.watchHandoff": () => () => {},
    "handoff.endHandoff": async () => {},
  });
  const posted = [];
  const agent = new ChatAgent({ postMessage: (m) => posted.push(m) });
  const pending = run(agent, posted);
  // 카드가 뜰 때까지 기다렸다가 거절해 끝낸다.
  for (let i = 0; i < 50 && !posted.some((m) => m.kind === "tool_pending"); i++) await new Promise((r) => setTimeout(r, 10));
  const card = posted.find((m) => m.kind === "tool_pending");
  assert.ok(card && card.handoff === true, `손 넘기기 카드(${JSON.stringify(posted).slice(0, 400)})`);
  agent.cancelTool(card.callId);
  await pending;
  assert.equal(executed.length, 0, "확장이 대신 누르지 않는다");
});
