// 대화 기록 계산(#263 단계 2 — chatAgent.ts에서 그대로 옮김). 기록·기준을 인자로 받아 계산만 하고, 필드 대입은 ChatAgent가 한다.
import type { OpenRouterMessage } from "@/lib/openrouter";
import type { RebaseOffer } from "../tools/rowRebase";

// 요청에 실었던 결과의 기준 중 아직 pending인 것을 응답이 온 뒤 확정한다. 그 사이 기록을 비웠으면(새 pending 배열) 확정하지 않는다.
// 남은 pending을 새 배열로 돌려준다(ChatAgent가 대입). confirmed는 그 Map을 그대로 고친다 — ChatAgent가 같은 Map을 승인 전
// 대상 확인(buildToolPreview)에 넘기고 그쪽은 await 뒤에 읽으므로, 옮기기 전처럼 같은 객체를 유지한다.
export function confirmRebases(
  pending: readonly RebaseOffer[],
  confirmed: Map<string, string[]>,
  sent: readonly RebaseOffer[],
): RebaseOffer[] {
  const rest = [...pending];
  for (const offer of sent) {
    const at = rest.indexOf(offer);
    if (at < 0) continue;
    rest.splice(at, 1);
    const list = (confirmed.get(offer.id) ?? []).filter((n) => n !== offer.nonce);
    list.push(offer.nonce);
    if (list.length > 8) list.shift();
    confirmed.delete(offer.id);
    confirmed.set(offer.id, list);
    while (confirmed.size > 200) {
      const oldest = confirmed.keys().next().value;
      if (oldest === undefined) break;
      confirmed.delete(oldest);
    }
  }
  return rest;
}

// 중단된 턴이 tool_calls만 남기고 결과를 못 채웠으면 다음 요청이 API에서 거부된다.
// 빠진 결과를 "중단됨"으로 채워 기록을 유효하게 만든다. 채울 tool 메시지를 돌려준다(ChatAgent가 기록 끝에 넣는다).
export function closeDanglingToolCalls(history: readonly OpenRouterMessage[]): OpenRouterMessage[] {
  let at = -1;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].role === "assistant") {
      at = i;
      break;
    }
  }
  const last = history[at];
  if (!last || last.role !== "assistant" || !last.tool_calls?.length) return [];
  // 그 호출 블록 뒤의 결과만 센다 — 모델이 앞 턴의 id(call_0 등)를 다시 쓰면 앞 결과를 이번 호출의 답으로 보지 않게(#221).
  const answered = new Set(
    history.slice(at + 1).flatMap((m) => (m.role === "tool" ? [m.tool_call_id] : [])),
  );
  const fill: OpenRouterMessage[] = [];
  for (const call of last.tool_calls) {
    if (answered.has(call.id)) continue;
    fill.push({
      role: "tool",
      tool_call_id: call.id,
      name: call.function.name,
      content: JSON.stringify({ error: "interrupted" }),
    });
  }
  return fill;
}

// 대화 기록의 마지막 답(글자). 저장 카드 초안의 맥락으로 쓴다.
export function lastAnswerText(history: readonly OpenRouterMessage[]): string {
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (m.role === "assistant" && typeof m.content === "string" && m.content.trim()) return m.content;
  }
  return "";
}

// 기록의 start(이번 요청의 사용자 메시지) 뒤에서 도구 호출이 없는 마지막 답.
export function answerSince(history: readonly OpenRouterMessage[], start: number): string {
  for (let i = history.length - 1; i > start; i--) {
    const m = history[i];
    if (m.role === "user") break;
    if (m.role === "assistant" && !m.tool_calls?.length && typeof m.content === "string" && m.content.trim()) return m.content;
  }
  return "";
}

// 대화를 팝업 창으로 옮길 때(#349): 옮긴 뒤 요청은 system(팝업 안내)과 tools(다른 탭 읽기 두 도구 뺌)가 달라진다. 앞 응답의 서명된
// 추론 블록을 그대로 돌려주면 제공자의 서명 검사와 맞지 않을 수 있어, 앞 assistant 응답의 추론을 모두 뺀다(Anthropic 안내: 가장
// 오래된 것부터 또는 전부 빼고, 한 번 뺀 블록은 다시 넣지 않는다 — 기록에서 지우므로 다시 들어가지 않는다).
// 빼는 것: Anthropic 원본 블록 배열(anthropic.content) 안의 thinking·redacted_thinking(빈 것 포함), 따로 실린 anthropic.thinking·
// anthropic.redacted_thinking, OpenRouter의 reasoning.*(text·summary·encrypted — 위쪽 제공자로 서명과 함께 넘어간다), reasoning 글.
// 남기는 것: 글·tool_use·tool 결과, 그 밖의 원본 항목. 새 배열을 돌려준다(입력은 바꾸지 않는다).
const THINKING_BLOCK_TYPES = new Set(["thinking", "redacted_thinking"]);

function isThinkingDetail(d: unknown): boolean {
  const type = d && typeof d === "object" ? (d as { type?: unknown }).type : undefined;
  if (typeof type !== "string") return false;
  return type === "anthropic.thinking" || type === "anthropic.redacted_thinking" || type.startsWith("reasoning.");
}

export function withoutThinking(history: readonly OpenRouterMessage[]): OpenRouterMessage[] {
  return history.map((m) => {
    if (m.role !== "assistant") return m;
    if (m.reasoning === undefined && m.reasoning_details === undefined) return m;
    const { reasoning: _reasoning, reasoning_details: details, ...rest } = m;
    const kept: unknown[] = [];
    for (const d of details ?? []) {
      if (isThinkingDetail(d)) continue;
      const type = d && typeof d === "object" ? (d as { type?: unknown }).type : undefined;
      const content = type === "anthropic.content" ? (d as { content?: unknown }).content : undefined;
      if (Array.isArray(content)) {
        const blocks = content.filter((b) => !(b && typeof b === "object" && THINKING_BLOCK_TYPES.has(String((b as { type?: unknown }).type))));
        // 추론만 있던 응답이면 원본 항목을 버린다(어댑터가 글·tool_calls로 다시 만든다).
        if (blocks.length) kept.push({ ...(d as object), content: blocks });
        continue;
      }
      kept.push(d);
    }
    return kept.length ? { ...rest, reasoning_details: kept } : rest;
  });
}
