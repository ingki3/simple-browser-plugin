// 말풍선 전달(#353): 말풍선의 [전달]에서 고른 매체로 그 글을 승인 카드 없이 그대로 보낸다. 받는 화면은 지금 대화를 맡는 사이드 패널과
// 팝업 창뿐이라(하네스의 패널은 일반 탭) 실제 팝업 창과 실제 사이드 패널에서 시험한다. 텔레그램·카카오 대역은 telegram.mjs·kakao-send.mjs의 것.
import { ask, expect, waitUntil } from "../lib.mjs";
import { connect as connectTelegram } from "./telegram.mjs";
import { connect as connectKakao } from "./kakao-send.mjs";
import { cleanup, moveToPopup, setup, waitPopupPage } from "./popup-window.mjs";

const SECRET = "Harness-Pw-2100";
const TOKEN2 = "654321:BBBBBBBBBBBBBBBBBBBBBBBBBBBB";
const ARTICLE = `<title>글</title><main><h1>제목</h1><p>본문</p><p id=out></p></main>`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tgTexts = (h) => h.sw.evaluate(() => globalThis.__tg.sent.filter((m) => !m.reply_markup).map((m) => m.text));
const tgCalls = (h) => h.sw.evaluate(() => globalThis.__tg.calls.filter((c) => c === "sendMessage").length);
const kkTexts = (h) => h.sw.evaluate(() => globalThis.__kk.memo.map((m) => m.template?.text));
const clearSent = (h) =>
  h.sw.evaluate(() => {
    if (globalThis.__tg) {
      globalThis.__tg.sent = [];
      globalThis.__tg.calls = [];
    }
    if (globalThis.__kk) globalThis.__kk.memo = [];
  });
const holdTg = (h) =>
  h.sw.evaluate(() => {
    globalThis.__tg.holdReply = new Promise((r) => (globalThis.__tgOpen = r));
  });
const openTg = (h) =>
  h.sw.evaluate(() => {
    globalThis.__tgOpen?.();
    if (globalThis.__tg) globalThis.__tg.holdReply = null;
  });
const waitHolding = (h) => waitUntil(() => h.sw.evaluate(() => globalThis.__tg.holding === true), { label: "텔레그램 대역이 응답을 붙잡음" });

// 패널이 보내는 전달 요청을 기록하고, 붙잡거나(hold) 응답을 버린다(drop: 요청은 가고 답만 끊김).
const wrapRequests = (page) =>
  page.evaluate(() => {
    const real = chrome.runtime.sendMessage.bind(chrome.runtime);
    window.__fwd = { msgs: [], mode: null, open: null };
    chrome.runtime.sendMessage = async (m, ...rest) => {
      if (m?.kind !== "forward_send") return real(m, ...rest);
      window.__fwd.msgs.push(m);
      if (window.__fwd.mode === "hold") await new Promise((r) => (window.__fwd.open = r));
      if (window.__fwd.mode === "drop") {
        await real(m, ...rest);
        throw new Error("message channel closed");
      }
      return real(m, ...rest);
    };
  });
const requests = (page) => page.evaluate(() => window.__fwd.msgs);

const answer = (page) => page.locator(".msg-assistant").last();
const mine = (page) => page.locator(".msg-user").last();
const pick = async (bubble, name) => {
  await bubble.locator(".forward-btn").click();
  await bubble.locator(".forward-pick", { hasText: name }).click();
};
const statusText = (bubble) => bubble.locator(".forward-status").innerText();
const waitStatus = (bubble, part, timeoutMs = 8000) =>
  waitUntil(async () => (await bubble.locator(".forward-status").count()) > 0 && (await statusText(bubble)).includes(part), {
    timeoutMs,
    label: `전달 결과 '${part}'`,
    detail: async () => ((await bubble.locator(".forward-status").count()) ? await statusText(bubble) : "표시 없음"),
  });
// 카카오 로그인 기한을 ms 뒤로 맞춘다(그 뒤로 저장소는 바뀌지 않는다).
const expireKakaoIn = (h, ms) =>
  h.sw.evaluate(async (after) => {
    const { kakao } = await chrome.storage.local.get("kakao");
    await chrome.storage.local.set({ kakao: { ...kakao, refreshExpiresAt: Date.now() + after } });
  }, ms);
const waitButtons = (page, n) => waitUntil(async () => (await page.locator(".forward-btn").count()) === n, { label: `전달 버튼 ${n}개`, detail: async () => String(await page.locator(".forward-btn").count()) });

// 매체를 연결하고 대화를 팝업 창으로 옮긴 뒤 fn을 부른다. 끝나면 붙잡은 응답·팝업·identity 대역을 정리한다.
const inPopup = (which, fn) => async (h) => {
  await setup(h);
  let opt = null;
  try {
    if (which.includes("telegram")) await connectTelegram(h);
    if (which.includes("kakao")) opt = await connectKakao(h);
    await h.tab.bringToFront();
    const { popup } = await moveToPopup(h);
    await wrapRequests(popup);
    const say = (text, over = {}) => h.turn([{ text }], { panel: popup, ...over });
    await fn(h, { popup, opt, say });
  } finally {
    await openTg(h).catch(() => {});
    await h.sw
      .evaluate(() => {
        if (globalThis.__kk) globalThis.__kk.holdMemo = false;
        globalThis.__kkRelease?.("memo");
      })
      .catch(() => {});
    await cleanup(h);
    await h.sw.evaluate(() => {
      delete chrome.identity;
    });
  }
};

