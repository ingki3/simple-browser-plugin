// #334(GHSA-mrhx-c7xc-m3w5): 큰 목록 인자는 zod가 원소를 보기 전에 거절하고, 오류 글에 값을 넣지 않는다.
// schemas.ts는 npm test로 불러오지 못하므로 같은 모양의 스키마를 여기서 만든다(텔레그램·카카오는 실제 스키마).
import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import {
  MAX_TOOL_ARG_ENTRIES,
  MAX_TOOL_ARG_ISSUES,
  safeParseToolArgs,
  toolArgIssueText,
  toolArgSizeError,
  withMaxKeys,
  parseToolArgsJson,
  TOOL_ARGS_JSON_ERROR,
  UNREGISTERED_TOOL_ERROR,
  isRegisteredName,
} from "../src/lib/toolArgBounds.ts";
import { sendToTelegramArgs } from "../src/lib/telegramSendArgs.ts";
import { sendToKakaoArgs } from "../src/lib/kakaoSendArgs.ts";

const SECRET = "user-typed-value-xyz";

// 원소 검사가 몇 번 돌았는지 센다(0이면 zod가 원소를 보지 않았다).
function counted() {
  const box = { n: 0 };
  const el = z.string().refine(() => {
    box.n++;
    return true;
  });
  return { box, el };
}

test("스키마 상한을 넘는 배열은 원소를 보기 전에 거절한다", () => {
  const { box, el } = counted();
  const schema = z.object({ urls: z.array(el).min(1).max(200) }).strict();
  const r = safeParseToolArgs(schema, { urls: Array(201).fill(SECRET) });
  assert.equal(r.ok, false);
  assert.equal(r.error, "'urls' 목록 항목이 너무 많습니다(최대 200개). 나눠서 다시 호출하세요.");
  assert.equal(box.n, 0);
  assert.ok(!r.error.includes(SECRET));
});

test("상한 안의 배열은 zod 검사를 그대로 탄다", () => {
  const { box, el } = counted();
  const schema = z.object({ urls: z.array(el).min(1).max(200) }).strict();
  const r = safeParseToolArgs(schema, { urls: Array(200).fill("a") });
  assert.equal(r.ok, true);
  assert.equal(r.data.urls.length, 200);
  assert.equal(box.n, 200);
});

test("백만 개짜리 잘못된 배열은 zod를 부르지 않고 거절한다(advisory 재현 모양)", () => {
  const schema = z.object({ urls: z.array(z.string().url()).min(1).max(200) }).strict();
  let calls = 0;
  const orig = schema.safeParse.bind(schema);
  schema.safeParse = (v) => {
    calls++;
    return orig(v);
  };
  const r = safeParseToolArgs(schema, { urls: Array(1_000_000).fill(0) });
  assert.equal(r.ok, false);
  assert.match(r.error, /^인자가 너무 큽니다/);
  assert.ok(r.error.length < 200);
  assert.equal(calls, 0);
  assert.equal(safeParseToolArgs(schema, { urls: ["https://a.example"] }).ok, true);
  assert.equal(calls, 1);
});

test("인자 JSON 문법 오류는 원문 없이 고정 문구로 알린다", () => {
  const bad = `{"fills":[{"id":"a","value":"${SECRET}}]}`;
  // V8 오류 글에는 원문 일부가 들어간다(이 시험의 전제).
  assert.throws(() => JSON.parse(bad), (e) => e instanceof SyntaxError);
  assert.deepEqual(parseToolArgsJson(bad), { ok: false });
  assert.ok(!TOOL_ARGS_JSON_ERROR.includes(SECRET));
  assert.deepEqual(parseToolArgsJson(""), { ok: true, value: {} });
  assert.deepEqual(parseToolArgsJson(undefined), { ok: true, value: {} });
  assert.deepEqual(parseToolArgsJson('{"a":1}'), { ok: true, value: { a: 1 } });
});

