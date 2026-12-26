// 말풍선 전달(#353)의 순수 로직(src/lib/forward.ts): 요청 확인, 연결 표식, 보내기 앞 확인, 문구.
import test from "node:test";
import assert from "node:assert/strict";
import {
  createForwarder,
  FORWARD_REFUSED,
  forwardErrorText,
  forwardNote,
  forwardSentText,
  forwardUnknownText,
  parseForwardRequest,
} from "../src/lib/forward.ts";

const CHANNELS = ["telegram", "kakao"];
const WHYS = ["not_connected", "needs_login", "mask_failed", "mask_changed", "too_long", "connection_changed", "send_failed", "aborted", "uncertain", "prepare_failed", "busy", "empty", "refused"];

// 매체 하나의 대역: epoch(null이면 연결 없음), 준비·보내기 결과를 바꿀 수 있다.
function fakeSender(epoch = 1) {
  const f = {
    epoch,
    prepared: [],
    sent: [],
    prepare: async (text) => ({ ok: true, prepared: { epoch: f.epoch, text } }),
    send: async () => ({ ok: true, parts: 1 }),
    currentFails: false,
  };
  f.sender = {
    current: async () => {
      if (f.currentFails) throw new Error("읽기 실패");
      return f.epoch;
    },
    prepare: async (text) => {
      f.prepared.push(text);
      return f.prepare(text);
    },
    send: async (p, signal) => {
      f.sent.push(p.text);
      return f.send(p, signal);
    },
  };
  return f;
}

function setup({ telegram = fakeSender(), kakao = fakeSender() } = {}) {
  const env = { telegram, kakao, tokens: 0, notified: 0, logs: [], held: 0, maxHeld: 0 };
  env.fw = createForwarder({
    sender: (ch) => env[ch]?.sender ?? null,
    max: { telegram: 80, kakao: 10 },
    newToken: () => `표식${++env.tokens}`,
    onTargets: () => env.notified++,
    log: (...a) => env.logs.push(a),
    hold: () => {
      env.held++;
      env.maxHeld = Math.max(env.maxHeld, env.held);
    },
    release: () => env.held--,
  });
  env.req = (channel = "telegram", over = {}) => ({ kind: "forward_send", channel, token: env.fw.targets()[channel], messageId: "m1", text: "안녕", ...over });
  return env;
}
const tick = () => new Promise((r) => setTimeout(r, 0));
function gate() {
  let open;
  const wait = new Promise((r) => (open = r));
  return { wait, open };
}

test("요청 모양: 매체 두 값, 짧은 문자열 id·표식, 문자열 글만 받는다", () => {
  const ok = { channel: "kakao", token: "t", messageId: "m", text: "글" };
  assert.deepEqual(parseForwardRequest({ kind: "forward_send", ...ok, extra: 1 }), ok);
  for (const bad of [null, "글", {}, { ...ok, channel: "slack" }, { ...ok, token: null }, { ...ok, token: "" }, { ...ok, messageId: 3 }, { ...ok, messageId: "x".repeat(101) }, { ...ok, text: undefined }, { ...ok, text: { a: 1 } }]) {
    assert.equal(parseForwardRequest(bad), null, JSON.stringify(bad));
  }
});

test("표식: 같은 세대면 그대로, 세대가 바뀌면 새로, 연결이 없거나 읽지 못하면 null", async () => {
  const env = setup();
  assert.deepEqual(env.fw.targets(), { telegram: null, kakao: null });
  await env.fw.refresh();
  const first = env.fw.targets();
  assert.ok(first.telegram && first.kakao && first.telegram !== first.kakao);
  await env.fw.refresh();
  assert.deepEqual(env.fw.targets(), first, "같은 세대면 같은 표식");
  env.telegram.epoch = 2;
  await env.fw.refresh();
  assert.notEqual(env.fw.targets().telegram, first.telegram);
  assert.equal(env.fw.targets().kakao, first.kakao, "다른 매체는 그대로");
  env.telegram.epoch = null;
  env.kakao.currentFails = true;
  await env.fw.refresh();
  assert.deepEqual(env.fw.targets(), { telegram: null, kakao: null });
  assert.equal(env.notified, 4);
});

