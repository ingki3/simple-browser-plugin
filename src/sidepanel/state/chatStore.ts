import { create } from "zustand";
import type { DebugEvent, PageOfferData, ToolName } from "@/lib/messages";
import type { LinkDraft } from "@/lib/savedPages";
import { NO_FORWARD_TARGETS, type ForwardNote, type ForwardTargets } from "@/lib/forward";

const DEBUG_BUFFER_MAX = 500;

// 응답을 받는 중이면 스트리밍 중인 답 말풍선 앞에 끼워 넣는다(청크는 마지막 메시지에 이어 붙으므로, 맨 끝에 넣으면 답이 갈라진다).
function beforeStreaming(msgs: ChatMessage[], item: ChatMessage): ChatMessage[] {
  const last = msgs[msgs.length - 1];
  if (last?.type === "assistant_text" && last.streaming) return [...msgs.slice(0, -1), item, last];
  return [...msgs, item];
}

// 저장 카드의 옮길 상태(#349). touched: 사용자가 직접 고친 칸(이름·용도·고정/자리 선택·자리 설명·비워도 됨) — 옮긴 뒤
// "다시 채우기"가 고친 값을 덮지 않게 함께 간다.
export interface OfferTouched {
  name: boolean;
  purpose: boolean;
  params: boolean;
  hints: string[];
  optional: boolean;
}
export interface OfferCarry {
  open: boolean;
  draft: LinkDraft;
  saved: boolean;
  drafted: boolean;
  drafting?: boolean;
  touched?: OfferTouched;
}

export type ChatMessage =
  // forward: 말풍선 전달(#353)의 진행·결과 표시. 화면에만 쓰고(모델·대화 기록으로 가지 않음) 화면을 옮기면 말풍선과 함께 간다.
  | { id: string; type: "user"; text: string; forward?: ForwardNote }
  | {
      id: string;
      type: "assistant_text";
      text: string;
      thoughtText: string;
      streaming: boolean;
      forward?: ForwardNote;
    }
  | {
      id: string;
      type: "tool_pending";
      callId: string;
      toolName: ToolName;
      args: unknown;
      previewSummary: string;
      previewDetails?: unknown;
      previewFullDetails?: string;
      linkGrantOffer?: boolean;
      chatGrantOffer?: boolean;
      personalUrlOffer?: boolean;
      // 자동 로그인 승인 제안(sign_in 카드): 고른 항목을 이 출처에 묶을지.
      loginSiteOffer?: string;
      choices?: Array<{ id: string; label: string; sub: string }>;
      choiceLimit?: number;
      choiceDefaults?: string[];
      // 사용자가 카드에서 고른 후보(#349 — 팝업 창으로 옮길 때 함께 간다). 없으면 choiceDefaults로 시작한다.
      choicePicked?: string[];
      handoff?: boolean;
      // 작업 맡기기 카드(#123).
      task?: { request: string; plan: string; risks: string[] };
      resolved: "approved" | "cancelled" | null;
    }
  | {
      id: string;
      type: "tool_result";
      callId: string;
      toolName: ToolName;
      ok: boolean;
      summary: string;
      cancelled?: boolean;
    }
  | {
      // 도구 호출 순환 한도에서 이어 가기 카드(#55). 승인 카드와 같은 callId 흐름으로 허락·거부를 돌려준다.
      id: string;
      type: "hop_limit";
      callId: string;
      used: number;
      extra: number;
      // repeatedFailures(#318): 같은 호출이 거듭 실패한 묶음(도구 이름·수만). 이전 형태(필드 없음)는 없음으로 본다.
      summary: { total: number; failed: number; cancelled: number; byTool: Array<{ tool: string; count: number }>; recent: string[]; repeatedFailures?: Array<{ tool: string; count: number }> };
      resolved: "approved" | "cancelled" | null;
    }
  | {
      id: string;
      type: "page_offer";
      offer: PageOfferData;
      // remember_page로 띄운 카드: 펼친 채로 보이고, autoDraft가 false면(외부 본문 보호 중) 초안을 자동으로 묻지 않는다.
      startOpen?: boolean;
      autoDraft?: boolean;
      // 방문 기록 추천(#175)으로 만든 카드: 추천이 초안이라 이 값으로 채우고 초안을 다시 묻지 않는다.
      initialDraft?: LinkDraft;
      // 카드의 지금 상태(#349 — 팝업 창으로 옮길 때 함께 가서 같은 상태로 다시 보인다. 옮겨 받은 카드는 초안을 자동으로 다시 묻지 않는다).
      carry?: OfferCarry;
      initialSaved?: boolean;
      // 옮겨 받은 카드의 고친 값(#349). 상태의 시작값으로만 쓴다.
      carriedDraft?: LinkDraft;
      carriedTouched?: OfferTouched;
    }
  // detail: 원래 오류 문구(자세히), action: 다음 행동 버튼(#130).
  | { id: string; type: "error"; message: string; detail?: string; action?: "settings" | "usage"; usageUrl?: string }
  | { id: string; type: "info"; title: string; message: string };

