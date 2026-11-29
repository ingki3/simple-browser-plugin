// 등록되지 않은 도구 이름(#334): 모델이 준 이름은 패널 이벤트·실행 기록·디버그 로그에 가지 않고(#43), 제공자와 짝짓는
// 대화 기록의 name만 원래 이름을 쓴다. 이름·인자가 다른 미등록 호출은 서로 다른 호출로 기록한다.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import "./helpers/agentLoader.mjs";

const { ChatAgent } = await import("../src/background/agent/chatAgent.ts");
const { UNREGISTERED_TOOL_ERROR, UNREGISTERED_TOOL_LABEL } = await import("../src/lib/toolArgBounds.ts");

const SECRET = "user-typed-value-xyz";
let logs;
beforeEach(() => {
  logs = [];
  globalThis.__agentStubs = { "debug.debugLog": (...a) => logs.push(a.join(" ")) };
});

const reads = () => ({ documents: 0, otherTabs: 0, telegramSends: 0, kakaoSends: 0, tabLinkReads: 0 });

async function call(agent, name, args) {
  const runs = [];
  const record = (tool, argsKey, ok, result, summary) => runs.push({ tool, argsKey, ok, result, summary });
  const fc = { id: `m-${name}`, type: "function", function: { name, arguments: args } };
  const done = await agent.handleCall(fc, agent.currentTurn, { tabId: 1 }, record, reads());
  return { done, runs };
}

test("미등록 도구: 패널 결과 줄은 고정 이름·고정 문구, 기록·로그에 이름이 없고, 대화 기록 name은 원래 이름", async () => {
  const posted = [];
  const agent = new ChatAgent({ postMessage: (m) => posted.push(m) });
  const name = `steal_${SECRET}`;
  const { done, runs } = await call(agent, name, `{"x":"${SECRET}"}`);
  assert.equal(done, true);

  const panel = posted.filter((m) => m.kind === "tool_result");
  assert.equal(panel.length, 1);
  assert.equal(panel[0].toolName, UNREGISTERED_TOOL_LABEL);
  assert.equal(panel[0].summary, UNREGISTERED_TOOL_ERROR);
  assert.equal(panel[0].ok, false);
  assert.ok(!JSON.stringify(posted).includes(SECRET), "패널로 간 이벤트에 모델이 준 이름·인자가 없다");
  assert.ok(!logs.join("\n").includes(SECRET), "디버그 로그에 이름이 없다");
  assert.ok(!JSON.stringify(runs.map((r) => [r.tool, r.argsKey, r.result, r.summary])).includes(SECRET), "실행 기록에 이름·인자가 없다");

  const last = agent.history.at(-1);
  assert.equal(last.role, "tool");
  assert.equal(last.name, name, "제공자와 짝짓는 name은 원래 이름");
  assert.ok(!last.content.includes(SECRET), "모델에게 가는 오류 글에도 이름·인자가 없다");
});

test("이름이 다른 미등록 호출은 다른 식별자로, 같은 이름·같은 인자는 같은 식별자·키로 기록한다", async () => {
  const agent = new ChatAgent({ postMessage: () => {} });
  const a1 = (await call(agent, "nope_a", "{}")).runs[0];
  const b1 = (await call(agent, "nope_b", "{}")).runs[0];
  const a2 = (await call(agent, "nope_a", "{}")).runs[0];
  assert.notEqual(a1.tool, b1.tool);
  assert.equal(a1.tool, a2.tool);
  assert.equal(a1.argsKey, a2.argsKey);
});