test("보내기: 원문 그대로 한 번, 조각 수를 돌려주고 로그에는 매체·결과·개수만", async () => {
  const env = setup();
  await env.fw.refresh();
  env.telegram.send = async () => ({ ok: true, parts: 3 });
  assert.deepEqual(await env.fw.forward(env.req("telegram", { text: "**굵게** 비밀글" })), { ok: true, data: { parts: 3 } });
  assert.deepEqual(env.telegram.sent, ["**굵게** 비밀글"]);
  assert.deepEqual(env.kakao.sent, []);
  assert.deepEqual(env.logs, [["telegram", "ok", 3]]);
  assert.equal(env.maxHeld, 1);
  assert.equal(env.held, 0);
});

test("표식이 없거나 다르면 준비도 하지 않고 거절한다", async () => {
  const env = setup();
  await env.fw.refresh();
  const old = env.req();
  env.telegram.epoch = 2;
  await env.fw.refresh();
  for (const req of [old, env.req("telegram", { token: "지어낸값" }), env.req("kakao", { token: env.fw.targets().telegram })]) {
    const r = await env.fw.forward(req);
    assert.equal(r.error, forwardErrorText(req.channel, "connection_changed"));
  }
  assert.deepEqual([env.telegram.prepared, env.kakao.prepared], [[], []]);
});

test("고른 뒤 첫 준비 전에 연결이 바뀌면(표식은 아직 옛것) 보내지 않고 표식을 다시 읽는다", async () => {
  const env = setup();
  await env.fw.refresh();
  const req = env.req();
  env.telegram.epoch = 2;
  const r = await env.fw.forward(req);
  assert.equal(r.error, forwardErrorText("telegram", "connection_changed"));
  assert.equal(env.telegram.prepared.length, 1);
  assert.deepEqual(env.telegram.sent, []);
  await tick();
  assert.notEqual(env.fw.targets().telegram, req.token);
});

test("준비하는 사이 표식이 새 세대로 바뀌어도 누른 때의 세대와 비교한다", async () => {
  const env = setup();
  await env.fw.refresh();
  env.telegram.prepare = async (text) => {
    env.telegram.epoch = 2;
    await env.fw.refresh();
    return { ok: true, prepared: { epoch: 2, text } };
  };
  const r = await env.fw.forward(env.req());
  assert.equal(r.error, forwardErrorText("telegram", "connection_changed"));
  assert.deepEqual(env.telegram.sent, []);
});

test("저장소가 바뀌지 않은 만료: 이유를 돌려주고 표식을 지운다", async () => {
  const env = setup();
  await env.fw.refresh();
  env.kakao.epoch = null;
  env.kakao.prepare = async () => ({ ok: false, why: "needs_login" });
  const r = await env.fw.forward(env.req("kakao"));
  assert.equal(r.error, forwardErrorText("kakao", "needs_login"));
  await tick();
  assert.equal(env.fw.targets().kakao, null);
});

test("원문 길이는 준비 전에 본다. 한도와 같은 길이는 보낸다", async () => {
  const env = setup();
  await env.fw.refresh();
  assert.equal((await env.fw.forward(env.req("kakao", { text: "가".repeat(11) }))).error, forwardErrorText("kakao", "too_long"));
  assert.deepEqual(env.kakao.prepared, []);
  assert.equal((await env.fw.forward(env.req("kakao", { text: "가".repeat(10) }))).ok, true);
  assert.equal((await env.fw.forward(env.req("telegram", { text: "가".repeat(11) }))).ok, true, "매체마다 한도가 다르다");
});

test("빈 글·모양이 틀린 요청·등록되지 않은 매체는 보내지 않는다", async () => {
  const env = setup();
  await env.fw.refresh();
  assert.equal((await env.fw.forward(env.req("telegram", { text: " \n" }))).error, forwardErrorText("telegram", "empty"));
  assert.equal((await env.fw.forward({ channel: "slack" })).error, FORWARD_REFUSED);
  const req = env.req("kakao");
  env.kakao = null;
  assert.equal((await env.fw.forward(req)).error, forwardErrorText("kakao", "not_connected"));
  assert.deepEqual(env.telegram.prepared, []);
});

