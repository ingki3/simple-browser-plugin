// 도구 인자의 크기 상한(#334, GHSA-mrhx-c7xc-m3w5). zod 3은 배열의 .max()를 알아도 원소를 모두 돌며 원소마다 문제(issue)를
// 만들고, 문자열의 .max()를 넘어도 뒤의 refine을 그대로 부른다. 그래서 모델(페이지 글에 휘둘린 모델, 사용자가 고른 호환 서버)이
// 아주 큰 인자를 넘기면 검사 하나가 문제 수십만 개와 수십 MB의 오류 글을 만들고 그 글이 대화 기록으로 간다.
// zod로 검사하기 전에 여기서 크기만 먼저 본다. 판정은 구조(배열 길이·키 개수·글 길이·스키마에 적힌 상한)로만 하고,
// 오류 글에는 모델이 보낸 값을 넣지 않는다(#43). 상태가 없는 동기 함수다.
// schemas.ts는 확장자 없는 import가 있어 npm test로 불러오지 못하므로 따로 둔다(zod만 쓴다).
import { z } from "zod";

// 인자 전체의 배열 원소 + 객체 키 합계 상한. 상한이 없는 안쪽 목록(google_sheets_* values의 행)이 있어
// 정상 입력(행 10,000개 × 몇 열)을 막지 않을 만큼 넉넉하게 둔다.
export const MAX_TOOL_ARG_ENTRIES = 100_000;
// 검증 실패 오류 글에 넣는 문제 수 상한.
export const MAX_TOOL_ARG_ISSUES = 20;

const TOO_MANY_ENTRIES = `인자가 너무 큽니다(목록 항목과 키가 합쳐 ${MAX_TOOL_ARG_ENTRIES}개를 넘습니다). 나눠서 다시 호출하세요.`;

// record(키를 모델이 정하는 객체)의 키 개수 상한. zod 3 record에는 상한이 없어 스키마에 붙여 둔다.
// 상한을 넘으면 zod가 값을 보기 전에 message로 거절한다(스키마의 refine 같은 상한은 그대로 둔다).
const recordCaps = new WeakMap<z.ZodTypeAny, { max: number; message: string }>();
export function withMaxKeys<T extends z.ZodTypeAny>(schema: T, max: number, message: string): T {
  recordCaps.set(schema, { max, message });
  return schema;
}

// 배열 원소와 객체 키를 합쳐 상한을 넘는지 센다. 넘는 순간 멈춘다(되부름 없이 쌓아 두고 돈다).
function countExceeds(value: unknown, max: number): boolean {
  let count = 0;
  const stack: unknown[] = [value];
  while (stack.length) {
    const v = stack.pop();
    if (v === null || typeof v !== "object") continue;
    if (Array.isArray(v)) {
      count += v.length;
      if (count > max) return true;
      for (const item of v) if (item !== null && typeof item === "object") stack.push(item);
      continue;
    }
    // 객체는 키를 하나씩 세며 넘는 순간 멈춘다(값 배열을 통째로 만들지 않는다).
    const obj = v as Record<string, unknown>;
    for (const key in obj) {
      if (!Object.prototype.hasOwnProperty.call(obj, key)) continue;
      if (++count > max) return true;
      const item = obj[key];
      if (item !== null && typeof item === "object") stack.push(item);
    }
  }
  return false;
}

type AnyDef = { typeName?: string } & Record<string, unknown>;
type StringCheck = { kind: string; value?: number; message?: string };

const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const where = (path: string) => (path ? `'${path}' ` : "");

// 문자열 상한(.max()·.length())을 zod보다 먼저 맞춘다. 검사 순서대로 길이를 따라가며 trim은 반영하고,
// 길이를 바꿀 수 있는 대소문자 변환 뒤의 상한은 보지 않는다(zod가 판정). zod가 거절할 글만 거절한다.
function stringOver(def: AnyDef, v: string, path: string): string | null {
  let len = v.length;
  for (const check of (def.checks as StringCheck[] | undefined) ?? []) {
    if (check.kind === "trim") len = v.trim().length;
    else if (check.kind === "toLowerCase" || check.kind === "toUpperCase") return null;
    else if ((check.kind === "max" || check.kind === "length") && typeof check.value === "number" && len > check.value) {
      return check.message ?? `${where(path)}글이 너무 깁니다(최대 ${check.value}자).`;
    }
  }
  return null;
}

