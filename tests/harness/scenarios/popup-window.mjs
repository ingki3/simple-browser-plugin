// 도우미 팝업 창(#349): 팝업 창의 요청은 묶인 브라우저 창의 탭에서 작업하고(포커스가 팝업·다른 창이어도), 승인 대기 중에 옮겨도 카드와
// 허락이 이어지며(옛 화면의 늦은 승인은 받지 않음), 따라가던 탭에서 팝업으로 돌아와 승인할 수 있고(다른 일반 창에 포커스면 막힘),
// 반복 작업의 이어서 진행은 묶인 창에 탭을 열고, 묶인 창 닫힘·탭이 다른 창으로 옮겨짐에는 작업을 멈춘다.
// 팝업 창은 실제 백그라운드 경로(패널의 ⧉ 옮기기, 아이콘 동작)로 만든다. tabs.query 대역은 끈다(__realTabQuery).
import { Fail, expect, findC, okResult, waitUntil } from "../lib.mjs";

const PANEL_PATH = "/src/sidepanel/index.html";
const describe = { tool: "describe_page", args: {} };

const W1_PAGE = `<title>W1 페이지</title><main><p>첫 창</p><p id=out></p></main>`;
const W2_PAGE = `<title>W2 페이지</title><main><p>둘째 창</p></main>`;
const T_PAGE = `<title>누르기 시험</title><main><a href="/doc">문서</a><button onclick="document.getElementById('out').textContent='눌림'">누르기</button><p id=out></p></main>`;
const DOC_PAGE = `<title>문서</title><p>문서 본문</p>`;
const LINK_PAGE = `<title>가게</title><main><a href="/booking" target="_blank">예약</a><p id=out></p></main>`;
const BOOKING_PAGE = `<title>예약 화면</title><main><h1>예약</h1><button onclick="document.title='눌린 예약'">시간 보기</button></main>`;
const WATCH = `<title>공연 예매</title><h1>여름 공연</h1><p>예매는 곧 열립니다.</p><button disabled>예매하기</button><div id="out"></div>`;
const TAB_POPUP_HIDDEN = "화면 앞에 있지 않아";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function setup(h, runMode = "ask") {
  await h.settings({ runMode });
  await h.sw.evaluate(() => {
    globalThis.__realTabQuery = true;
  });
}

// 이 시나리오가 만든 팝업 창·일반 창을 닫는다(다음 시나리오의 패널이 다시 대화를 맡게). 패널 탭은 다시 연다.
async function cleanup(h, extraWindows = []) {
  await h.sw.evaluate(async (extra) => {
    for (const b of globalThis.__sbpUi.bindings()) await chrome.windows.remove(b.popupWindowId).catch(() => {});
    for (const id of extra) await chrome.windows.remove(id).catch(() => {});
    globalThis.__realTabQuery = false;
  }, extraWindows);
  for (const p of h.ctx.pages()) if (p !== h.tab && p !== h.panel) await p.close().catch(() => {});
  await h.tab.bringToFront();
}

const surfaces = (h) => h.sw.evaluate(() => globalThis.__sbpPorts.surfaces());
const bindings = (h) => h.sw.evaluate(() => globalThis.__sbpUi.bindings());
const lastFocused = (h) => h.sw.evaluate(async () => (await chrome.windows.getLastFocused()).id);
const focus = (h, windowId) => h.sw.evaluate(async (id) => chrome.windows.update(id, { focused: true }), windowId);
const windowOfTab = (h, page) =>
  h.sw.evaluate(async (url) => (await chrome.tabs.query({})).find((t) => t.url === url)?.windowId ?? null, page.url());