test("등록되지 않은 도구 이름은 상속 속성·문자열 아닌 값까지 거절하고, 고정 문구에 이름이 없다", () => {
  const table = { send_to_kakao: 1, fill_form_fields: 1 };
  assert.equal(isRegisteredName(table, "send_to_kakao"), true);
  assert.equal(isRegisteredName(table, SECRET), false);
  assert.equal(isRegisteredName(table, "toString"), false);
  assert.equal(isRegisteredName(table, "__proto__"), false);
  assert.equal(isRegisteredName(table, undefined), false);
  assert.ok(!UNREGISTERED_TOOL_ERROR.includes(SECRET));
});

test("withMaxKeys 상한은 키를 세다 넘는 순간 멈춘다(값을 읽지 않음)", () => {
  let reads = 0;
  const values = {};
  for (let i = 0; i < 50_000; i++) {
    Object.defineProperty(values, `k${i}`, {
      enumerable: true,
      get() {
        reads++;
        return "v";
      },
    });
  }
  const schema = z.object({ values: withMaxKeys(z.record(z.string(), z.string()), 10, "많음") }).strict();
  // 전체 개수 검사는 값 몇 개만 읽고(객체 아닌 값은 쌓지 않음) 상한 안이라 통과한다. record 검사는 11번째 키에서 멈춘다.
  reads = 0;
  assert.equal(toolArgSizeError(schema, { values }), "많음");
  // 전체 개수 검사 50,000번 + record 검사 10번(예전 방식이면 record에서 50,000번 더).
  assert.equal(reads, 50_000 + 10);
});

test("키가 아주 많은 객체도 상한에서 바로 멈춘다(값 배열을 만들지 않음)", () => {
  const obj = {};
  for (let i = 0; i < MAX_TOOL_ARG_ENTRIES + 5; i++) obj[`k${i}`] = { nested: 1 };
  assert.match(toolArgSizeError(z.object({ values: z.record(z.string(), z.any()) }), { values: obj }), /^인자가 너무 큽니다/);
  const proto = Object.create({ inherited: 1 });
  proto.own = 1;
  assert.equal(toolArgSizeError(z.object({}).passthrough(), proto), null);
});

test("길이가 정해진 배열(.length())과 안쪽 배열·optional·refine 감싸기도 본다", () => {
  const { box, el } = counted();
  const schema = z
    .object({
      outer: z
        .object({ pair: z.array(el).length(2).optional() })
        .strict()
        .refine(() => true),
    })
    .strict();
  const r = safeParseToolArgs(schema, { outer: { pair: ["a", "b", "c"] } });
  assert.equal(r.ok, false);
  assert.equal(r.error, "'outer.pair' 목록 항목이 너무 많습니다(최대 2개). 나눠서 다시 호출하세요.");
  assert.equal(box.n, 0);
});

test("상한 있는 바깥 배열 안의 상한 있는 배열도 원소 전에 본다(경로에 순번은 넣지 않는다)", () => {
  const { box, el } = counted();
  const schema = z.object({ rows: z.array(z.array(el).max(3)).max(5) }).strict();
  const r = safeParseToolArgs(schema, { rows: [["a"], ["a", "b", "c", "d"]] });
  assert.equal(r.ok, false);
  assert.equal(r.error, "'rows' 목록 항목이 너무 많습니다(최대 3개). 나눠서 다시 호출하세요.");
  assert.equal(box.n, 0);
});

test("상한이 없는 안쪽 목록(시트 values 모양)은 전체 개수 상한으로 막는다", () => {
  const { box, el } = counted();
  const schema = z.object({ values: z.array(z.array(el)).min(1).max(10_000) }).strict();
  const r = safeParseToolArgs(schema, { values: [Array(MAX_TOOL_ARG_ENTRIES).fill(SECRET)] });
  assert.equal(r.ok, false);
  assert.match(r.error, /^인자가 너무 큽니다/);
  assert.ok(!r.error.includes(SECRET));
  assert.equal(box.n, 0);
});