// 이 화면의 상태(#349). normal: 대화를 맡음 · connecting: 팝업 창이 화면 상태를 받기 전 · moving: 팝업 창으로 옮기는 중 ·
// inactive: 다른 화면(팝업 창)이 맡음 또는 묶인 창 없음(reason). normal이 아니면 대화 동작을 보내지 않는다.
export type SurfaceMode = "normal" | "connecting" | "moving" | "inactive";
export type InactiveReason = "popup_open" | "detached" | "unknown_window" | "other_owner";

// 팝업 창으로 옮기는 화면 상태(lib/uiSurface.ts SurfaceSnapshot과 같은 모양).
export interface ChatSnapshot {
  conversationId: string;
  // 입력창에 쓰던 글(보내기 전).
  composer?: string;
  messages: ChatMessage[];
  streaming: boolean;
  statusText: string | null;
  hopProgress: { used: number; limit: number } | null;
}

interface ChatState {
  surfaceMode: SurfaceMode;
  inactiveReason: InactiveReason | null;
  setSurfaceMode: (mode: SurfaceMode, reason?: InactiveReason | null) => void;
  snapshot: () => ChatSnapshot;
  hydrate: (snap: ChatSnapshot) => void;
  setChoicePicked: (callId: string, ids: string[]) => void;
  // 전달할 수 있는 연결의 표식(#353, 백그라운드가 보낸 값 그대로).
  forwardTargets: ForwardTargets;
  // 이 화면의 연결 표식(요청에 돌려준다).
  forwardLink: string | null;
  setForwardTargets: (targets: ForwardTargets, link: string | null) => void;
  setForward: (id: string, note: ForwardNote) => void;
  // 화면에서 보낸 뒤 대화에 카드를 더할 응답을 기다리는 수(#349 — 이 페이지 기억 등. 기다리는 동안은 옮기지 않는다).
  localPending: number;
  // 음성 입력(녹음·받아쓰기) 중인지(#349 — 그동안은 옮기지 않는다).
  voiceBusy: boolean;
  setVoiceBusy: (busy: boolean) => void;
  // 옮겨 받은 입력창 글(#349). n이 바뀌면 입력창이 이 글로 채운다.
  composerSeed: { text: string; n: number } | null;
  setComposerText: (text: string) => void;
  bumpLocalPending: (d: 1 | -1) => void;
  setOfferCarry: (id: string, carry: OfferCarry) => void;
  conversationId: string;
  messages: ChatMessage[];
  streaming: boolean;
  statusText: string | null;
  // 이번 요청의 도구 순환 단계와 한도(예: 12/30). 응답 중에만 보인다(#55).
  hopProgress: { used: number; limit: number } | null;
  // 이 대화에서 "묻지 않기"로 허락한 도구와 범위(#53). 백그라운드가 보낸 목록을 그대로 보인다.
  chatGrants: Array<{ tool: ToolName; scope: string }>;
  // 이 대화에서 작업을 맡겼는지(#123). 백그라운드가 보낸 상태를 그대로 보인다.
  taskActive: boolean;
  // 반복 작업 목록이 바뀔 때마다 올린다(#138). 목록을 보이는 화면이 다시 읽는다.
  repeatVersion: number;
  bumpRepeat: () => void;
  debugEvents: DebugEvent[];
  appendUser: (text: string) => void;
  beginAssistant: () => void;
  appendAssistantChunk: (text: string) => void;
  appendThoughtChunk: (text: string) => void;
  finalizeAssistant: () => void;
  // 받는 중인 답 말풍선을 지운다(#193 — 보낼 대상이 바뀌어 쓰지 않는 답).
  retractStreaming: () => void;
  addToolPending: (m: Extract<ChatMessage, { type: "tool_pending" }>) => void;
  resolveToolPending: (callId: string, state: "approved" | "cancelled") => void;
  addHopLimit: (m: Extract<ChatMessage, { type: "hop_limit" }>) => void;
  setHopProgress: (p: { used: number; limit: number } | null) => void;
  setChatGrants: (grants: Array<{ tool: ToolName; scope: string }>) => void;
  setTaskActive: (active: boolean) => void;
  addToolResult: (m: Extract<ChatMessage, { type: "tool_result" }>) => void;
  addError: (message: string, extra?: { detail?: string; action?: "settings" | "usage"; usageUrl?: string }) => void;
  addInfo: (title: string, message: string) => void;
  // 대화 밖 동작(기억하기 버튼)의 안내: 응답 중이면 스트리밍 중인 답 앞에 넣는다.
  addNote: (title: string, message: string) => void;
  addPageOffer: (
    offer: Extract<ChatMessage, { type: "page_offer" }>["offer"],
    opts?: { open?: boolean; autoDraft?: boolean; initialDraft?: LinkDraft },
  ) => void;
  setStatus: (text: string | null) => void;
  abortLocal: () => void;
  // 연결이 끊겨 백그라운드가 진행 중이던 턴을 버렸을 때(#243): 응답 중 표시를 끄고 미결 카드를 취소로 닫는다(중단 문구 없음).
  dropLocal: () => void;
  reset: () => void;
  pushDebugEvent: (ev: DebugEvent) => void;
  clearDebugEvents: () => void;
}