// 스키마에 적힌 상한(배열 .max()·.length(), 문자열 .max()·.length(), withMaxKeys)을 원소·값을 보기 전에 맞춘다.
// 상한을 맞춘 목록만 원소로 내려간다. 경로에는 스키마의 키 이름만 넣는다(배열 순번·record 키는 넣지 않는다).
// 고정 문구 또는 스키마에 적힌 문구만 돌려준다(값 없음). 이 걸음도 원소+키 합계 상한(MAX_TOOL_ARG_ENTRIES)을 같이 세어
// 스키마 상한(record 키 개수 등)이 있는 곳은 그 상한에서, 없는 곳은 합계 상한에서 바로 멈춘다.
function declaredOver(schema: z.ZodTypeAny, value: unknown): string | null {
  let count = 0;
  const over = (n: number) => (count += n) > MAX_TOOL_ARG_ENTRIES;
  const stack: Array<{ schema: z.ZodTypeAny; value: unknown; path: string }> = [{ schema, value, path: "" }];
  while (stack.length) {
    const { schema: s, value: v, path } = stack.pop()!;
    const def = s._def as AnyDef;
    switch (def.typeName) {
      case z.ZodFirstPartyTypeKind.ZodEffects:
        // preprocess는 값을 먼저 바꾸므로 그 안쪽 상한은 zod에 맡긴다.
        if ((def.effect as { type?: string } | undefined)?.type !== "preprocess") {
          stack.push({ schema: def.schema as z.ZodTypeAny, value: v, path });
        }
        break;
      case z.ZodFirstPartyTypeKind.ZodOptional:
      case z.ZodFirstPartyTypeKind.ZodNullable:
      case z.ZodFirstPartyTypeKind.ZodDefault:
        stack.push({ schema: def.innerType as z.ZodTypeAny, value: v, path });
        break;
      case z.ZodFirstPartyTypeKind.ZodObject: {
        if (!isPlainObject(v)) break;
        const shape = (s as z.AnyZodObject).shape as Record<string, z.ZodTypeAny>;
        for (const key of Object.keys(shape)) {
          if (Object.prototype.hasOwnProperty.call(v, key)) {
            if (over(1)) return TOO_MANY_ENTRIES;
            stack.push({ schema: shape[key], value: v[key], path: path ? `${path}.${key}` : key });
          }
        }
        break;
      }
      case z.ZodFirstPartyTypeKind.ZodArray: {
        if (!Array.isArray(v)) break;
        const exact = (def.exactLength as { value: number; message?: string } | null) ?? undefined;
        const max = (def.maxLength as { value: number; message?: string } | null) ?? undefined;
        for (const bound of [exact, max]) {
          if (bound && v.length > bound.value) {
            return bound.message ?? `${where(path)}목록 항목이 너무 많습니다(최대 ${bound.value}개). 나눠서 다시 호출하세요.`;
          }
        }
        if (over(v.length)) return TOO_MANY_ENTRIES;
        for (const item of v) stack.push({ schema: def.type as z.ZodTypeAny, value: item, path });
        break;
      }
      case z.ZodFirstPartyTypeKind.ZodRecord: {
        if (!isPlainObject(v)) break;
        // 키를 세다가 상한을 넘는 순간 멈춘다(값 배열을 만들지 않는다).
        const cap = recordCaps.get(s);
        let keys = 0;
        for (const key in v) {
          if (!Object.prototype.hasOwnProperty.call(v, key)) continue;
          if (cap && ++keys > cap.max) return cap.message;
          if (over(1)) return TOO_MANY_ENTRIES;
          stack.push({ schema: def.valueType as z.ZodTypeAny, value: v[key], path });
        }
        break;
      }
      case z.ZodFirstPartyTypeKind.ZodString: {
        if (typeof v !== "string") break;
        const over = stringOver(def, v, path);
        if (over) return over;
        break;
      }
      default:
        break;
    }
  }
  return null;
}

// zod 검사 전에 부르는 크기 검사. 넘으면 고정 오류 글(값 없음), 아니면 null.
export function toolArgSizeError(schema: z.ZodTypeAny, value: unknown): string | null {
  // 스키마 상한을 먼저 본다(상한에서 바로 멈춤). 그 뒤 스키마가 걷지 않는 부분(알 수 없는 키 등)까지 합계를 센다.
  const declared = declaredOver(schema, value);
  if (declared) return declared;
  return countExceeds(value, MAX_TOOL_ARG_ENTRIES) ? TOO_MANY_ENTRIES : null;
}