// 새 팝업 창 페이지를 기다리고, 그 창이 대화를 맡을 때까지(화면 상태를 받아 입력창이 보일 때까지) 기다린다.
async function waitPopupPage(h, trigger) {
  const wait = h.ctx.waitForEvent("page", { predicate: (p) => p.url().includes(PANEL_PATH), timeout: 10_000 });
  await trigger();
  const popup = await wait;
  await popup.waitForLoadState();
  await waitUntil(async () => (await surfaces(h)).some((s) => s.surface?.kind === "popup" && s.active), {
    timeoutMs: 8000,
    label: "팝업 창이 대화를 맡음",
    detail: async () => JSON.stringify(await surfaces(h)),
  });
  await popup.locator("textarea.composer-input").waitFor({ timeout: 5000 });
  const [b] = await bindings(h);
  return { popup, popupWindowId: b.popupWindowId, W: b.browserWindowId };
}

// 패널(탭으로 연 패널 화면)의 ⧉로 지금 대화를 팝업 창으로 옮긴다.
const moveToPopup = (h) => waitPopupPage(h, () => h.panel.click("button.open-window-btn"));

// 새 일반 창(시험 페이지 하나 이상)을 만든다.
async function newWindow(h, urls, focused = true) {
  return h.sw.evaluate(
    async ({ urls, focused }) => {
      const w = await chrome.windows.create({ url: urls, type: "normal", focused });
      await new Promise((r) => setTimeout(r, 800));
      return { id: w.id, tabIds: (await chrome.tabs.query({ windowId: w.id })).map((t) => t.id) };
    },
    { urls, focused },
  );
}

