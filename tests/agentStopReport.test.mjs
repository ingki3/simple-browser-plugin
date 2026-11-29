// 패널에서 멈춘 뒤에 끝난 카카오 보내기(#336): 결과 줄(이미 간 조각 수)만 그 대화 id를 붙여 패널에 남기고, 기록·모델에는 넣지 않는다.
// 멈출 때 실행 중이던 send_to_kakao 호출만 기억한다. 패널 멈춤(stopByUser)이 아닌 중단(새 대화·연결 끊김 — abort), 대화 id 없는 멈춤,
// 다른 도구는 예전처럼 아무것도 보내지 않는다. 도구 실행은 대역(executeTool)이고 네트워크·실제 키는 쓰지 않는다.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import "./helpers/agentLoader.mjs";

const { ChatAgent } = await import("../src/background/agent/chatAgent.ts");
const { kakaoSendErrorText } = await import("../src/lib/kakao.ts");

const CONV = "conv-1";
const PREFIX = "앞서 멈춘 요청의 카카오톡 보내기 · ";
let release;
beforeEach(() => {
  release = null;
  globalThis.__agentStubs = {
    "debug.debugLog": () => {},
    // 실행이 끝나기 전에 시험이 멈춤을 넣을 수 있게 붙잡아 둔다. release(결과)·release(null, 오류)로 끝낸다.
    "dispatcher.executeTool": () =>
      new Promise((resolve, reject) => {
        release = (result, err) => (err ? reject(err) : resolve(result));
      }),
  };
});

function setup(toolName = "send_to_kakao", agent = null, posted = []) {
  agent ??= new ChatAgent({ postMessage: (m) => posted.push(m) });
  const failed = [];
  const call = {
    turn: agent.currentTurn,
    turnTab: { tabId: 1 },
    callId: `c-${agent.currentTurn}`,
    modelCallId: "m1",
    toolName,
    parsedArgs: { text: "x" },
    argsKey: "k",
    failCall: (msg) => failed.push(msg),
    record: () => {},
  };
  const auth = { kind: "run", execArgs: { text: "x" }, via: null, signInAttempt: null, internalNavSite: null };
  const historyBefore = agent.history.length;
  const run = agent.runAuthorized(call, auth);
  const done = release;
  return { agent, posted, failed, run, historyBefore, release: (...a) => done(...a) };
}

const results = (posted) => posted.filter((m) => m.kind === "tool_result");
const tick = () => new Promise((r) => setTimeout(r, 0));
// 같은 대화의 다음 요청(runUserTurn은 턴 번호를 올린다).
const nextTurn = (agent) => (agent.currentTurn += 1);

test("패널에서 멈춘 뒤 보내기가 중단으로 끝나면 이미 간 조각 수를 그 대화의 늦은 결과 줄로 보이고 기록에는 넣지 않는다", async () => {
  const { agent, posted, failed, run, historyBefore, release } = setup();
  await tick();
  agent.stopByUser(CONV);
  release(null, new Error(kakaoSendErrorText("aborted", 2)));
  assert.equal(await run, false);
  const r = results(posted);
  assert.deepEqual(r, [
    { kind: "tool_result", callId: "c-0", toolName: "send_to_kakao", ok: false, summary: PREFIX + kakaoSendErrorText("aborted", 2), late: true, conversationId: CONV },
  ]);
  assert.match(r[0].summary, /앞의 2개 메시지는 이미 갔습니다/);
  assert.equal(failed.length, 0, "끝난 턴의 실패 기록(failCall)은 남기지 않는다");
  assert.equal(agent.history.length, historyBefore, "기록에는 넣지 않는다");
  assert.equal(agent.activeKakaoCall, null);
  assert.equal(agent.stoppedKakaoCalls.size, 0, "끝난 호출은 기억에서 지운다");
});

test("멈춘 사이 응답을 못 받은 조각(uncertain)도 그 문구 그대로 보인다", async () => {
  const { agent, posted, run, release } = setup();
  await tick();
  agent.stopByUser(CONV);
  release(null, new Error(kakaoSendErrorText("uncertain", 1)));
  await run;
  assert.equal(results(posted)[0]?.summary, PREFIX + kakaoSendErrorText("uncertain", 1));
});

test("멈췄지만 보내기가 다 끝났으면 성공 결과 줄을 보인다", async () => {
  const { agent, posted, run, historyBefore, release } = setup();
  await tick();
  agent.stopByUser(CONV);
  release({ ok: true, summary: "카카오톡으로 보냄(3개 메시지)", data: { sent: true, parts: 3 } });
  assert.equal(await run, false);
  const r = results(posted);
  assert.equal(r.length, 1);
  assert.equal(r[0].ok, true);
  assert.equal(r[0].summary, `${PREFIX}카카오톡으로 보냄(3개 메시지)`);
  assert.equal(agent.history.length, historyBefore);
});