function closeStreamingBubbles(msgs: ChatMessage[]): ChatMessage[] {
  return msgs.map((m) =>
    m.type === "assistant_text" && m.streaming ? { ...m, streaming: false } : m,
  );
}

let msgCounter = 0;
// 문서마다 다른 접두(#349 — 옮겨 받은 메시지의 id와 이 문서가 새로 만드는 id가 겹치지 않게).
const DOC_PREFIX = crypto.randomUUID().slice(0, 8);
const mid = () => `m${DOC_PREFIX}-${++msgCounter}`;
// 저장 카드의 지금 상태(#349, 메시지 id → 펼침·고친 초안·저장함). 옮길 때만 읽는다.
// 입력창의 지금 글(#349 — 옮길 때 snapshot이 읽는다. 다시 그리지 않으려고 상태 밖에 둔다).
let composerText = "";
const offerCarry = new Map<string, OfferCarry>();

export const useChatStore = create<ChatState>((set, get) => ({
  forwardTargets: NO_FORWARD_TARGETS,
  forwardLink: null,
  setForwardTargets: (targets, link) => set({ forwardTargets: targets, forwardLink: link }),
  setForward: (id, note) =>
    set((s) => ({
      messages: s.messages.map((m) => (m.id === id && (m.type === "user" || m.type === "assistant_text") ? { ...m, forward: note } : m)),
    })),
  surfaceMode: "normal",
  inactiveReason: null,
  localPending: 0,
  voiceBusy: false,
  setVoiceBusy: (busy) => set((s) => (s.voiceBusy === busy ? s : { ...s, voiceBusy: busy })),
  composerSeed: null,
  setComposerText: (text) => {
    composerText = text;
  },
  bumpLocalPending: (d) => set((s) => ({ ...s, localPending: Math.max(0, s.localPending + d) })),
  setSurfaceMode: (mode, reason = null) => set((s) => ({ ...s, surfaceMode: mode, inactiveReason: mode === "inactive" ? reason : null })),
  snapshot: () => {
    const s = get();
    const messages = s.messages.map((m) => {
      const carry = m.type === "page_offer" ? offerCarry.get(m.id) : undefined;
      return carry && m.type === "page_offer" ? { ...m, carry } : m;
    });
    return { conversationId: s.conversationId, messages, streaming: s.streaming, statusText: s.statusText, hopProgress: s.hopProgress, composer: composerText };
  },
  hydrate: (snap) =>
    set((s) => ({
      ...s,
      conversationId: snap.conversationId,
      // 저장 카드는 앞 화면의 상태(펼침·고친 초안·저장함)로 다시 보이고, 앞 화면에서 이미 초안을 물었으면 자동으로 다시 묻지 않는다
      // (다른 제공자로 다시 보내지 않게). 한 번도 묻지 않은 카드는 처음 펼칠 때 원래대로 묻는다.
      messages: (Array.isArray(snap.messages) ? snap.messages : []).map((m) =>
        m.type === "page_offer"
          ? {
              ...m,
              // 받는 중이던 초안도 자동으로 다시 묻지 않는다(그 사이 제공자가 바뀌었을 수 있다 — 사용자가 "다시 채우기"로 고른다).
              autoDraft: m.carry?.drafted || m.carry?.drafting ? false : m.autoDraft,
              startOpen: m.carry ? m.carry.open : m.startOpen,
              ...(m.carry ? { carriedDraft: m.carry.draft, initialSaved: m.carry.saved, ...(m.carry.touched ? { carriedTouched: m.carry.touched } : {}) } : {}),
            }
          : m,
      ),
      streaming: snap.streaming === true,
      statusText: typeof snap.statusText === "string" ? snap.statusText : null,
      hopProgress: snap.hopProgress ?? null,
      composerSeed: typeof snap.composer === "string" && snap.composer ? { text: snap.composer, n: (s.composerSeed?.n ?? 0) + 1 } : s.composerSeed,
    })),
  // 화면 상태(메시지)에 넣지 않고 따로 둔다 — 카드가 다시 그려지며 또 적는 되먹임을 막는다(옮길 때 snapshot이 합친다).
  setOfferCarry: (id, carry) => {
    offerCarry.set(id, carry);
  },
  setChoicePicked: (callId, ids) =>
    set((s) => ({
      messages: s.messages.map((m) => (m.type === "tool_pending" && m.callId === callId ? { ...m, choicePicked: ids } : m)),
    })),
  conversationId: crypto.randomUUID(),
  messages: [],
  streaming: false,
  statusText: null,
  hopProgress: null,
  chatGrants: [],
  taskActive: false,
  repeatVersion: 0,
  bumpRepeat: () => set((s) => ({ repeatVersion: s.repeatVersion + 1 })),
  debugEvents: [],

  appendUser: (text) =>
    set((s) => ({
      messages: [...s.messages, { id: mid(), type: "user", text }],
      streaming: true,
      hopProgress: null,
    })),

  beginAssistant: () =>
    set((s) => {
      const last = s.messages[s.messages.length - 1];
      if (last?.type === "assistant_text" && last.streaming) return s;
      return {
        ...s,
        messages: [
          ...s.messages,
          {
            id: mid(),
            type: "assistant_text",
            text: "",
            thoughtText: "",
            streaming: true,
          },
        ],
      };
    }),

  appendAssistantChunk: (text) =>
    set((s) => {
      const msgs = [...s.messages];
      const last = msgs[msgs.length - 1];
      if (last?.type === "assistant_text" && last.streaming) {
        msgs[msgs.length - 1] = { ...last, text: last.text + text };
        return { ...s, messages: msgs };
      }
      msgs.push({
        id: mid(),
        type: "assistant_text",
        text,
        thoughtText: "",
        streaming: true,
      });
      return { ...s, messages: msgs };
    }),

  appendThoughtChunk: (text) =>
    set((s) => {
      const msgs = [...s.messages];
      const last = msgs[msgs.length - 1];
      if (last?.type === "assistant_text" && last.streaming) {
        msgs[msgs.length - 1] = { ...last, thoughtText: last.thoughtText + text };
        return { ...s, messages: msgs };
      }
      msgs.push({
        id: mid(),
        type: "assistant_text",
        text: "",
        thoughtText: text,
        streaming: true,
      });
      return { ...s, messages: msgs };
    }),

  finalizeAssistant: () =>
    set((s) => ({
      ...s,
      messages: closeStreamingBubbles(s.messages),
      streaming: false,
      statusText: null,
    })),

  retractStreaming: () =>
    set((s) => ({
      ...s,
      messages: s.messages.filter((m) => !(m.type === "assistant_text" && m.streaming)),
    })),

  setStatus: (text) => set((s) => ({ ...s, statusText: text })),

  addToolPending: (m) =>
    set((s) => ({ messages: [...closeStreamingBubbles(s.messages), m] })),

  resolveToolPending: (callId, state) =>
    set((s) => ({
      messages: s.messages.map((m) =>
        (m.type === "tool_pending" || m.type === "hop_limit") && m.callId === callId ? { ...m, resolved: state } : m,
      ),
    })),

  addHopLimit: (m) =>
    set((s) => ({ messages: [...closeStreamingBubbles(s.messages), m] })),

  setHopProgress: (p) => set((s) => ({ ...s, hopProgress: p })),

  setChatGrants: (grants) => set((s) => ({ ...s, chatGrants: grants })),

  setTaskActive: (active) => set((s) => ({ ...s, taskActive: active })),

  addToolResult: (m) =>
    set((s) => ({ messages: [...closeStreamingBubbles(s.messages), m] })),

  addError: (message, extra) =>
    set((s) => {
      const msgs = closeStreamingBubbles(s.messages);
      msgs.push({ id: mid(), type: "error", message, ...(extra?.detail ? { detail: extra.detail } : {}), ...(extra?.action ? { action: extra.action } : {}), ...(extra?.usageUrl ? { usageUrl: extra.usageUrl } : {}) });
      return { ...s, messages: msgs, streaming: false, statusText: null };
    }),

  // 옮긴 뒤의 화면(#349, inactive)에는 저장 카드를 더하지 않는다. 옮기는 중에 온 카드는 화면 상태에 들어가 함께 옮겨 간다
  // (옮기는 중에는 카드가 초안을 묻지 않는다 — PageOfferCard).
  addPageOffer: (offer, opts) =>
    set((s) => (s.surfaceMode === "inactive" ? s : {
      messages: beforeStreaming(s.messages, {
        id: mid(),
        type: "page_offer",
        offer,
        ...(opts?.open ? { startOpen: true } : {}),
        ...(opts?.autoDraft === false ? { autoDraft: false } : {}),
        ...(opts?.initialDraft ? { initialDraft: opts.initialDraft } : {}),
      }),
    })),

  addNote: (title, message) =>
    set((s) => ({ messages: beforeStreaming(s.messages, { id: mid(), type: "info", title, message }) })),

  addInfo: (title, message) =>
    set((s) => ({
      ...s,
      messages: [...s.messages, { id: mid(), type: "info", title, message }],
    })),

  abortLocal: () =>
    set((s) => {
      const msgs = closeStreamingBubbles(s.messages);
      const isOpenCard = (m: ChatMessage) =>
        (m.type === "tool_pending" || m.type === "hop_limit") && m.resolved === null;
      const hasPending = msgs.some(isOpenCard);
      const finalized = msgs.map((m) =>
        (m.type === "tool_pending" || m.type === "hop_limit") && m.resolved === null
          ? { ...m, resolved: "cancelled" as const }
          : m,
      );
      if (hasPending) {
        finalized.push({
          id: mid(),
          type: "error",
          message: "사용자가 중단했습니다.",
        });
      }
      return { ...s, messages: finalized, streaming: false, statusText: null };
    }),

  dropLocal: () =>
    set((s) => ({
      ...s,
      messages: closeStreamingBubbles(s.messages).map((m) =>
        (m.type === "tool_pending" || m.type === "hop_limit") && m.resolved === null ? { ...m, resolved: "cancelled" as const } : m,
      ),
      streaming: false,
      statusText: null,
      hopProgress: null,
    })),

  reset: () =>
    set((s) => {
      offerCarry.clear();
      return {
      conversationId: crypto.randomUUID(),
      messages: [],
      streaming: false,
      statusText: null,
      hopProgress: null,
      chatGrants: [],
      taskActive: false,
      debugEvents: s.debugEvents,
    };
    }),

  pushDebugEvent: (ev) =>
    set((s) => {
      const next = s.debugEvents.concat(ev);
      if (next.length > DEBUG_BUFFER_MAX) next.splice(0, next.length - DEBUG_BUFFER_MAX);
      return { ...s, debugEvents: next };
    }),

  clearDebugEvents: () => set((s) => ({ ...s, debugEvents: [] })),
}));
