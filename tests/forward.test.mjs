// 말풍선 전달(#353)의 순수 로직(src/lib/forward.ts): 요청 확인, 연결 표식, 보내기 앞 확인, 문구.
import test from "node:test";
import assert from "node:assert/strict";
import {
  createForwarder,
  EXPIRY_CHECK_MS,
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
    until: null,
    why: "not_connected",
    prepared: [],
    sent: [],
    prepare: async (text) => ({ ok: true, prepared: { epoch: f.epoch, text } }),
    send: async () => ({ ok: true, parts: 1 }),
    currentFails: false,
  };
  f.sender = {
    current: async () => {
      if (f.currentFails) throw new Error("읽기 실패");
      return f.epoch === null ? { ok: false, why: f.why } : { ok: true, epoch: f.epoch, until: f.until };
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
  const env = { telegram, kakao, tokens: 0, notified: 0, logs: [], held: 0, maxHeld: 0, logFails: false, senderFails: false, now: 1_000_000, timers: new Set() };
  env.fw = createForwarder({
    sender: (ch) => {
      if (env.senderFails) throw new Error("예상 못 한 오류");
      return env[ch]?.sender ?? null;
    },
    max: { telegram: 80, kakao: 10 },
    newToken: () => `표식${++env.tokens}`,
    onTargets: () => env.notified++,
    log: (...a) => {
      env.logs.push(a);
      if (env.logFails) throw new Error("로그 실패");
    },
    now: () => env.now,
    later: (ms, fn) => {
      const t = { at: env.now + ms, ms, fn };
      env.timers.add(t);
      return () => env.timers.delete(t);
    },
    hold: () => {
      env.held++;
      env.maxHeld = Math.max(env.maxHeld, env.held);
    },
    release: () => env.held--,
  });
  // 시각을 to까지 옮기며 그 사이 타이머를 차례로 부른다. 부른 횟수를 돌려준다.
  env.advance = async (to) => {
    let fired = 0;
    for (;;) {
      const next = [...env.timers].filter((t) => t.at <= to).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      env.timers.delete(next);
      env.now = Math.max(env.now, next.at);
      next.fn();
      fired++;
      if (next.ms < EXPIRY_CHECK_MS) await tick();
    }
    env.now = to;
    await tick();
    return fired;
  };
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
  assert.equal(env.notified, 8, "매체마다 한 번씩 알린다");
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

test("표식 확인 뒤 준비가 기다리는 사이 다시 로그인하면 미연결이 아니라 연결이 바뀐 것으로 안내한다", async () => {
  for (const ch of CHANNELS) {
    for (const why of ["not_connected", "needs_login"]) {
      const env = setup();
      await env.fw.refresh();
      const req = env.req(ch);
      env[ch].prepare = async () => {
        env[ch].epoch = 2;
        return { ok: false, why };
      };
      assert.equal((await env.fw.forward(req)).error, forwardErrorText(ch, "connection_changed"), `${ch} ${why}`);
      assert.deepEqual(env[ch].sent, []);
      await tick();
      assert.ok(env.fw.targets()[ch] && env.fw.targets()[ch] !== req.token, "버튼은 새 연결을 가리킨다");
    }
  }
});

test("준비가 기다리는 사이 연결이 끊겨 지금 연결이 없으면(읽지 못해도) 미연결로 안내한다", async () => {
  for (const ch of CHANNELS) {
    for (const lose of [(s) => (s.epoch = null), (s) => (s.currentFails = true)]) {
      const env = setup();
      await env.fw.refresh();
      env[ch].prepare = async () => {
        lose(env[ch]);
        return { ok: false, why: "not_connected" };
      };
      assert.equal((await env.fw.forward(env.req(ch))).error, forwardErrorText(ch, "not_connected"));
      assert.deepEqual(env[ch].sent, []);
      await tick();
      assert.equal(env.fw.targets()[ch], null);
    }
  }
});

test("기한이 되면 저장소 변화·전송 시도 없이 표식을 거두고, 직전에 누른 요청에는 로그인 만료를 알린다", async () => {
  const env = setup();
  env.kakao.until = env.now + 5000;
  await env.fw.refresh();
  const req = env.req("kakao");
  assert.deepEqual(Object.keys(env.fw.targets()), ["telegram", "kakao"]);
  assert.ok(!JSON.stringify(env.fw.targets()).includes(String(env.kakao.until)), "시각은 넘기지 않는다");
  await env.advance(env.now + 4999);
  assert.equal(env.fw.targets().kakao, req.token);
  assert.equal(env.notified, 2);
  await env.advance(env.now + 1);
  assert.equal(env.fw.targets().kakao, null);
  assert.ok(env.fw.targets().telegram, "다른 매체는 그대로");
  assert.equal(env.notified, 3, "끝난 매체만 다시 읽는다");
  assert.equal(env.timers.size, 0, "기한이 있는 표식이 없으면 타이머도 없다");
  assert.equal(env.held, 0);
  assert.equal(env.maxHeld, 0, "기다리는 동안 워커를 붙잡지 않는다");
  for (let i = 0; i < 2; i++) assert.equal((await env.fw.forward(req)).error, forwardErrorText("kakao", "needs_login"));
  assert.deepEqual([env.kakao.prepared, env.kakao.sent], [[], []]);
  // 다시 로그인하면 옛 표식은 다시 "연결이 바뀜"이다.
  env.kakao.epoch = 2;
  env.kakao.until = null;
  await env.fw.refresh();
  assert.equal((await env.fw.forward(req)).error, forwardErrorText("kakao", "connection_changed"));
});

test("기한이 setTimeout 상한보다 멀어도 바로 실행되어 되풀이되지 않고, 끊어 기다리는 동안 다시 읽지 않는다", async () => {
  const env = setup();
  const day = 86_400_000;
  env.kakao.until = env.now + 60 * day;
  await env.fw.refresh();
  assert.equal(env.timers.size, 1);
  assert.ok([...env.timers][0].ms <= EXPIRY_CHECK_MS && EXPIRY_CHECK_MS < 2 ** 31 - 1);
  const fired = await env.advance(env.now + day);
  assert.equal(fired, day / EXPIRY_CHECK_MS);
  assert.equal(env.notified, 2, "시각만 보고 저장소는 다시 읽지 않는다");
  assert.equal(env.timers.size, 1, "타이머는 늘 하나");
  await env.advance(env.kakao.until);
  assert.equal(env.fw.targets().kakao, null);
  assert.equal(env.timers.size, 0);
});

test("기한이 늘면(토큰 갱신) 같은 표식으로 새 기한까지, 잠들어 늦게 깨면 그때 바로 거둔다", async () => {
  const env = setup();
  env.kakao.until = env.now + 5000;
  await env.fw.refresh();
  const token = env.fw.targets().kakao;
  env.kakao.until = env.now + 500_000;
  await env.fw.refresh();
  assert.equal(env.timers.size, 1);
  await env.advance(env.now + 100_000);
  assert.equal(env.fw.targets().kakao, token);
  // 타이머가 잠든 시간을 세지 않아 기한보다 훨씬 늦게 불린 경우.
  env.now += 10_000_000;
  const [t] = env.timers;
  env.timers.delete(t);
  t.fn();
  await tick();
  assert.equal(env.fw.targets().kakao, null);
  assert.equal(env.timers.size, 0);
});

test("워커가 다시 떠 새로 읽을 때: 기한이 남았으면 다시 기다리고, 이미 지났으면 처음부터 null", async () => {
  const kakao = fakeSender();
  kakao.until = 1_000_000 + 5000;
  const a = setup({ kakao });
  await a.fw.refresh();
  assert.ok(a.fw.targets().kakao);
  assert.equal(a.timers.size, 1);
  kakao.until = 1_000_000;
  const b = setup({ kakao });
  await b.fw.refresh();
  assert.equal(b.fw.targets().kakao, null);
  assert.equal(b.timers.size, 0);
});

test("표식이 맞지 않는 요청은 보내지 않고, 지금 연결에 맞는 이유를 알린다", async () => {
  const cases = [
    ["시각 만료(표식을 거두기 전 읽은 값은 아직 연결)", (env) => { env.kakao.until = env.now; }, "needs_login"],
    ["다른 전송에서 토큰 갱신이 거절됨(기한 전)", (env) => { env.kakao.epoch = null; env.kakao.why = "needs_login"; }, "needs_login"],
    ["연결 해제", (env) => { env.kakao.epoch = null; }, "not_connected"],
    ["다른 계정으로 교체", (env) => { env.kakao.epoch = 2; }, "connection_changed"],
    ["읽지 못함", (env) => { env.kakao.currentFails = true; }, "not_connected"],
  ];
  for (const [name, change, why] of cases) {
    const env = setup();
    env.kakao.until = env.now + 1_000_000;
    await env.fw.refresh();
    const req = env.req("kakao");
    change(env);
    // 표식 갱신이 요청보다 먼저 끝난 순서.
    await env.fw.refresh();
    for (let i = 0; i < 2; i++) assert.equal((await env.fw.forward(req)).error, forwardErrorText("kakao", why), name);
    assert.deepEqual([env.kakao.prepared, env.kakao.sent], [[], []], name);
  }
  // 모르는 표식: 연결이 정상이어도 보내지 않는다. 표식을 읽기 전(워커가 막 뜸)에도 같다.
  for (const ready of [true, false]) {
    const env = setup();
    if (ready) await env.fw.refresh();
    assert.equal((await env.fw.forward(env.req("kakao", { token: "모르는표식" }))).error, forwardErrorText("kakao", "connection_changed"));
    assert.deepEqual([env.kakao.prepared, env.kakao.sent], [[], []]);
  }
});

test("매체마다 따로 갱신한다: 텔레그램 조회가 늦어도 카카오 표식이 먼저 나오고 보낼 수 있다", async () => {
  const env = setup();
  const g = gate();
  const real = env.telegram.sender.current;
  env.telegram.sender.current = async () => {
    await g.wait;
    return real();
  };
  const all = env.fw.refresh();
  await tick();
  assert.equal(env.fw.targets().telegram, null);
  assert.ok(env.fw.targets().kakao);
  assert.equal(env.notified, 1, "준비된 것부터 알린다");
  assert.equal((await env.fw.forward(env.req("kakao"))).ok, true);
  g.open();
  await all;
  assert.ok(env.fw.targets().telegram);
  assert.equal(env.notified, 2);
});

test("같은 매체의 갱신은 순서대로: 늦게 끝난 옛 조회가 새 결과를 덮지 않는다", async () => {
  const env = setup();
  const g = gate();
  let calls = 0;
  env.telegram.sender.current = async () => {
    if (++calls > 1) return { ok: false, why: "not_connected" };
    await g.wait;
    return { ok: true, epoch: 1, until: null };
  };
  const old = env.fw.refresh();
  const next = env.fw.refresh();
  await tick();
  assert.equal(calls, 1, "앞 조회가 끝나야 다음을 읽는다");
  g.open();
  await Promise.all([old, next]);
  assert.equal(calls, 2);
  assert.equal(env.fw.targets().telegram, null, "마지막 조회(해제)가 남는다");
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

test("어떤 예외가 나도 답을 돌려주고, 보내는 중 표시와 워커 붙잡기를 푼다", async () => {
  const boom = async () => {
    throw new Error("비밀 원문");
  };
  const cases = [
    ["준비가 던짐", (env) => { env.telegram.prepare = boom; }, forwardErrorText("telegram", "prepare_failed"), 0],
    ["준비와 로그가 함께 던짐", (env) => { env.telegram.prepare = boom; env.logFails = true; }, forwardErrorText("telegram", "prepare_failed"), 0],
    ["가림 실패의 로그가 던짐", (env) => { env.telegram.prepare = async () => ({ ok: false, why: "mask_failed" }); env.logFails = true; }, forwardErrorText("telegram", "mask_failed"), 0],
    ["보내기와 로그가 함께 던짐", (env) => { env.telegram.send = boom; env.logFails = true; }, forwardUnknownText("telegram"), 1],
    ["예상 못 한 곳에서 던짐(마지막 처리)", (env) => { env.senderFails = true; }, forwardUnknownText("telegram"), 0],
    ["전송 성공 뒤 로그가 던짐", (env) => { env.logFails = true; }, null, 1],
  ];
  for (const [name, change, error, sent] of cases) {
    const env = setup();
    await env.fw.refresh();
    const { prepare, send } = env.telegram;
    const req = env.req();
    change(env);
    assert.deepEqual(await env.fw.forward(req), error === null ? { ok: true, data: { parts: 1 } } : { ok: false, error }, name);
    assert.equal(env.telegram.sent.length, sent, `${name}: 자동으로 다시 보내지 않는다`);
    assert.deepEqual([env.maxHeld, env.held], [1, 0], `${name}: 붙잡기를 푼다`);
    Object.assign(env, { logFails: false, senderFails: false });
    Object.assign(env.telegram, { prepare, send });
    assert.equal((await env.fw.forward(req)).ok, true, `${name}: 같은 말풍선을 다시 보낼 수 있다`);
    assert.equal(env.held, 0, name);
  }
  // 요청을 읽다가 던지면 매체를 모른다.
  const env = setup();
  const bad = { get channel() { throw new Error("읽기 실패"); } };
  assert.deepEqual(await env.fw.forward(bad), { ok: false, error: FORWARD_REFUSED });
  assert.equal(env.maxHeld, 0);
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