test("패널 멈춤이 아닌 중단(abort — 새 대화·연결 끊김)이면 결과 줄을 보내지 않는다", async () => {
  const { agent, posted, run, release } = setup();
  await tick();
  agent.abort();
  release(null, new Error(kakaoSendErrorText("aborted", 2)));
  await run;
  assert.equal(results(posted).length, 0);
});

test("멈춘 대화 id가 없으면(이 대화 객체의 대화가 아님) 결과 줄을 보내지 않는다", async () => {
  const { agent, posted, run, release } = setup();
  await tick();
  agent.stopByUser(null);
  release(null, new Error(kakaoSendErrorText("aborted", 2)));
  await run;
  assert.equal(results(posted).length, 0);
});

test("멈춘 뒤 새 대화·연결 끊김(abort)이 이어지면 기억을 지워 보내지 않는다", async () => {
  const { agent, posted, run, release } = setup();
  await tick();
  agent.stopByUser(CONV);
  agent.abort();
  release(null, new Error(kakaoSendErrorText("aborted", 2)));
  await run;
  assert.equal(results(posted).length, 0);
});

test("멈춘 뒤 끝난 다른 도구는 예전처럼 결과 줄을 보내지 않는다", async () => {
  const { agent, posted, run, release } = setup("send_to_telegram");
  await tick();
  agent.stopByUser(CONV);
  release(null, new Error("중단되어 보내기를 멈췄습니다."));
  await run;
  assert.equal(results(posted).length, 0);
  assert.equal(agent.stoppedKakaoCalls.size, 0, "카카오 보내기가 실행 중이 아니면 기억하지 않는다");
});

test("멈춘 뒤 같은 대화의 다음 요청도 멈추면 두 보내기의 늦은 결과 줄을 모두 보인다(앞 멈춤을 덮지 않는다)", async () => {
  const first = setup();
  await tick();
  first.agent.stopByUser(CONV);
  nextTurn(first.agent);
  const second = setup("send_to_kakao", first.agent, first.posted);
  await tick();
  first.agent.stopByUser(CONV);
  second.release(null, new Error(kakaoSendErrorText("aborted", 1)));
  first.release(null, new Error(kakaoSendErrorText("aborted", 2)));
  await Promise.all([first.run, second.run]);
  assert.deepEqual(results(first.posted).map((m) => [m.callId, m.summary, m.late, m.conversationId]), [
    ["c-2", PREFIX + kakaoSendErrorText("aborted", 1), true, CONV],
    ["c-0", PREFIX + kakaoSendErrorText("aborted", 2), true, CONV],
  ]);
});

test("카카오와 무관한 다음 요청을 여러 번 멈춰도 기다리는 보내기의 결과 줄은 밀려나지 않는다", async () => {
  const { agent, posted, run, release } = setup();
  await tick();
  agent.stopByUser(CONV);
  for (let i = 0; i < 12; i++) {
    nextTurn(agent);
    agent.stopByUser(CONV);
  }
  release(null, new Error(kakaoSendErrorText("aborted", 1)));
  await run;
  assert.equal(results(posted).length, 1);
  assert.equal(results(posted)[0].callId, "c-0");
});

test("패널: 늦은 결과 줄은 스트리밍 중인 답을 닫지 않고 그 앞에 들어간다(일반 결과 줄은 예전처럼 닫고 뒤에)", async () => {
  const { useChatStore } = await import("../src/sidepanel/state/chatStore.ts");
  const s = useChatStore.getState();
  s.reset();
  s.beginAssistant();
  s.appendAssistantChunk("새 답 ");
  s.addLateToolResult({ id: "rL", type: "tool_result", callId: "L", toolName: "send_to_kakao", ok: false, summary: "늦은 줄" });
  useChatStore.getState().appendAssistantChunk("이어짐");
  const msgs = useChatStore.getState().messages;
  const answers = msgs.filter((m) => m.type === "assistant_text");
  assert.equal(answers.length, 1, "답이 갈라지지 않는다");
  assert.equal(answers[0].text, "새 답 이어짐");
  assert.equal(answers[0].streaming, true);
  assert.ok(msgs.findIndex((m) => m.id === "rL") < msgs.indexOf(answers[0]), "결과 줄은 답 앞");
  useChatStore.getState().addToolResult({ id: "rN", type: "tool_result", callId: "N", toolName: "send_to_kakao", ok: true, summary: "일반" });
  assert.equal(useChatStore.getState().messages.at(-1).id, "rN");
  assert.equal(useChatStore.getState().messages.find((m) => m.type === "assistant_text").streaming, false);
});