test("정상 크기의 시트 입력(행 10,000개 × 5열)은 그대로 통과한다", () => {
  const schema = z.object({ values: z.array(z.array(z.string())).min(1).max(10_000) }).strict();
  const values = Array.from({ length: 10_000 }, () => ["a", "b", "c", "d", "e"]);
  const r = safeParseToolArgs(schema, { values });
  assert.equal(r.ok, true);
  assert.equal(r.data.values.length, 10_000);
});

test("record와 strict 객체의 키 개수도 전체 상한에 든다", () => {
  const { box, el } = counted();
  const schema = z.object({ values: z.record(z.string(), el).optional() }).strict();
  const values = {};
  for (let i = 0; i <= MAX_TOOL_ARG_ENTRIES; i++) values[`k${i}`] = SECRET;
  const r = safeParseToolArgs(schema, { values });
  assert.equal(r.ok, false);
  assert.match(r.error, /^인자가 너무 큽니다/);
  assert.equal(box.n, 0);

  const extra = {};
  for (let i = 0; i <= MAX_TOOL_ARG_ENTRIES; i++) extra[`x${i}`] = 1;
  assert.match(toolArgSizeError(z.object({}).strict(), extra), /^인자가 너무 큽니다/);
});

test("전체 개수는 상한까지 허용하고 하나 넘으면 거절한다", () => {
  const schema = z.object({ v: z.array(z.number()) }).strict();
  // 키 1개(v) + 원소 상한-1개 = 상한
  assert.equal(toolArgSizeError(schema, { v: Array(MAX_TOOL_ARG_ENTRIES - 1).fill(0) }), null);
  assert.match(toolArgSizeError(schema, { v: Array(MAX_TOOL_ARG_ENTRIES).fill(0) }), /^인자가 너무 큽니다/);
});

test("오류 글은 문제마다 '경로: 글' 한 줄이고 zod가 만든 상한·타입 글은 그대로 둔다", () => {
  const schema = z.object({ urls: z.array(z.string().url()).min(1).max(200), n: z.number().int().max(5).optional() }).strict();
  const r = safeParseToolArgs(schema, { urls: ["https://a.example", SECRET], n: 9 });
  assert.equal(r.ok, false);
  assert.equal(r.error, "- urls[1]: Invalid url\n- n: Number must be less than or equal to 5");
});

test("문제가 상한을 넘으면 앞쪽 문제만 넣고 나머지는 개수로 적는다", () => {
  const schema = z.object({ urls: z.array(z.string().url()).min(1).max(200) }).strict();
  const zr = schema.safeParse({ urls: Array(200).fill("not a url") });
  assert.equal(zr.error.issues.length, 200);
  const lines = toolArgIssueText(schema, zr.error).split("\n");
  assert.equal(lines.length, MAX_TOOL_ARG_ISSUES + 1);
  assert.equal(lines[0], "- urls[0]: Invalid url");
  assert.equal(lines.at(-1), `(문제 ${200 - MAX_TOOL_ARG_ISSUES}개 더 있음)`);
});

test("오류 글에 모델이 보낸 값이 들어가지 않는다(허용 목록 밖 값·알 수 없는 키·record 키, #43)", () => {
  const schema = z
    .object({
      attr: z.enum(["href", "role"]).optional(),
      values: z.record(z.string(), z.string().max(3)).optional(),
    })
    .strict();
  const raw = { attr: SECRET, values: { [SECRET]: 5 }, [SECRET + "-key"]: 1 };
  const zr = schema.safeParse(raw);
  // zod 기본 글·문제 객체에는 값이 들어 있다(이 시험의 전제).
  assert.ok(zr.error.message.includes(SECRET));
  const r = safeParseToolArgs(schema, raw);
  assert.equal(r.ok, false);
  assert.ok(!r.error.includes(SECRET), r.error);
  assert.match(r.error, /- attr: 허용된 값이 아닙니다\. 가능한 값: "href", "role"/);
  assert.match(r.error, /- values\.\*: Expected string, received number/);
  assert.match(r.error, /- 받지 않는 키가 1개 있습니다/);
});