// Playwright가 잡지 않는 대상(실제 사이드 패널·다시 뜬 워커)에 브라우저 CDP로 붙는다. 돌려준 함수는 그 대상에서 식을 계산한다.
// 대상이 사라져 답이 오지 않아도 기다림이 끝나게, 요청마다 제한 시간을 두고 세션이 분리되면 바로 실패로 끝낸다.
const CDP_TIMEOUT_MS = 10_000;
async function attach(browser, targetId) {
  const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: false });
  let seq = 0;
  const waiting = new Map();
  let detached = false;
  browser.on("Target.receivedMessageFromTarget", (e) => {
    if (e.sessionId !== sessionId) return;
    const m = JSON.parse(e.message);
    waiting.get(m.id)?.resolve(m);
  });
  browser.on("Target.detachedFromTarget", (e) => {
    if (e.sessionId !== sessionId) return;
    detached = true;
    for (const w of waiting.values()) w.reject(new Error("CDP 세션이 분리됨"));
  });
  return async (expression) => {
    if (detached) throw new Error("CDP 세션이 분리됨");
    const n = ++seq;
    let timer;
    const done = new Promise((resolve, reject) => {
      waiting.set(n, { resolve, reject });
      timer = setTimeout(() => reject(new Error(`CDP 응답 없음(${CDP_TIMEOUT_MS}ms)`)), CDP_TIMEOUT_MS);
      browser.send("Target.sendMessageToTarget", { sessionId, message: JSON.stringify({ id: n, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true, userGesture: true } }) }).catch(reject);
    }).finally(() => {
      clearTimeout(timer);
      waiting.delete(n);
    });
    const m = await done;
    if (m.result?.exceptionDetails) throw new Error(`평가 실패: ${m.result.exceptionDetails.text}`);
    return m.result?.result?.value;
  };
}

async function openSidePanel(h) {
  const browser = await h.ctx.browser().newBrowserCDPSession();
  const targets = async () => (await browser.send("Target.getTargets")).targetInfos.filter((t) => t.url.includes("/src/sidepanel/index.html")).map((t) => t.targetId);
  const before = await targets();
  const opt = h.optionsPages()[0] ?? (await h.openOptions("model"));
  await opt.evaluate(async () => {
    const w = await chrome.windows.getCurrent();
    await chrome.sidePanel.open({ windowId: w.id });
  });
  const id = await waitUntil(async () => (await targets()).find((t) => !before.includes(t)), { timeoutMs: 8000, label: "사이드 패널이 열림" });
  return attach(browser, id);
}

// [전달]을 같은 자리에서 연달아 누른다(실제 마우스 입력, 좌표는 처음 한 번만 잰다). 누른 순간마다 어디에 닿았는지 돌려준다.
async function clickInPlace(page, btn, times) {
  const b = await btn.boundingBox();
  await page.evaluate(() => {
    window.__hits = [];
    window.__onHit ??= (e) => window.__hits.push({ cls: e.target.className, detail: e.detail });
    document.addEventListener("click", window.__onHit, true);
  });
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  for (let i = 1; i <= times; i++) {
    await page.mouse.down({ clickCount: i });
    await page.mouse.up({ clickCount: i });
    await sleep(60);
  }
  await sleep(200);
  return page.evaluate(() => window.__hits);
}

// 말풍선의 [전달]이 대화 목록의 보이는 아래 끝에 오게 스크롤한다(펼치면 화면이 밀리는 자리).
const toBottomEdge = (btn) =>
  btn.evaluate((el) => {
    const list = el.closest(".message-list");
    list.scrollTop += el.getBoundingClientRect().bottom - list.getBoundingClientRect().bottom + 1;
  });

const inPlaceScenario = (which, names) => ({
  name: `말풍선 전달: [전달]을 같은 자리에서 두 번·세 번 눌러도 보내지 않고, 한 번 클릭과 키보드로 고르면 한 번 보낸다(${names.join("·")})`,
  run: inPopup(which, async (h, { popup, say }) => {
    const name = names.at(-1);
    let onPick = 0;
    const check = async (bubble, label, edge) => {
      const btn = bubble.locator(".forward-btn");
      const picks = bubble.locator(".forward-pick");
      const fold = async () => {
        if (await picks.count()) await btn.click();
        expect((await picks.count()) === 0, `${label}: 접힘`);
      };
      for (const times of [2, 3]) {
        await fold();
        if (edge) await toBottomEdge(btn);
        await sleep(100);
        const hits = await clickInPlace(popup, btn, times);
        const at = `${label} ${times}번(${JSON.stringify(hits)})`;
        expect(hits.length === times && hits[0].cls.includes("forward-btn"), `${at}: 모두 눌림`);
        expect((await requests(popup)).length === 0 && (await bubble.locator(".forward-status").count()) === 0, `${at}: 보내지 않음`);
        onPick += hits.filter((x) => x.cls === "forward-pick").length;
      }
      // 펼쳐도 [전달]의 가로 자리는 그대로다.
      await fold();
      const before = await btn.boundingBox();
      await btn.click();
      const after = await btn.boundingBox();
      expect(Math.abs(before.x - after.x) < 0.5 && (await picks.count()) === names.length, `${label}: 펼쳐도 자리가 그대로(${before.x} → ${after.x})`);
      await picks.filter({ hasText: name }).click();
      await waitStatus(bubble, `${name}으로 보냈습니다`);
      expect((await requests(popup)).length === 1, `${label}: 한 번 클릭은 한 번 보냄`);
      for (const [i, key] of ["Enter", "Space"].entries()) {
        await btn.focus();
        await popup.keyboard.press(key);
        for (let n = 0; n < names.length; n++) await popup.keyboard.press("Tab");
        await popup.keyboard.press(key);
        await waitUntil(async () => (await requests(popup)).length === i + 2, { label: `${label}: ${key}로 보냄` });
        await waitStatus(bubble, `${name}으로 보냈습니다`);
      }
      await popup.evaluate(() => (window.__fwd.msgs = []));
    };
    for (const width of [320, 700]) {
      await popup.setViewportSize({ width, height: 600 });
      await say("짧은 답");
      await check(mine(popup), `내 요청 ${width}px`, false);
      await check(answer(popup), `답 ${width}px`, false);
      await say(Array.from({ length: 40 }, (_, i) => `${i + 1}번째 줄`).join("\n\n"));
      onPick = 0;
      await check(mine(popup), `내 요청 ${width}px 아래 끝`, true);
      await check(answer(popup), `답 ${width}px 대화 맨 아래`, true);
      // 화면이 밀려 뒤 클릭이 실제로 매체 단추에 닿은 경우가 있어야 가드를 본 것이다.
      expect(onPick > 0, `${width}px: 뒤 클릭이 매체 단추에 닿은 경우가 있음`);
    }
    const sent = await h.sw.evaluate(() => (globalThis.__tg?.sent.filter((m) => !m.reply_markup).length ?? 0) + (globalThis.__kk?.memo.length ?? 0));
    expect(sent > 0, "정상 선택은 실제로 감");
  }),
});