export default [
  {
    name: "팝업 창의 요청은 묶인 브라우저 창의 탭에서 작업한다(포커스는 팝업) · 패널은 쉬고 늦은 요청은 거절 · 팝업을 닫으면 패널이 다시 맡는다",
    pages: { "/w1": W1_PAGE },
    async run(h) {
      await setup(h);
      try {
        await h.tab.goto(`${h.base}/w1`);
        await h.tab.bringToFront();
        await h.panel.fill("textarea.composer-input", "쓰던 글");
        const { popup, popupWindowId, W } = await moveToPopup(h);
        expect((await popup.locator("textarea.composer-input").inputValue()) === "쓰던 글", "입력창에 쓰던 글이 함께 옮겨 간다");
        await popup.fill("textarea.composer-input", "");
        expect(W === (await windowOfTab(h, h.tab)), `팝업은 패널·시험 탭의 창에 묶인다(W=${W})`);
        await h.panel.locator(".surface-notice").waitFor({ timeout: 5000 });
        expect((await h.panel.locator(".surface-notice").innerText()).includes("팝업 창에서 사용 중"), "패널은 '팝업 창에서 사용 중'");
        await focus(h, popupWindowId);
        expect((await lastFocused(h)) === popupWindowId, "마지막 포커스 창은 팝업");
        const r = await h.turn([describe, { text: "끝" }], { panel: popup, noReload: true });
        const page = okResult(r, "describe_page");
        expect(page.title === "W1 페이지", `팝업 창 자신이 아니라 묶인 창의 탭을 읽는다(title='${page.title}')`);
        // 쉬는 패널(옛 화면)의 늦은 요청은 받지 않는다.
        const mark = h.logs.length;
        await h.panel.evaluate(() => globalThis.__sbpPanel.post({ kind: "user_msg", text: "늦은 요청", conversationId: "late" }));
        await waitUntil(() => h.logs.slice(mark).some((l) => l.includes("ui:refused")), { label: "늦은 요청 거절" });
        // 팝업을 닫으면 패널이 다시 맡는다(새 대화).
        await h.sw.evaluate(async (id) => chrome.windows.remove(id), popupWindowId);
        await h.panel.locator("textarea.composer-input").waitFor({ timeout: 5000 });
        const r2 = await h.turn([describe, { text: "끝" }], { noReload: true });
        expect(okResult(r2, "describe_page").title === "W1 페이지", "패널에서 다시 요청");
      } finally {
        await cleanup(h);
      }
    },
  },
  {
    name: "다른 일반 창으로 포커스를 옮긴 뒤에도 팝업 창의 요청은 묶인 창의 탭에서 작업하고, 다른 창은 건드리지 않는다",
    pages: { "/w1": W1_PAGE },
    pages2: { "/w2": W2_PAGE },
    async run(h) {
      await setup(h);
      const extra = [];
      try {
        await h.tab.goto(`${h.base}/w1`);
        await h.tab.bringToFront();
        const { popup, W } = await moveToPopup(h);
        const w2 = await newWindow(h, [`${h.base2}/w2`]);
        extra.push(w2.id);
        await focus(h, w2.id);
        expect((await lastFocused(h)) === w2.id, "마지막 포커스 창은 W2");
        const r = await h.turn([describe, { text: "끝" }], { panel: popup, noReload: true });
        const page = okResult(r, "describe_page");
        expect(page.title === "W1 페이지", `W2가 아니라 묶인 창 W의 탭(title='${page.title}', W=${W})`);
        expect(h.hits.filter((x) => x === "2/w2").length === 1, "W2 탭은 다시 읽지 않음");
      } finally {
        await cleanup(h, extra);
      }
    },
  },
  {
    name: "승인을 기다리는 중에 옮기면 카드와 대화 허락이 팝업으로 이어지고, 옛 화면의 늦은 승인은 받지 않으며, 주지 않은 허락은 다시 묻는다",
    pages: { "/t": T_PAGE, "/doc": DOC_PAGE },
    async run(h) {
      await setup(h);
      try {
        const rl = [{ tool: "read_linked_pages", args: { urls: [`${h.base}/doc`] } }, { text: "읽음" }];
        const r1 = await h.turn(rl, { path: "/t", onCard: (c) => c.locator(".btn-approve-chat").click() });
        expect(r1.cards === 1, `링크 읽기는 카드로 대화 허락(cards=${r1.cards}, tools=${JSON.stringify(r1.tools.map((t) => [t.name, t.error ?? "ok"]))}, logs=${r1.logs.filter((l) => l.includes("turn:tab")).join("|")})`);
        const r2 = await h.turn([findC, { click: "누르기" }, { text: "끝" }], { noReload: true, keepRunning: true });
        expect(r2.stoppedAtCard, "누르기 카드에서 기다림");
        const callId = await h.panel.locator(".tool-pending:not(.resolved)").last().getAttribute("data-call-id");
        expect(callId, "카드의 callId");
        const { popup } = await moveToPopup(h);
        const card = popup.locator(`.tool-pending[data-call-id="${callId}"]:not(.resolved)`);
        await card.waitFor({ timeout: 5000 });
        expect((await popup.locator(".chat-grant-bar").count()) > 0, "대화 허락 표시가 팝업에 이어진다");
        expect((await h.panel.locator(".tool-pending .btn-approve:visible").count()) === 0, "옛 화면에는 누를 수 있는 카드 버튼이 없다(대화 화면은 숨김)");
        // 옛 포트로 늦은 승인을 직접 보내도 받지 않는다.
        const mark = h.logs.length;
        await h.panel.evaluate((cid) => globalThis.__sbpPanel.post({ kind: "approve_tool", callId: cid }), callId);
        await waitUntil(() => h.logs.slice(mark).some((l) => l.includes("ui:refused")), { label: "늦은 승인 거절" });
        await sleep(600);
        expect((await h.tab.locator("#out").innerText()) === "", "늦은 승인으로 누르지 않음");
        expect((await card.count()) === 1, "팝업의 카드는 그대로 기다림");
        // 팝업에서 승인하면 실행하고 턴이 끝난다.
        await card.locator(".btn-approve").click();
        await waitUntil(async () => (await h.tab.locator("#out").innerText()) === "눌림", { label: "팝업 승인으로 누름" });
        await waitUntil(async () => !(await popup.locator("button.composer-btn.danger").count()), { timeoutMs: 10_000, label: "팝업에서 턴 끝" });
        // 준 대화 허락은 이어진다(다시 묻지 않음).
        const r3 = await h.turn(rl, { panel: popup, noReload: true });
        expect(r3.cards === 0 && !r3.stoppedAtCard, `허락한 링크 읽기는 묻지 않는다(cards=${r3.cards})`);
        // 주지 않은 허락은 넓어지지 않는다(누르기는 다시 묻는다).
        const r4 = await h.turn([findC, { click: "누르기" }, { text: "끝" }], { panel: popup, noReload: true });
        expect(r4.stoppedAtCard, "누르기는 다시 카드");
      } finally {
        await cleanup(h);
      }
    },
  },
  {
    name: "따라가던 탭에서 팝업 창으로 돌아와 승인하면 따라간 탭에서 실행하고, 다른 일반 창에 포커스가 있으면 막는다",
    pages: { "/shop": LINK_PAGE, "/booking": BOOKING_PAGE },
    pages2: { "/w2": W2_PAGE },
    async run(h) {
      await setup(h);
      const extra = [];
      try {
        await h.tab.goto(`${h.base}/shop`);
        await h.tab.bringToFront();
        const { popup, popupWindowId } = await moveToPopup(h);
        // 승인할 때마다 팝업 창에 포커스를 둔다(사용자가 팝업으로 돌아와 누름).
        const r = await h.turn([findC, { click: "예약" }, findC, { click: "시간 보기" }, { text: "끝" }], {
          panel: popup,
          noReload: true,
          onCard: async (c) => {
            await focus(h, popupWindowId);
            await c.locator(".btn-approve").click();
          },
        });
        const clicks = r.tools.filter((t) => t.name === "click_element");
        expect(clicks.length === 2 && clicks.every((c) => !c.error), `두 클릭 모두 실행(${JSON.stringify(clicks.map((c) => c.error ?? "ok"))})`);
        expect(clicks[0].result?.effect?.popup?.opened?.followed, "새 탭을 따라감");
        const booking = h.ctx.pages().find((p) => p.url().endsWith("/booking"));
        expect(booking && (await booking.title()) === "눌린 예약", "따라간 탭에서 누름");
        await booking?.close();
        // 대조: 다른 일반 창에 포커스가 있으면 따라간 탭이 앞에 보이지 않는 것으로 막는다(포커스 검사를 한꺼번에 풀지 않음).
        await h.tab.goto(`${h.base}/shop`);
        const w2 = await newWindow(h, [`${h.base2}/w2`], false);
        extra.push(w2.id);
        const r2 = await h.turn([findC, { click: "예약" }, findC, { click: "시간 보기" }, { text: "끝" }], {
          panel: popup,
          noReload: true,
          onCard: async (c, n) => {
            await focus(h, n === 1 ? popupWindowId : w2.id);
            await c.locator(".btn-approve").click();
          },
        });
        // 앞 턴의 늦은 결과 줄이 섞일 수 있어 이 턴의 마지막 두 클릭(예약·시간 보기)을 본다.
        const c2 = r2.tools.filter((t) => t.name === "click_element").slice(-2);
        expect(c2.length === 2 && !c2[0].error && String(c2[1].error ?? "").includes(TAB_POPUP_HIDDEN), `다른 창 포커스면 막힘(${JSON.stringify(r2.tools.map((t) => [t.name, t.args, String(t.error ?? "ok").slice(0, 40)]))})`);
      } finally {
        await cleanup(h, extra);
      }
    },
  },
  {
    name: "팝업 창에서 반복 작업을 이어서 진행하면 작업 탭을 묶인 브라우저 창에 연다(다른 창에 포커스가 있어도)",
    pages: { "/watch": WATCH },
    pages2: { "/w2": W2_PAGE },
    async run(h) {
      await setup(h);
      const extra = [];
      const tasks = () => h.panel.evaluate(async () => (await chrome.runtime.sendMessage({ kind: "repeat_list" })).data);
      const waitTasks = (pred, label) => waitUntil(async () => pred(await tasks()), { timeoutMs: 10_000, intervalMs: 250, label });
      try {
        await h.sw.evaluate(() => {
          globalThis.__draft = { verdict: "unmet", reason: "아직" };
        });
        await h.turn([{ tool: "schedule_repeat_task", args: { title: "여름 공연 예매", url: `${h.base}/watch`, check: "예매하기가 눌림", then: "R석 2장 예약", intervalMinutes: 10 } }, { text: "등록했습니다." }], {
          path: "/watch",
          approve: true,
        });
        await waitTasks((l) => l[0]?.lastCheck, "첫 확인");
        const id = (await tasks())[0].id;
        await h.sw.evaluate(() => {
          globalThis.__draft = { verdict: "met", reason: "열림" };
          globalThis.__steps = [{ text: "확인했습니다." }];
        });
        await h.panel.evaluate(async (id) => chrome.runtime.sendMessage({ kind: "repeat_run_now", id }), id);
        await waitTasks((l) => l[0].status === "triggered", "조건 맞음");
        const { popup, W } = await moveToPopup(h);
        const w2 = await newWindow(h, [`${h.base2}/w2`]);
        extra.push(w2.id);
        await focus(h, w2.id);
        const bar = popup.locator(".repeat-bar");
        await bar.waitFor({ timeout: 5000 });
        const before = await h.sw.evaluate(async () => (await chrome.tabs.query({})).map((t) => t.id));
        await bar.getByRole("button", { name: "이어서 진행" }).click();
        await waitTasks((l) => l[0].status === "started", "이어서 진행함");
        const opened = await h.sw.evaluate(
          async ({ before, url }) => (await chrome.tabs.query({})).filter((t) => !before.includes(t.id) && t.url === url).map((t) => t.windowId),
          { before, url: `${h.base}/watch` },
        );
        expect(opened.length === 1 && opened[0] === W, `작업 탭은 묶인 창 W에(${JSON.stringify(opened)}, W=${W}, W2=${w2.id})`);
        await waitUntil(async () => (await popup.locator(".bubble-user").first().innerText().catch(() => "")).includes("R석 2장 예약"), { label: "팝업에 첫 요청 글" });
      } finally {
        await cleanup(h, extra);
      }
    },
  },
  {
    name: "아이콘(팝업 모드)으로 연 팝업: 묶인 창이 닫히면 진행 중 작업을 멈추고 새 요청을 받지 않는다",
    pages: { "/t": T_PAGE },
    async run(h) {
      await setup(h);
      await h.settings({ toolbarOpens: "popup" });
      const extra = [];
      try {
        const w3 = await newWindow(h, [`${h.base}/t`]);
        extra.push(w3.id);
        const { popup, W } = await waitPopupPage(h, () => h.sw.evaluate((id) => globalThis.__sbpPorts.openFromAction(id), w3.id));
        expect(W === w3.id, `아이콘을 누른 창에 묶인다(W=${W})`);
        const r = await h.turn([findC, { click: "누르기" }, { text: "끝" }], { panel: popup, noReload: true, keepRunning: true });
        expect(r.stoppedAtCard, "누르기 카드에서 기다림");
        await h.sw.evaluate((id) => chrome.windows.remove(id), w3.id);
        await popup.locator(".surface-notice").waitFor({ timeout: 5000 });
        expect((await popup.locator(".surface-notice").innerText()).includes("연결된 브라우저 창이 닫혔습니다"), "팝업에 묶인 창 닫힘 안내");
        const mark = h.logs.length;
        await popup.evaluate(() => globalThis.__sbpPanel.post({ kind: "user_msg", text: "새 요청", conversationId: "x" }));
        await waitUntil(() => h.logs.slice(mark).some((l) => l.includes("ui:refused")), { label: "새 요청 거절" });
        expect(h.logs.some((l) => l.includes("ui:browser_closed")), "묶인 창 닫힘을 봄");
        expect(h.logs.slice(mark).every((l) => !l.includes("[SBP turn:tab]")), "새 턴을 시작하지 않음");
      } finally {
        await cleanup(h, extra);
      }
    },
  },
  {
    name: "작업 탭이 다른 창으로 옮겨지면 진행 중 작업을 멈추고(카드 닫힘·안내), 다음 요청은 묶인 창의 지금 탭에서 한다",
    pages: { "/t": T_PAGE, "/w1": W1_PAGE },
    async run(h) {
      await setup(h);
      const extra = [];
      try {
        const w3 = await newWindow(h, [`${h.base}/t`, `${h.base}/w1`]);
        extra.push(w3.id);
        await h.sw.evaluate(async (tabId) => chrome.tabs.update(tabId, { active: true }), w3.tabIds[0]);
        const { popup } = await waitPopupPage(h, () => h.sw.evaluate((id) => globalThis.__sbpPorts.openFromAction(id), w3.id));
        const r = await h.turn([findC, { click: "누르기" }, { text: "끝" }], { panel: popup, noReload: true, keepRunning: true });
        expect(r.stoppedAtCard, "누르기 카드에서 기다림");
        const mainWindow = await windowOfTab(h, h.tab);
        await h.sw.evaluate(async ({ tabId, windowId }) => chrome.tabs.move(tabId, { windowId, index: -1 }), { tabId: w3.tabIds[0], windowId: mainWindow });
        await waitUntil(async () => (await popup.locator(".tool-pending:not(.resolved)").count()) === 0, { label: "카드가 닫힘" });
        await waitUntil(async () => (await popup.locator(".bubble-info, .info-bubble, [class*=info]").allInnerTexts()).some((t) => t.includes("다른 창으로 옮겨져")), {
          label: "탭 이동 안내",
          detail: async () => (await popup.locator("main").innerText()).slice(-300),
        });
        expect(!(await popup.locator("button.composer-btn.danger").count()), "응답 중 표시가 꺼짐");
        const r2 = await h.turn([describe, { text: "끝" }], { panel: popup, noReload: true });
        expect(okResult(r2, "describe_page").title === "W1 페이지", "다음 요청은 묶인 창의 지금 탭");
      } finally {
        await cleanup(h, extra);
      }
    },
  },
  {
    name: "승인을 기다리는 사이 작업 탭이 도우미의 확장 페이지로 바뀌면 승인해도 그 탭을 건드리지 않는다",
    pages: { "/w1": W1_PAGE },
    pages2: { "/w2": W2_PAGE },
    async run(h) {
      await setup(h);
      try {
        await h.tab.goto(`${h.base}/w1`);
        await h.tab.bringToFront();
        const { popup } = await moveToPopup(h);
        const r = await h.turn([{ tool: "navigate_to_url", args: { url: `${h.base2}/w2` } }, { text: "끝" }], { panel: popup, noReload: true, keepRunning: true });
        expect(r.stoppedAtCard, "이동 카드에서 기다림");
        await h.tab.goto(h.optionsUrl);
        await popup.locator(".tool-pending:not(.resolved) .btn-approve").click();
        await waitUntil(async () => !(await popup.locator("button.composer-btn.danger").count()), { timeoutMs: 10_000, label: "턴 끝" });
        const nav = (await h.sw.evaluate(() => globalThis.__toolLog)).find((t) => t.name === "navigate_to_url");
        expect(nav && String(nav.error ?? "").includes("도우미 화면"), `확장 페이지는 대상이 아님(${String(nav?.error ?? "ok").slice(0, 60)})`);
        expect(h.tab.url().startsWith(h.optionsUrl), `탭은 그대로(${h.tab.url()})`);
      } finally {
        await h.tab.goto(`${h.base}/w1`).catch(() => {});
        await cleanup(h);
      }
    },
  },
  {
    name: "펼쳐 고친 저장 카드는 옮겨도 고친 그대로 보이고, 초안을 다시 묻지 않는다",
    pages: { "/s": `<title>가격 검색</title><main><h1>검색 결과</h1><p id=out></p></main>` },
    async run(h) {
      await setup(h, "auto");
      try {
        await h.sw.evaluate(() => {
          globalThis.__draftDelayMs = 0;
          globalThis.__draftReqs = [];
          globalThis.__draft = { name: "가격 검색", purpose: "상품 검색", params: [{ index: 0, mode: "slot", slot: "상품명", optional: false }] };
        });
        await h.turn([{ tool: "navigate_to_url", args: { url: `${h.base}/s?q=a` } }, { text: "끝" }], { path: "/s" });
        await h.panel.getByText("이 페이지 기억하기").click({ timeout: 5000 });
        const card = h.panel.locator(".page-offer.open");
        await waitUntil(async () => (await card.count()) === 1 && (await card.locator("input").first().inputValue()) === "가격 검색", { label: "초안 반영" });
        await card.locator("input").first().fill("내가 고친 이름");
        const reqs = await h.sw.evaluate(() => globalThis.__draftReqs.length);
        const { popup } = await moveToPopup(h);
        const moved = popup.locator(".page-offer.open");
        await moved.waitFor({ timeout: 5000 });
        expect((await moved.locator("input").first().inputValue()) === "내가 고친 이름", "고친 이름 그대로");
        await sleep(1000);
        expect((await h.sw.evaluate(() => globalThis.__draftReqs.length)) === reqs, "초안을 다시 묻지 않음");
      } finally {
        await cleanup(h);
      }
    },
  },
  {
    name: "창 하나에 화면 하나: 같은 창의 둘째 패널은 대화를 맡지 않고(다른 화면에서 사용 중) 요청·옮기기를 거절하며, 첫 패널만 옮긴다",
    pages: { "/w1": W1_PAGE },
    async run(h) {
      await setup(h);
      const other = await h.ctx.newPage();
      try {
        await other.goto(`chrome-extension://${h.extId}/src/sidepanel/index.html`);
        await other.locator(".surface-notice").waitFor({ timeout: 5000 });
        expect((await other.locator(".surface-notice").innerText()).includes("다른 화면에서 사용 중"), "둘째 패널은 다른 화면에서 사용 중");
        const mark = h.logs.length;
        await other.evaluate(() => globalThis.__sbpPanel.post({ kind: "user_msg", text: "둘째 요청", conversationId: "x" }));
        await other.evaluate(() => globalThis.__sbpPanel.post({ kind: "move_begin", conversationId: "겹침" }));
        await waitUntil(() => h.logs.slice(mark).filter((l) => l.includes("ui:refused")).length >= 2, { label: "둘째 패널의 요청·옮기기 거절" });
        expect((await h.sw.evaluate(() => globalThis.__sbpPorts.handoffCount())) === 0, "옮기기 기록 없음");
        await h.tab.goto(`${h.base}/w1`);
        await h.tab.bringToFront();
        const { popup } = await moveToPopup(h);
        void popup;
        expect((await bindings(h)).length === 1, "팝업은 하나");
        const s = await surfaces(h);
        expect(s.filter((x) => x.moving).length === 0 && (await h.sw.evaluate(() => globalThis.__sbpPorts.handoffCount())) === 0, `옮기는 중 남은 것 없음(${JSON.stringify(s)})`);
      } finally {
        await other.close().catch(() => {});
        await cleanup(h);
      }
    },
  },
  {
    name: "다른 창의 탭에서 승인을 기다리는 대화는 옮기지 않고(창을 먼저 확인), 패널에서 그대로 승인할 수 있다",
    pages: { "/t": T_PAGE },
    async run(h) {
      await setup(h);
      const extra = [];
      try {
        const w3 = await newWindow(h, [`${h.base}/t`]);
        extra.push(w3.id);
        await focus(h, w3.id);
        const r = await h.turn([findC, { click: "누르기" }, { text: "끝" }], { noReload: true, keepRunning: true });
        expect(r.stoppedAtCard, "누르기 카드에서 기다림");
        await h.panel.click("button.open-window-btn");
        await waitUntil(async () => (await h.panel.getByText("다른 브라우저 창의 탭").count()) > 0, {
          label: "옮기지 않음 안내",
          detail: async () => `${JSON.stringify(await bindings(h))} ${JSON.stringify(await surfaces(h))} ${h.logs.filter((l) => /turn:tab|ui:/.test(l)).slice(-6).join(" | ")}`,
        });
        expect((await bindings(h)).length === 0, "팝업을 만들지 않음");
        await h.panel.locator(".tool-pending:not(.resolved) .btn-approve").click();
        const w3page = h.ctx.pages().find((p) => p.url().startsWith(`${h.base}/t`) && p !== h.tab);
        await waitUntil(async () => (await w3page?.locator("#out").innerText()) === "눌림", { label: "패널 승인으로 누름" });
      } finally {
        await cleanup(h, extra);
      }
    },
  },
  {
    name: "아이콘(팝업 모드)은 패널이 대화를 맡은 창에서 빈 팝업만 열고(다른 화면에서 사용 중), 패널의 대화·쓰던 글은 그대로 둔다",
    pages: { "/w1": W1_PAGE },
    async run(h) {
      await setup(h);
      await h.settings({ toolbarOpens: "popup" });
      try {
        await h.tab.goto(`${h.base}/w1`);
        await h.tab.bringToFront();
        await h.turn([{ text: "첫 답" }], { noReload: true, text: "패널 대화" });
        await h.panel.fill("textarea.composer-input", "쓰던 글");
        const W = await windowOfTab(h, h.tab);
        const wait = h.ctx.waitForEvent("page", { predicate: (p) => p.url().includes(PANEL_PATH), timeout: 10_000 });
        await h.sw.evaluate((id) => globalThis.__sbpPorts.openFromAction(id), W);
        const popup = await wait;
        await popup.locator(".surface-notice").waitFor({ timeout: 5000 });
        expect((await popup.locator(".surface-notice").innerText()).includes("다른 화면에서 사용 중"), "팝업은 다른 화면에서 사용 중");
        const [b] = await bindings(h);
        expect(b.owner === "panel", `대화는 패널이 맡음(${JSON.stringify(b)})`);
        expect((await h.panel.locator(".surface-notice").count()) === 0, "패널은 그대로 맡음");
        expect((await h.panel.locator("textarea.composer-input").inputValue()) === "쓰던 글", "쓰던 글 그대로");
        expect((await h.panel.locator(".bubble-user").allInnerTexts()).some((t) => t.includes("패널 대화")), "패널 대화 그대로");
        // 아이콘을 다시 누르면 그 팝업을 앞으로 가져올 뿐(새로 만들거나 옮기지 않음).
        await h.sw.evaluate((id) => globalThis.__sbpPorts.openFromAction(id), W);
        await sleep(500);
        expect((await bindings(h)).length === 1, "팝업은 하나");
        // 패널의 ⧉는 이미 팝업이 있어 옮기지 않고 안내한다.
        await h.panel.fill("textarea.composer-input", "");
        await h.panel.click("button.open-window-btn");
        await waitUntil(async () => (await h.panel.getByText("팝업 창을 닫은 뒤 다시").count()) > 0, { label: "옮기지 않음 안내" });
        // 패널은 계속 요청을 받는다(같은 대화). 패널 요청의 대상 탭 규칙(마지막 포커스 창)은 바꾸지 않았고 headless에서는 팝업에서 포커스가
        // 돌아오지 않으므로, 이 턴은 기본 하네스 탭 대역으로 대상 탭을 정한다(여기서 보는 것은 대화가 이어지는지).
        await h.sw.evaluate(() => {
          globalThis.__realTabQuery = false;
        });
        const r = await h.turn([describe, { text: "끝" }], { noReload: true, text: "둘째" });
        expect(okResult(r, "describe_page").title === "W1 페이지", "패널에서 계속 요청");
        const req = await h.sw.evaluate(() => JSON.stringify(globalThis.__modelReqs?.at(-1)?.body?.messages ?? []));
        expect(req.includes("패널 대화"), "같은 대화가 이어진다");
      } finally {
        await cleanup(h);
      }
    },
  },
];

void Fail;