test("상한을 넘는 글은 뒤의 refine을 부르기 전에 거절한다(read_document url 모양)", () => {
  const box = { n: 0 };
  const schema = z
    .object({
      url: z
        .string()
        .min(1)
        .max(2048)
        .superRefine(() => {
          box.n++;
        }),
    })
    .strict();
  const r = safeParseToolArgs(schema, { url: "h".repeat(1_000_000) });
  assert.deepEqual(r, { ok: false, error: "'url' 글이 너무 깁니다(최대 2048자)." });
  assert.equal(box.n, 0);
  assert.equal(safeParseToolArgs(schema, { url: "h".repeat(2048) }).ok, true);
  assert.equal(box.n, 1);
});

test("trim 뒤 상한은 trim한 길이로 본다(zod가 받는 글은 막지 않는다, navigate_to_url 모양)", () => {
  const box = { n: 0 };
  const schema = z
    .object({
      url: z
        .string()
        .trim()
        .min(1)
        .max(5)
        .refine(() => ++box.n > 0),
    })
    .strict();
  assert.deepEqual(safeParseToolArgs(schema, { url: "   abcde   " }), { ok: true, data: { url: "abcde" } });
  assert.equal(box.n, 1);
  assert.equal(safeParseToolArgs(schema, { url: " abcdef " }).ok, false);
  assert.equal(box.n, 1);
});

test("withMaxKeys: record 키 개수 상한을 값 검사 전에 맞춘다(open_saved_link values 모양)", () => {
  const { box, el } = counted();
  const msg = "자리 값은 10개까지입니다.";
  const schema = z
    .object({ id: z.string(), values: withMaxKeys(z.record(z.string(), el), 10, msg).optional() })
    .strict()
    .refine((a) => Object.keys(a.values ?? {}).length <= 10, msg);
  const many = {};
  for (let i = 0; i < 50_000; i++) many[`k${i}`] = 1;
  assert.deepEqual(safeParseToolArgs(schema, { id: "a", values: many }), { ok: false, error: msg });
  assert.equal(box.n, 0);
  const ten = {};
  for (let i = 0; i < 10; i++) ten[`k${i}`] = "v";
  assert.equal(safeParseToolArgs(schema, { id: "a", values: ten }).ok, true);
  assert.equal(box.n, 10);
});

test("텔레그램·카카오 실제 스키마: 정상 입력은 그대로, 긴 글은 스키마 문구로 refine 전에 거절", () => {
  for (const [schema, max] of [
    [sendToTelegramArgs, 8000],
    [sendToKakaoArgs, 1000],
  ]) {
    const ok = safeParseToolArgs(schema, { text: "안녕" });
    assert.deepEqual(ok, { ok: true, data: { text: "안녕" } });
    const long = { text: "가".repeat(max + 1) };
    const r = safeParseToolArgs(schema, long);
    assert.equal(r.ok, false);
    assert.equal(r.error, schema.safeParse(long).error.issues[0].message);
    const empty = safeParseToolArgs(schema, { text: "  " });
    assert.deepEqual(empty, { ok: false, error: "- text: 보낼 글이 비어 있습니다." });
    const extraKey = safeParseToolArgs(schema, { text: "a", chat_id: SECRET });
    assert.equal(extraKey.ok, false);
    assert.ok(!extraKey.error.includes(SECRET));
    assert.ok(!extraKey.error.includes("chat_id"));
  }
});

test("객체가 아닌 값·null·배열 자리의 다른 타입은 크기 검사를 지나 zod가 판정한다", () => {
  const schema = z.object({ urls: z.array(z.string()).max(2) }).strict();
  assert.equal(toolArgSizeError(schema, null), null);
  assert.equal(toolArgSizeError(schema, "x"), null);
  assert.equal(toolArgSizeError(schema, { urls: "not-array" }), null);
  assert.equal(safeParseToolArgs(schema, { urls: "not-array" }).ok, false);
});