test("준비 실패는 이유 그대로, 예외는 준비 실패 안내. 둘 다 보내지 않는다", async () => {
  const env = setup();
  await env.fw.refresh();
  for (const why of ["mask_failed", "too_long", "mask_changed"]) {
    env.telegram.prepare = async () => ({ ok: false, why });
    assert.equal((await env.fw.forward(env.req())).error, forwardErrorText("telegram", why));
  }
  env.telegram.prepare = async () => {
    throw new Error("비밀 원문");
  };
  assert.equal((await env.fw.forward(env.req())).error, forwardErrorText("telegram", "prepare_failed"));
  assert.deepEqual(env.telegram.sent, []);
  assert.ok(!JSON.stringify(env.logs).includes("비밀"));
});

test("보내기 예외는 알 수 없음으로 안내하고, 다음에 다시 보낼 수 있다", async () => {
  const env = setup();
  await env.fw.refresh();
  env.telegram.send = async () => {
    throw new Error("끊김");
  };
  assert.equal((await env.fw.forward(env.req())).error, forwardUnknownText("telegram"));
  assert.equal(env.telegram.sent.length, 1, "자동으로 다시 보내지 않는다");
  assert.equal(env.held, 0);
  env.telegram.send = async () => ({ ok: true, parts: 1 });
  assert.equal((await env.fw.forward(env.req())).ok, true);
});

test("같은 말풍선은 매체와 관계없이 한 번에 하나, 다른 말풍선은 함께 보낸다", async () => {
  const env = setup();
  await env.fw.refresh();
  const g = gate();
  env.telegram.send = async () => {
    await g.wait;
    return { ok: true, parts: 1 };
  };
  const first = env.fw.forward(env.req());
  assert.equal((await env.fw.forward(env.req())).error, forwardErrorText("telegram", "busy"));
  assert.equal((await env.fw.forward(env.req("kakao"))).error, forwardErrorText("kakao", "busy"));
  assert.equal((await env.fw.forward(env.req("kakao", { messageId: "m2" }))).ok, true);
  g.open();
  assert.equal((await first).ok, true);
  assert.equal(env.telegram.sent.length, 1);
  assert.equal((await env.fw.forward(env.req())).ok, true, "끝나면 다시 보낼 수 있다");
});

test("문구: 모든 이유·매체가 비지 않고, 모델에게 하는 말이 없고, 확인한 조각이 있으면 '보내지 않았습니다'라고 하지 않는다", () => {
  for (const ch of CHANNELS) {
    for (const why of WHYS) {
      for (const sent of [0, 2]) {
        const t = forwardErrorText(ch, why, sent);
        assert.ok(t.length > 5, `${ch} ${why}`);
        assert.doesNotMatch(t, /요약해서|승인한 뒤|다시 요청|undefined/);
        if (sent) {
          assert.match(t, /^메시지 2개까지 전송을 확인했습니다\./);
          assert.match(t, /처음부터 다시 보냅니다\.$/);
          assert.doesNotMatch(t, /보내지 않았습니다/);
        }
      }
    }
    // 결과를 모르는 조각은 그 번호까지 알린다.
    assert.match(forwardErrorText(ch, "uncertain", 2), /3번째 메시지는 도착했는지 알 수 없습니다/);
    assert.match(forwardErrorText(ch, "aborted", 2), /3번째 메시지는 도착했는지 알 수 없습니다/);
  }
  assert.match(forwardErrorText("telegram", "send_failed", 2), /3번째 메시지는 도착했는지/);
  assert.doesNotMatch(forwardErrorText("kakao", "send_failed", 2), /도착했는지/);
  assert.match(forwardErrorText("telegram", "too_long"), /8000자/);
  assert.match(forwardErrorText("kakao", "too_long"), /1000자/);
});

test("응답을 말풍선 표시로: 성공·실패·응답 없음·이상한 모양", () => {
  assert.deepEqual(forwardNote("telegram", { ok: true, data: { parts: 1 } }), { state: "sent", text: "텔레그램으로 보냈습니다." });
  assert.equal(forwardSentText("kakao", 3), "카카오톡으로 보냈습니다(메시지 3개로 나눔).");
  assert.deepEqual(forwardNote("kakao", { ok: false, error: "이유" }), { state: "failed", text: "이유" });
  for (const odd of [undefined, null, {}, { ok: true }, { ok: false }, "x"]) {
    assert.deepEqual(forwardNote("kakao", odd), { state: "failed", text: forwardUnknownText("kakao") });
  }
});
