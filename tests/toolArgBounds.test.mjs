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

test("백만 개짜리 잘못된 배열도 문제 없이 곧바로 거절한다(advisory 재현 모양)", () => {
  const schema = z.object({ urls: z.array(z.string().url()).min(1).max(200) }).strict();
  const t = performance.now();
  const r = safeParseToolArgs(schema, { urls: Array(1_000_000).fill(0) });
  assert.equal(r.ok, false);
  assert.match(r.error, /^인자가 너무 큽니다/);
  assert.ok(r.error.length < 200);
  assert.ok(performance.now() - t < 200);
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

test("문제가 상한 이하면 zod 오류 글을 그대로 쓴다(지금 동작 유지)", () => {
  const schema = z.object({ urls: z.array(z.string().url()).min(1).max(200) }).strict();
  const raw = { urls: Array(MAX_TOOL_ARG_ISSUES).fill("not a url") };
  const zr = schema.safeParse(raw);
  const r = safeParseToolArgs(schema, raw);
  assert.equal(r.ok, false);
  assert.equal(r.error, zr.error.message);
});

test("문제가 상한을 넘으면 앞쪽 문제만 넣고 나머지는 개수로 적는다", () => {
  const schema = z.object({ urls: z.array(z.string().url()).min(1).max(200) }).strict();
  const zr = schema.safeParse({ urls: Array(200).fill("not a url") });
  assert.equal(zr.error.issues.length, 200);
  const text = toolArgIssueText(zr.error);
  assert.equal(text, `${new z.ZodError(zr.error.issues.slice(0, MAX_TOOL_ARG_ISSUES)).message}\n(문제 ${200 - MAX_TOOL_ARG_ISSUES}개 더 있음)`);
});

test("텔레그램·카카오 실제 스키마: 정상 입력과 기존 오류는 그대로", () => {
  for (const [schema, max] of [
    [sendToTelegramArgs, 8000],
    [sendToKakaoArgs, 1000],
  ]) {
    const ok = safeParseToolArgs(schema, { text: "안녕" });
    assert.deepEqual(ok, { ok: true, data: { text: "안녕" } });
    const long = { text: "가".repeat(max + 1) };
    const r = safeParseToolArgs(schema, long);
    assert.equal(r.ok, false);
    assert.equal(r.error, schema.safeParse(long).error.message);
    const extraKey = safeParseToolArgs(schema, { text: "a", chat_id: "1" });
    assert.equal(extraKey.ok, false);
  }
});

test("객체가 아닌 값·null·배열 자리의 다른 타입은 크기 검사를 지나 zod가 판정한다", () => {
  const schema = z.object({ urls: z.array(z.string()).max(2) }).strict();
  assert.equal(toolArgSizeError(schema, null), null);
  assert.equal(toolArgSizeError(schema, "x"), null);
  assert.equal(toolArgSizeError(schema, { urls: "not-array" }), null);
  assert.equal(safeParseToolArgs(schema, { urls: "not-array" }).ok, false);
});