// 문제의 경로를 스키마를 따라 글로 만든다. 스키마의 키 이름과 배열 순번만 남기고, record 키·알 수 없는 키는 *로 바꾼다.
function issuePath(schema: z.ZodTypeAny, path: ReadonlyArray<string | number>): string {
  const parts: string[] = [];
  let s: z.ZodTypeAny | undefined = schema;
  for (const seg of path) {
    // 감싼 스키마를 벗긴다.
    for (let guard = 0; s && guard < 20; guard++) {
      const def = s._def as AnyDef;
      if (def.typeName === z.ZodFirstPartyTypeKind.ZodEffects) s = def.schema as z.ZodTypeAny;
      else if (
        def.typeName === z.ZodFirstPartyTypeKind.ZodOptional ||
        def.typeName === z.ZodFirstPartyTypeKind.ZodNullable ||
        def.typeName === z.ZodFirstPartyTypeKind.ZodDefault
      ) s = def.innerType as z.ZodTypeAny;
      else break;
    }
    const def = s?._def as AnyDef | undefined;
    if (def?.typeName === z.ZodFirstPartyTypeKind.ZodObject && typeof seg === "string") {
      const shape = (s as z.AnyZodObject).shape as Record<string, z.ZodTypeAny>;
      if (Object.prototype.hasOwnProperty.call(shape, seg)) {
        parts.push(seg);
        s = shape[seg];
        continue;
      }
    } else if (def?.typeName === z.ZodFirstPartyTypeKind.ZodArray && typeof seg === "number") {
      parts.push(`[${seg}]`);
      s = def.type as z.ZodTypeAny;
      continue;
    } else if (def?.typeName === z.ZodFirstPartyTypeKind.ZodRecord) {
      parts.push("*");
      s = def.valueType as z.ZodTypeAny;
      continue;
    }
    parts.push("*");
    s = undefined;
  }
  return parts.join(".").replace(/\.\[/g, "[");
}

// 문제 하나의 글. 모델이 보낸 값을 담는 zod 기본 글(허용 목록 밖 값·알 수 없는 키 이름)은 값 없이 다시 만든다.
// 나머지는 zod 기본 글(타입·상한 수치·검사 종류만) 또는 스키마에 적힌 문구다.
function issueMessage(issue: z.ZodIssue): string {
  if (issue.code === z.ZodIssueCode.invalid_enum_value) {
    return `허용된 값이 아닙니다. 가능한 값: ${issue.options.map((o) => JSON.stringify(o)).join(", ")}`;
  }
  if (issue.code === z.ZodIssueCode.unrecognized_keys) {
    return `받지 않는 키가 ${issue.keys.length}개 있습니다. 도구 선언에 있는 키만 쓰세요.`;
  }
  return issue.message;
}

// 검증 실패 오류 글: 문제마다 "경로: 글" 한 줄. 문제가 상한을 넘으면 앞쪽만 넣고 나머지는 개수로 적는다.
export function toolArgIssueText(schema: z.ZodTypeAny, error: z.ZodError): string {
  const lines = error.issues.slice(0, MAX_TOOL_ARG_ISSUES).map((issue) => {
    const p = issuePath(schema, issue.path);
    return `- ${p ? `${p}: ` : ""}${issueMessage(issue)}`;
  });
  if (error.issues.length > MAX_TOOL_ARG_ISSUES) lines.push(`(문제 ${error.issues.length - MAX_TOOL_ARG_ISSUES}개 더 있음)`);
  return lines.join("\n");
}

// 모델이 준 도구 이름이 표에 등록된 이름인지(상속 속성 제외). 아니면 이름을 오류 글·로그에 넣지 않고 고정 문구로 실패시킨다.
export const UNREGISTERED_TOOL_ERROR = "등록되지 않은 도구입니다. 도구 선언에 있는 이름만 쓰세요.";
// 등록되지 않은 호출을 실행 기록(헛돌기 감지·로그)에 남길 때 쓰는 고정 식별자(모델이 준 이름 대신).
export const UNREGISTERED_TOOL_ID = "(unregistered)";
// 등록되지 않은 호출의 패널 결과 줄에 보일 고정 이름(모델이 준 이름 대신 — toolLabel은 미등록 이름을 그대로 보인다).
export const UNREGISTERED_TOOL_LABEL = "미등록 도구";
export function isRegisteredName(table: object, name: unknown): boolean {
  return typeof name === "string" && Object.prototype.hasOwnProperty.call(table, name);
}

// 모델이 준 인자 글(JSON)을 읽는다. 문법 오류 글(JSON.parse의 오류)에는 원문 일부가 들어가므로 쓰지 않고
// 고정 문구(TOOL_ARGS_JSON_ERROR)로 알린다(#43). 빈 글은 지금처럼 {}로 본다.
export const TOOL_ARGS_JSON_ERROR = "인자가 올바른 JSON이 아닙니다. 따옴표·괄호를 확인해 다시 호출하세요.";
export function parseToolArgsJson(text: string | undefined): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text || "{}") };
  } catch {
    return { ok: false };
  }
}

// 크기 검사 → zod 검사. dispatcher의 parseToolArgs가 쓴다.
export function safeParseToolArgs<S extends z.ZodTypeAny>(
  schema: S,
  value: unknown,
): { ok: true; data: z.infer<S> } | { ok: false; error: string } {
  const sizeError = toolArgSizeError(schema, value);
  if (sizeError) return { ok: false, error: sizeError };
  const result = schema.safeParse(value);
  if (!result.success) return { ok: false, error: toolArgIssueText(schema, result.error) };
  return { ok: true, data: result.data };
}
