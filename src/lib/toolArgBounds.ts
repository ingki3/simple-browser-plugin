// 도구 인자의 크기 상한(#334, GHSA-mrhx-c7xc-m3w5). zod 3은 배열의 .max()를 알아도 원소를 모두 돌며 원소마다 문제(issue)를
// 만든다. 그래서 모델(페이지 글에 휘둘린 모델, 사용자가 고른 호환 서버)이 아주 큰 배열을 넘기면 검사 하나가 문제 수십만 개와
// 수십 MB의 오류 글을 만들고 그 글이 대화 기록으로 간다. zod로 검사하기 전에 여기서 크기만 먼저 본다.
// 판정은 구조(배열 길이·키 개수·스키마에 적힌 상한)로만 하고, 오류 글에는 값을 넣지 않는다(#43). 상태가 없는 동기 함수다.
// schemas.ts는 확장자 없는 import가 있어 npm test로 불러오지 못하므로 따로 둔다(zod만 쓴다).
import { z } from "zod";

// 인자 전체의 배열 원소 + 객체 키 합계 상한. 상한이 없는 안쪽 목록(google_sheets_* values의 행)이 있어
// 정상 입력(행 10,000개 × 몇 열)을 막지 않을 만큼 넉넉하게 둔다.
export const MAX_TOOL_ARG_ENTRIES = 100_000;
// 검증 실패 오류 글에 넣는 문제 수 상한. 이보다 적으면 zod 오류 글을 그대로 쓴다(지금 동작 유지).
export const MAX_TOOL_ARG_ISSUES = 20;

const TOO_MANY_ENTRIES = `인자가 너무 큽니다(목록 항목과 키가 합쳐 ${MAX_TOOL_ARG_ENTRIES}개를 넘습니다). 나눠서 다시 호출하세요.`;

// 배열 원소와 객체 키를 합쳐 상한을 넘는지 센다. 넘는 순간 멈춘다(되부름 없이 쌓아 두고 돈다).
function countExceeds(value: unknown, max: number): boolean {
  let count = 0;
  const stack: unknown[] = [value];
  while (stack.length) {
    const v = stack.pop();
    if (v === null || typeof v !== "object") continue;
    const items: unknown[] = Array.isArray(v) ? v : Object.values(v as Record<string, unknown>);
    count += items.length;
    if (count > max) return true;
    for (const item of items) if (item !== null && typeof item === "object") stack.push(item);
  }
  return false;
}

type AnyDef = { typeName?: string } & Record<string, unknown>;

// 스키마에 적힌 배열 상한(.max()·.length())을 원소를 보기 전에 맞춘다. 길이를 맞춘 배열만 원소로 내려간다.
// 경로에는 스키마의 키 이름만 넣는다(배열 순번·record 키는 모델 값이라 넣지 않는다).
function declaredArrayOver(schema: z.ZodTypeAny, value: unknown): string | null {
  const stack: Array<{ schema: z.ZodTypeAny; value: unknown; path: string }> = [{ schema, value, path: "" }];
  while (stack.length) {
    const { schema: s, value: v, path } = stack.pop()!;
    const def = s._def as AnyDef;
    switch (def.typeName) {
      case z.ZodFirstPartyTypeKind.ZodEffects:
        stack.push({ schema: def.schema as z.ZodTypeAny, value: v, path });
        break;
      case z.ZodFirstPartyTypeKind.ZodOptional:
      case z.ZodFirstPartyTypeKind.ZodNullable:
      case z.ZodFirstPartyTypeKind.ZodDefault:
        stack.push({ schema: def.innerType as z.ZodTypeAny, value: v, path });
        break;
      case z.ZodFirstPartyTypeKind.ZodObject: {
        if (v === null || typeof v !== "object" || Array.isArray(v)) break;
        const shape = (s as z.AnyZodObject).shape as Record<string, z.ZodTypeAny>;
        for (const key of Object.keys(shape)) {
          if (Object.prototype.hasOwnProperty.call(v, key)) {
            stack.push({ schema: shape[key], value: (v as Record<string, unknown>)[key], path: path ? `${path}.${key}` : key });
          }
        }
        break;
      }
      case z.ZodFirstPartyTypeKind.ZodArray: {
        if (!Array.isArray(v)) break;
        const exact = (def.exactLength as { value: number } | null)?.value;
        const max = (def.maxLength as { value: number } | null)?.value;
        const bound = exact !== undefined && max !== undefined ? Math.min(exact, max) : (exact ?? max);
        if (bound !== undefined && v.length > bound) {
          return `${path ? `'${path}' ` : ""}목록 항목이 너무 많습니다(최대 ${bound}개). 나눠서 다시 호출하세요.`;
        }
        for (const item of v) stack.push({ schema: def.type as z.ZodTypeAny, value: item, path });
        break;
      }
      case z.ZodFirstPartyTypeKind.ZodRecord: {
        if (v === null || typeof v !== "object" || Array.isArray(v)) break;
        for (const item of Object.values(v as Record<string, unknown>)) {
          stack.push({ schema: def.valueType as z.ZodTypeAny, value: item, path });
        }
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
  if (countExceeds(value, MAX_TOOL_ARG_ENTRIES)) return TOO_MANY_ENTRIES;
  return declaredArrayOver(schema, value);
}

// 검증 실패 오류 글. 문제가 상한 이하면 zod 오류 글 그대로, 넘으면 앞쪽 문제만 넣고 나머지는 개수로 적는다.
export function toolArgIssueText(error: z.ZodError): string {
  if (error.issues.length <= MAX_TOOL_ARG_ISSUES) return error.message;
  const head = new z.ZodError(error.issues.slice(0, MAX_TOOL_ARG_ISSUES)).message;
  return `${head}\n(문제 ${error.issues.length - MAX_TOOL_ARG_ISSUES}개 더 있음)`;
}

// 크기 검사 → zod 검사. dispatcher의 parseToolArgs가 쓴다.
export function safeParseToolArgs<S extends z.ZodTypeAny>(
  schema: S,
  value: unknown,
): { ok: true; data: z.infer<S> } | { ok: false; error: string } {
  const sizeError = toolArgSizeError(schema, value);
  if (sizeError) return { ok: false, error: sizeError };
  const result = schema.safeParse(value);
  if (!result.success) return { ok: false, error: toolArgIssueText(result.error) };
  return { ok: true, data: result.data };
}