export default [
  inPlaceScenario(["telegram"], ["텔레그램"]),
  inPlaceScenario(["telegram", "kakao"], ["텔레그램", "카카오톡"]),
  {
    name: "말풍선 전달: 연결된 매체가 있을 때만 [전달]이 보이고, 연결·해제를 따라 나타나고 사라진다",
    run: inPopup([], async (h, { popup, say }) => {
      await say("첫 답");
      expect((await popup.locator(".forward-btn").count()) === 0, "연결 전에는 버튼 없음");
      await connectTelegram(h);
      await waitButtons(popup, 2);
      await answer(popup).locator(".forward-btn").click();
      expect((await popup.locator(".forward-pick").allInnerTexts()).join() === "텔레그램", "연결한 매체만 보임");
      const opt = await connectKakao(h);
      await waitUntil(async () => (await popup.locator(".forward-pick").count()) === 0, { label: "연결이 바뀌면 펼친 목록이 접힘" });
      await answer(popup).locator(".forward-btn").click();
      expect((await popup.locator(".forward-pick").allInnerTexts()).join() === "텔레그램,카카오톡", "두 매체");
      await ask(h, { kind: "telegram_disconnect" });
      await waitUntil(async () => !(await popup.locator(".forward-pick").count()), { label: "해제하면 접힘" });
      await answer(popup).locator(".forward-btn").click();
      expect((await popup.locator(".forward-pick").allInnerTexts()).join() === "카카오톡", "남은 매체만");
      // 펼친 채 구성이 바뀌었다가 원래대로 돌아온다(카카오만 → 둘 → 카카오만).
      const linked = () => ask(h, { kind: "telegram_status" }).then((r) => r.data.connected);
      await connectTelegram(h);
      await waitUntil(async () => (await popup.locator(".forward-pick").count()) === 0, { label: "구성이 바뀌면 접힘" });
      await ask(h, { kind: "telegram_disconnect" });
      await waitUntil(async () => !(await linked()), { label: "텔레그램 해제" });
      await sleep(500);
      expect((await popup.locator(".forward-btn").count()) === 2 && (await popup.locator(".forward-pick").count()) === 0, "원래 구성으로 돌아와도 저절로 펼쳐지지 않음");
      await answer(popup).locator(".forward-btn").click();
      expect((await popup.locator(".forward-pick").allInnerTexts()).join() === "카카오톡", "다시 누르면 펼쳐짐");
      await opt.evaluate(() => chrome.runtime.sendMessage({ kind: "kakao_disconnect" }));
      await waitButtons(popup, 0);
    }),
  },
  {
    name: "말풍선 전달: 답과 내 요청을 텔레그램·카카오톡으로 원문 그대로, 승인 카드 없이(ask) 보내고 로그에 글·토큰을 남기지 않는다",
    run: inPopup(["telegram", "kakao"], async (h, { popup, say }) => {
      const text = "**굵은** 답입니다\n- 첫째 줄\n- 둘째 줄";
      await say(text, { text: "정리해 줘요 부탁" });
      await waitButtons(popup, 2);
      expect((await answer(popup).locator(".forward-btn").getAttribute("aria-label")) === "이 답 전달" && (await mine(popup).locator(".forward-btn").getAttribute("aria-label")) === "내 요청 전달", "이름 구분");
      await pick(answer(popup), "텔레그램");
      await waitStatus(answer(popup), "텔레그램으로 보냈습니다.");
      await pick(answer(popup), "카카오톡");
      await waitStatus(answer(popup), "카카오톡으로 보냈습니다.");
      await pick(mine(popup), "텔레그램");
      await waitStatus(mine(popup), "텔레그램으로 보냈습니다.");
      await pick(mine(popup), "카카오톡");
      await waitStatus(mine(popup), "카카오톡으로 보냈습니다.");
      const want = JSON.stringify([text, "정리해 줘요 부탁"]);
      expect(JSON.stringify(await tgTexts(h)) === want, `텔레그램 원문(${JSON.stringify(await tgTexts(h))})`);
      expect(JSON.stringify(await kkTexts(h)) === want, `카카오 원문(${JSON.stringify(await kkTexts(h))})`);
      expect((await h.sw.evaluate(() => globalThis.__tg.sent.every((m) => m.chat_id === 7001))) === true, "연결한 채팅으로만");
      expect((await popup.locator(".tool-pending").count()) === 0, "승인 카드 없음");
      const logs = h.logs.filter((l) => l.includes("ui:forward"));
      expect(logs.length === 4 && logs.some((l) => l.includes("telegram · ok · 1개")), `전달 로그(${JSON.stringify(logs)})`);
      const tokens = (await requests(popup)).flatMap((m) => [m.token, m.messageId]);
      expect(!logs.some((l) => ["굵은", "부탁", "123456:", "fake-access", ...tokens].some((s) => l.includes(s))), "로그에 글·표식·토큰 없음");
    }),
  },
  {
    name: "말풍선 전달: 도구 줄·스트리밍 중인 답에는 버튼이 없고, 스트리밍 중에도 앞 말풍선을 보낼 수 있으며 결과가 모델 요청에 섞이지 않는다",
    pages: { "/a": ARTICLE },
    run: inPopup(["telegram"], async (h, { popup }) => {
      await h.turn([{ tool: "describe_page", args: {} }, { text: "앞의 답" }], { panel: popup, path: "/a" });
      await waitButtons(popup, 2);
      expect((await popup.locator(".msg-tool").count()) > 0, "도구 줄이 있음");
      expect((await popup.locator(".msg-tool .forward-btn, .msg-error .forward-btn, .msg-info .forward-btn").count()) === 0, "도구 줄에는 없음");
      const first = popup.locator(".msg-assistant").filter({ hasText: "앞의 답" }).first();
      const turn = h.turn([{ textParts: ["나오는 중", " 끝난 답"], holdAfter: 1 }], { panel: popup, noReload: true, text: "두 번째 요청" });
      turn.catch(() => {});
      try {
        await waitUntil(() => h.sw.evaluate(() => globalThis.__streamHeld === true), { label: "스트리밍을 붙잡음" });
        await waitUntil(async () => (await answer(popup).innerText()).includes("나오는 중"), { label: "스트리밍 글이 보임" });
        expect((await answer(popup).locator(".forward-btn").count()) === 0, "스트리밍 중인 답에는 없음");
        await pick(first, "텔레그램");
        await waitStatus(first, "텔레그램으로 보냈습니다.");
      } finally {
        await h.sw.evaluate(() => globalThis.__releaseStream?.());
      }
      await turn;
      await waitButtons(popup, 4);
      expect(JSON.stringify(await tgTexts(h)) === JSON.stringify(["앞의 답"]), "앞 말풍선만 감");
      await h.sw.evaluate(() => {
        globalThis.__modelReqs = [];
      });
      await h.turn([{ text: "셋째" }], { panel: popup, noReload: true, text: "세 번째 요청" });
      const reqs = JSON.stringify(await h.sw.evaluate(() => globalThis.__modelReqs));
      expect(!reqs.includes("보냈습니다") && !reqs.includes("forward"), "모델 요청에 전달 흔적 없음");
    }),
  },
  {
    name: "말풍선 전달: 한도와 같은 길이는 조각으로 보내고, 한 글자라도 넘으면 보내지 않고 안내한다",
    run: inPopup(["telegram", "kakao"], async (h, { popup, say }) => {
      await say("가".repeat(1000));
      await pick(answer(popup), "카카오톡");
      await waitStatus(answer(popup), "메시지 5개로 나눔");
      const parts = await kkTexts(h);
      expect(parts.length === 5 && parts.join("") === "가".repeat(1000), "카카오 5조각");
      await clearSent(h);
      await say("가".repeat(1001), { noReload: true });
      await pick(answer(popup), "카카오톡");
      await waitStatus(answer(popup), "1000자(200자씩 5개)");
      await say("b".repeat(8001), { noReload: true });
      await pick(answer(popup), "텔레그램");
      await waitStatus(answer(popup), "8000자(메시지 4개)");
      expect((await kkTexts(h)).length === 0 && (await tgCalls(h)) === 0, "넘으면 전송 0");
      await say("b".repeat(8000), { noReload: true });
      await pick(answer(popup), "텔레그램");
      await waitStatus(answer(popup), "텔레그램으로 보냈습니다");
      expect((await tgTexts(h)).join("") === "b".repeat(8000), "이으면 원문");
    }),
  },
  {
    name: "말풍선 전달: 자동 로그인 값은 가려 보내고, 가리면 짧아지는 초과 글·가리면 길어져 넘는 글은 보내지 않는다",
    isolate: true,
    onWorker: (sw) => sw.evaluate((v) => chrome.storage.session.set({ loginSecrets: { t1: [v, "Pw9x"] } }).then(() => true), SECRET),
    run: inPopup(["telegram", "kakao"], async (h, { popup, say }) => {
      // 모델이 돌려준 답은 화면에 가린 채 나올 수 있어, 원문이 그대로 있는 내 요청 말풍선으로 본다.
      await say("답", { text: `로그인 값 ${SECRET} 이 보임` });
      await pick(mine(popup), "텔레그램");
      await waitStatus(mine(popup), "텔레그램으로 보냈습니다.");
      const [got] = await tgTexts(h);
      expect(got === "로그인 값 [가린 값] 이 보임", `가린 글(${got?.replace(SECRET, "(값)")})`);
      // 원문 1010자(가리면 1000자 이하).
      const shrink = `${SECRET} ${SECRET} ${"다".repeat(1010 - 2 * SECRET.length - 2)}`;
      await say("답", { text: shrink, noReload: true });
      await pick(mine(popup), "카카오톡");
      await waitStatus(mine(popup), "1000자(200자씩 5개)");
      // 원문 1000자(가리면 [가린 값]이 더 길어 넘는다).
      await say("답", { text: `Pw9x ${"라".repeat(995)}`, noReload: true });
      await pick(mine(popup), "카카오톡");
      await waitStatus(mine(popup), "1000자(200자씩 5개)");
      expect((await kkTexts(h)).length === 0, "카카오 전송 0");
      expect(!h.logs.some((l) => l.includes(SECRET)), "로그에 값 없음");
    }),
  },
  {
    name: "말풍선 전달: 연달아 누르거나 같은 말풍선 요청이 두 번 와도 한 번만 보낸다",
    run: inPopup(["telegram"], async (h, { popup, say }) => {
      await say("한 번만 갈 답");
      await waitButtons(popup, 2);
      await holdTg(h);
      await answer(popup).locator(".forward-btn").click();
      // 다시 그리기 전에 같은 단추를 두 번 누른다.
      await answer(popup).locator(".forward-pick").evaluate((el) => {
        el.click();
        el.click();
      });
      await waitStatus(answer(popup), "텔레그램으로 보내는 중…");
      await waitHolding(h);
      expect((await requests(popup)).length === 1, "요청 한 번");
      const btn = answer(popup).locator(".forward-btn");
      expect((await btn.getAttribute("aria-disabled")) === "true", "보내는 중에는 못 누름");
      await btn.evaluate((el) => el.click());
      expect((await popup.locator(".forward-pick").count()) === 0, "보내는 중에는 펼치지 않음");
      const second = await popup.evaluate(() => chrome.runtime.sendMessage(window.__fwd.msgs[0]));
      expect(second?.ok === false && second.error.includes("이미 보내는 중"), `백그라운드도 막음(${JSON.stringify(second)})`);
      await openTg(h);
      await waitStatus(answer(popup), "텔레그램으로 보냈습니다.");
      expect((await tgTexts(h)).length === 1, "한 번만 감");
    }),
  },
  {
    name: "말풍선 전달: 중간 조각이 실패하면 확인한 조각 수와 알 수 없는 조각을 알리고 자동으로 다시 보내지 않는다",
    run: inPopup(["telegram", "kakao"], async (h, { popup, say }) => {
      await say(`${"a".repeat(3000)}\n\n${"b".repeat(3000)}`);
      await clearSent(h);
      await h.sw.evaluate(() => {
        globalThis.__tg.failAfter = 1;
      });
      await pick(answer(popup), "텔레그램");
      await waitStatus(answer(popup), "메시지 1개까지 전송을 확인했습니다.");
      let t = await statusText(answer(popup));
      expect(t.includes("2번째 메시지는 도착했는지 알 수 없습니다") && t.includes("처음부터 다시 보냅니다") && !t.includes("보내지 않았습니다"), t);
      await say("나".repeat(390), { noReload: true });
      await h.sw.evaluate(() => {
        globalThis.__kk.memoReplies = [{ status: 200, body: { result_code: 0 } }, "throw"];
      });
      await pick(answer(popup), "카카오톡");
      await waitStatus(answer(popup), "메시지 1개까지 전송을 확인했습니다.");
      t = await statusText(answer(popup));
      expect(t.includes("2번째 메시지는 도착했는지 알 수 없습니다"), t);
      await sleep(800);
      expect((await tgCalls(h)) === 2 && (await kkTexts(h)).length === 2, `다시 보내지 않음(${await tgCalls(h)}, ${(await kkTexts(h)).length})`);
    }),
  },
  {
    name: "말풍선 전달: 고른 뒤 준비하기 전에 연결이 바뀌면 새 연결로 보내지 않고, 보내는 중 해제하면 멈추고 이유를 남긴다",
    run: inPopup(["telegram", "kakao"], async (h, { popup, opt, say }) => {
      await say("옛 연결로 고른 글");
      await waitButtons(popup, 2);
      await popup.evaluate(() => {
        window.__fwd.mode = "hold";
      });
      await pick(answer(popup), "카카오톡");
      await waitUntil(async () => (await requests(popup)).length === 1, { label: "요청을 붙잡음" });
      // 다시 로그인하면 새 연결 세대가 된다.
      const c = await opt.evaluate(() => chrome.runtime.sendMessage({ kind: "kakao_connect" }));
      expect(c?.ok && c.data.connected, "다시 연결");
      await popup.evaluate(() => {
        window.__fwd.mode = null;
        window.__fwd.open();
      });
      await waitStatus(answer(popup), "카카오톡 연결이 바뀌어 보내지 않았습니다.");
      expect((await kkTexts(h)).length === 0, "새 연결로 가지 않음");
      await pick(answer(popup), "카카오톡");
      await waitStatus(answer(popup), "카카오톡으로 보냈습니다.");
      expect((await kkTexts(h)).length === 1, "다시 누르면 새 연결로 한 번");

      await clearSent(h);
      await holdTg(h);
      await pick(answer(popup), "텔레그램");
      await waitHolding(h);
      const saved = await ask(h, { kind: "telegram_save_token", token: TOKEN2 });
      expect(saved?.ok, "토큰 바꿈");
      await waitUntil(async () => (await answer(popup).locator(".forward-status.failed").count()) === 1, { label: "보내는 중 연결이 바뀌면 실패 표시" });
      const t = await statusText(answer(popup));
      expect(t.includes("텔레그램 연결이"), t);
      await openTg(h);
      await sleep(300);
      expect((await tgTexts(h)).length === 0, "옛 요청이 새 연결로 이어지지 않음");
    }),
  },
  {
    name: "말풍선 전달: 카카오 로그인이 만료되면(보내다 알게 됨·저장소 변화 없는 기한 지남) 안내가 남고 버튼은 사라진다",
    run: inPopup(["kakao"], async (h, { popup, opt, say }) => {
      await say("만료될 때 보낼 글");
      await waitButtons(popup, 2);
      await h.sw.evaluate(() => {
        globalThis.__kk.memoReplies = [{ status: 401, body: { code: -401, msg: "원문" } }];
        globalThis.__kk.refreshFail = true;
      });
      await pick(answer(popup), "카카오톡");
      await waitStatus(answer(popup), "카카오 로그인이 만료되어 보내지 못했습니다.");
      await waitButtons(popup, 0);
      expect((await statusText(answer(popup))).includes("다시 로그인하세요"), "버튼이 없어져도 안내는 남음");

      await h.sw.evaluate(() => {
        globalThis.__kk.refreshFail = false;
      });
      await opt.evaluate(() => chrome.runtime.sendMessage({ kind: "kakao_connect" }));
      await waitButtons(popup, 2);
      await pick(mine(popup), "카카오톡");
      await waitStatus(mine(popup), "카카오톡으로 보냈습니다.");
      const req = (await requests(popup)).at(-1);
      await clearSent(h);
      await expireKakaoIn(h, 2500);
      await sleep(500);
      expect((await popup.locator(".forward-btn").count()) === 2, "기한 전에는 보임");
      await answer(popup).locator(".forward-btn").click();
      const writes = await h.sw.evaluate(() => {
        globalThis.__kkWrites = 0;
        chrome.storage.onChanged.addListener((c) => void (c.kakao && globalThis.__kkWrites++));
        return globalThis.__kkWrites;
      });
      await waitButtons(popup, 0);
      expect((await popup.locator(".forward-pick").count()) === 0, "펼친 목록도 사라짐");
      expect(writes === 0 && (await h.sw.evaluate(() => globalThis.__kkWrites)) === 0, "저장소 변화·전송 시도 없이 사라짐");
      // 버튼이 사라지기 직전에 누른 것과 같은 요청(만료 직후 도착).
      const late = await popup.evaluate((m) => chrome.runtime.sendMessage(m), req);
      expect(late?.ok === false && late.error.includes("카카오 로그인이 만료되어 보내지 못했습니다."), `만료 직후 요청 거절(${JSON.stringify(late)})`);
      expect((await kkTexts(h)).length === 0, "전송 0");
    }),
  },
  {
    name: "말풍선 전달: 응답이 끊기면 보냈는지 알 수 없다고 안내하고, 보내는 중 창을 닫아도 한 번만 간다",
    run: inPopup(["telegram"], async (h, { popup, say }) => {
      await say("끊길 때 보낸 글");
      await waitButtons(popup, 2);
      await popup.evaluate(() => {
        window.__fwd.mode = "drop";
      });
      await pick(answer(popup), "텔레그램");
      await waitStatus(answer(popup), "보냈는지 알 수 없습니다.");
      await sleep(500);
      expect((await tgTexts(h)).length === 1 && (await requests(popup)).length === 1, "다시 보내지 않음");
      await popup.evaluate(() => {
        window.__fwd.mode = null;
      });
      await clearSent(h);
      await holdTg(h);
      await pick(mine(popup), "텔레그램");
      await waitHolding(h);
      await popup.close();
      await openTg(h);
      await waitUntil(async () => (await tgTexts(h)).length === 1, { label: "닫아도 보내던 글은 감" });
      const { popup: again } = await waitPopupPage(h, () => h.panel.click("button.open-window-btn"));
      await sleep(500);
      expect((await tgTexts(h)).length === 1 && (await again.locator(".forward-status.sending").count()) === 0, "다시 열어도 이어 보내지 않음");
    }),
  },
  {
    name: "말풍선 전달: 보내는 중 서비스 워커가 내려가면 알 수 없다고 안내하고 다시 뜬 뒤 이어 보내지 않는다",
    isolate: true,
    async run(h) {
      await setup(h);
      await connectKakao(h);
      await h.tab.bringToFront();
      const { popup } = await moveToPopup(h);
      await h.turn([{ text: "워커가 내려갈 때의 글" }], { panel: popup });
      await waitButtons(popup, 2);
      await h.sw.evaluate(() => {
        globalThis.__kk.holdMemo = true;
      });
      await pick(answer(popup), "카카오톡");
      await waitUntil(() => h.sw.evaluate(() => globalThis.__kk.memoWaiting === 1), { label: "첫 조각을 붙잡음" });
      const cdp = await h.ctx.browser().newBrowserCDPSession();
      const { targetInfos } = await cdp.send("Target.getTargets");
      const targetId = targetInfos.find((t) => t.type === "service_worker" && t.url.includes(h.extId)).targetId;
      // 다시 뜬 워커가 남은 기한을 스스로 이어 보는지도 함께 본다.
      const expiresAt = Date.now() + 12_000;
      await expireKakaoIn(h, 12_000);
      // 옛 워커를 닫기 전부터 끝까지 브라우저에서 요청을 지켜본다 — 새 워커의 첫 줄이 보낸 것도 잡히고, 모두 막아 밖으로 나가지 않는다.
      const outside = [];
      cdp.on("Fetch.requestPaused", (e) => {
        outside.push(e.request.url);
        cdp.send("Fetch.failRequest", { requestId: e.requestId, errorReason: "BlockedByClient" }).catch(() => {});
      });
      await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "https://*" }] });
      await cdp.send("Target.closeTarget", { targetId });
      await waitStatus(answer(popup), "보냈는지 알 수 없습니다.", 15_000);
      // 다시 뜬 워커는 대상 id가 같고 Playwright가 새로 잡지 않는다 — 이 시나리오(격리)의 남은 확인은 직접 붙어서 한다.
      // 새 워커인지는 옛 워커에 둔 가짜 서버(__kk)가 없고 패널이 다시 연결된 것으로 안다.
      const ev = await attach(cdp, targetId);
      await waitUntil(() => ev(`globalThis.__kk === undefined && (globalThis.__sbpPorts?.surfaces().length ?? 0) > 0`), { timeoutMs: 15_000, label: "워커가 다시 뜨고 패널이 다시 연결" });
      h.sw = { evaluate: (fn, arg) => ev(`(${fn})(${JSON.stringify(arg) ?? ""})`) };
      await waitButtons(popup, 2);
      expect(Date.now() < expiresAt, "기한 전에 다시 보임");
      await sleep(3000);
      expect(outside.length === 0, `이어 보내지 않음(${JSON.stringify(outside)})`);
      expect((await answer(popup).locator(".forward-status.failed").count()) === 1, "안내가 남음");
      await waitUntil(async () => (await popup.locator(".forward-btn").count()) === 0, { timeoutMs: 15_000, label: "다시 뜬 워커에서도 기한이 되면 버튼이 사라짐" });
      expect(Date.now() >= expiresAt, "기한보다 먼저 사라지지 않음");
      expect(outside.length === 0, `끝까지 이어 보내지 않음(${JSON.stringify(outside)})`);
      // 지켜보기가 새 워커에 실제로 걸려 있었는지(걸리지 않았으면 위 확인은 뜻이 없다).
      const probe = "https://kapi.kakao.com/harness-probe";
      const blocked = await h.sw.evaluate((u) => fetch(u).then(() => false, () => true), probe);
      expect(blocked && outside.length === 1 && outside[0] === probe, `새 워커의 요청을 잡고 막음(${blocked}, ${JSON.stringify(outside)})`);
    },
  },
  {
    name: "말풍선 전달: 일반 탭의 패널·설정 페이지·content script의 요청은 표식이 맞아도 거절하고 보내지 않는다",
    pages: { "/a": ARTICLE },
    async run(h) {
      await connectTelegram(h);
      await h.turn([{ text: "일반 탭의 답" }], { path: "/a" });
      await sleep(500);
      expect((await h.panel.locator(".msg-assistant").count()) > 0 && (await h.panel.locator(".forward-btn").count()) === 0, "일반 탭 패널에는 버튼 없음");
      await inPopup(["telegram"], async (h2, { popup, say }) => {
        await say("팝업의 답", { path: "/a" });
        await waitButtons(popup, 4);
        await pick(answer(popup), "텔레그램");
        await waitStatus(answer(popup), "텔레그램으로 보냈습니다.");
        const [req] = await requests(popup);
        const msg = { ...req, messageId: "other", text: "막혀야 하는 글" };
        await clearSent(h2);
        const refused = (r, who) => expect(r?.ok === false && r.error.includes("이 화면에서는 보낼 수 없습니다"), `${who} 거절(${JSON.stringify(r)})`);
        refused(await ask(h2, msg), "일반 탭 패널");
        refused(await ask({ panel: popup }, { ...msg, link: "00000000-0000-4000-8000-000000000000" }), "팝업이지만 연결 표식이 틀린 요청");
        const opt = await h2.openOptions("model");
        refused(await opt.evaluate((m) => chrome.runtime.sendMessage(m), msg), "설정 페이지");
        const [cs] = await h2.sw.evaluate(
          async ({ m, url }) => {
            const t = (await chrome.tabs.query({})).find((x) => x.url === url);
            return chrome.scripting.executeScript({ target: { tabId: t.id }, args: [m], func: (x) => chrome.runtime.sendMessage(x) });
          },
          { m: msg, url: h2.tab.url() },
        );
        refused(cs.result, "content script");
        expect((await tgCalls(h2)) === 0, "전송 0");
        const ok = await popup.evaluate((m) => chrome.runtime.sendMessage(m), msg);
        expect(ok?.ok === true, "같은 요청이 팝업에서는 됨(대조)");
      })(h);
    },
  },
  {
    name: "말풍선 전달: 승인 카드를 기다리는 중에 버튼으로 보내도 도구의 전송은 그대로 이어진다",
    run: inPopup(["telegram"], async (h, { popup, say }) => {
      await say("버튼으로 갈 답");
      await waitButtons(popup, 2);
      const first = popup.locator(".msg-assistant").first();
      const r = await h.turn([{ tool: "send_to_telegram", args: { text: "도구로 갈 글" } }, { text: "끝" }], {
        panel: popup,
        noReload: true,
        onCard: async (card) => {
          await pick(first, "텔레그램");
          await waitStatus(first, "텔레그램으로 보냈습니다.");
          await card.locator(".btn-approve").click();
        },
      });
      expect(r.cards === 1, `카드 1개(${r.cards})`);
      expect(JSON.stringify(await tgTexts(h)) === JSON.stringify(["버튼으로 갈 답", "도구로 갈 글"]), `둘 다 감(${JSON.stringify(await tgTexts(h))})`);
    }),
  },
  {
    name: "말풍선 전달: 키보드로 고르고 Esc로 접으며, 320px 폭에서 제안 폼과 함께 펼쳐도 가로로 넘치지 않는다",
    pages: { "/a": ARTICLE },
    run: inPopup(["telegram", "kakao"], async (h, { popup, say }) => {
      await popup.setViewportSize({ width: 320, height: 600 });
      await say("키보드로 보낼 답", { path: "/a" });
      await waitButtons(popup, 2);
      const btn = answer(popup).locator(".forward-btn");
      const focused = () => popup.evaluate(() => document.activeElement?.className ?? "");
      await btn.focus();
      await popup.keyboard.press("Enter");
      expect((await btn.getAttribute("aria-expanded")) === "true" && (await answer(popup).getByRole("group", { name: "전달할 곳" }).count()) === 1, "펼침");
      await popup.keyboard.press("Tab");
      expect((await focused()).includes("forward-pick"), "다음 초점은 고르는 단추");
      await popup.keyboard.press("Escape");
      expect((await popup.locator(".forward-pick").count()) === 0 && (await focused()).includes("forward-btn"), "Esc로 접고 초점이 돌아옴");
      expect((await tgCalls(h)) === 0 || !(await tgTexts(h)).length, "접으면 보내지 않음");
      await popup.keyboard.press("Enter");
      await popup.keyboard.press("Tab");
      await popup.keyboard.press("Tab");
      await popup.keyboard.press("Enter");
      await waitStatus(answer(popup), "카카오톡으로 보냈습니다.");
      expect((await focused()).includes("forward-btn"), "고른 뒤 초점이 돌아옴");
      expect((await answer(popup).getByRole("status").count()) === 1, "결과는 status로 읽힘");
      await mine(popup).locator(".suggest-from-msg-open").click();
      await mine(popup).locator(".forward-btn").click();
      expect((await mine(popup).locator(".suggestion-save").isVisible()) && (await mine(popup).locator(".forward-pick").count()) === 2, "제안 폼과 함께 보임");
      const over = await popup.evaluate(() => [...document.querySelectorAll(".bubble-actions, .bubble-actions *, .forward-status")].filter((el) => el.getBoundingClientRect().right > innerWidth + 0.5 || el.getBoundingClientRect().left < -0.5).map((el) => el.className));
      expect(over.length === 0, `넘친 요소(${JSON.stringify(over)})`);
    }),
  },
  {
    name: "말풍선 전달: 실제 사이드 패널에서도 보내고, 보내는 중에는 팝업 창으로 옮기지 않으며, 옮기면 결과 표시가 함께 간다",
    isolate: true,
    async run(h) {
      await setup(h);
      await connectTelegram(h);
      await h.openOptions("model");
      // 일반 탭의 패널이 대화를 맡고 있으면 사이드 패널이 맡지 못하므로 다른 곳으로 보낸다.
      await h.panel.goto("about:blank");
      const ev = await openSidePanel(h);
      await h.tab.bringToFront();
      const until = (expr, label) => waitUntil(() => ev(`!!(${expr})`), { timeoutMs: 8000, label, detail: async () => (await ev("document.body.innerText")).slice(-300) });
      await until("document.querySelector('textarea.composer-input')", "입력창");
      await waitUntil(() => h.sw.evaluate(() => globalThis.__sbpPorts.surfaces().some((s) => s.surface?.kind === "sidepanel" && s.active)), { label: "사이드 패널이 대화를 맡음" });
      await h.sw.evaluate(() => {
        globalThis.__steps = [{ text: "사이드 패널의 답" }];
      });
      await ev(`(() => { const t = document.querySelector('textarea.composer-input'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(t, '요청'); t.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      await sleep(200);
      await ev("document.querySelector('button.composer-btn.primary').click()");
      await until("document.querySelector('.msg-assistant .forward-btn')", "사이드 패널의 전달 버튼");
      await holdTg(h);
      await ev("document.querySelector('.msg-assistant .forward-btn').click()");
      await until("document.querySelector('.forward-pick')", "펼침");
      await ev("document.querySelector('.forward-pick').click()");
      await waitHolding(h);
      const pages = h.ctx.pages().length;
      await ev("document.querySelector('button.open-window-btn').click()");
      await sleep(1000);
      expect(h.ctx.pages().length === pages && (await h.sw.evaluate(() => globalThis.__sbpUi.bindings().length)) === 0, "보내는 중에는 옮기지 않음");
      await openTg(h);
      await until("document.querySelector('.forward-status.sent')", "보냄");
      expect((await tgTexts(h)).join() === "사이드 패널의 답", "원문");
      const { popup } = await waitPopupPage(h, () => ev("document.querySelector('button.open-window-btn').click()"));
      await waitStatus(answer(popup), "텔레그램으로 보냈습니다.");
      await waitButtons(popup, 2);
      await pick(answer(popup), "텔레그램");
      await waitUntil(async () => (await tgTexts(h)).length === 2, { label: "옮긴 말풍선도 보낼 수 있음" });
    },
  },
];
