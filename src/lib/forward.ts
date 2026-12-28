// 말풍선 전달(#353): 사용자가 말풍선의 [전달]을 눌러 연결된 텔레그램·카카오톡 "나와의 채팅"으로 그 글을 그대로 보낸다.
// 누르는 것이 승인이라 카드는 없다. 보내기 자체는 도구(send_to_telegram·send_to_kakao)와 같은 준비·보내기 함수를 쓴다
// (연결 세대 확인, 자동 로그인 값 가리기, 조각 나누기). 여기는 그 앞의 확인과 버튼용 문구만 맡는다.
// npm test(Node 타입 제거 실행)로 시험하므로 chrome을 읽지 않고, 바깥 일은 부르는 쪽이 넘긴다.
import { createSerial } from "./async.ts";

export type ForwardChannel = "telegram" | "kakao";
export const FORWARD_CHANNELS: readonly ForwardChannel[] = ["telegram", "kakao"];

// 매체마다 지금 보낼 수 있는 연결의 표식(보낼 수 없으면 null). 표식은 연결 세대마다 새로 만드는 무작위 값으로, 백그라운드 메모리에만
// 짝을 둔다 — 패널은 연결 정보(토큰·채팅·세대 번호)를 알지 못한 채 "버튼을 보인 그 연결"을 가리킬 수 있다.
export interface ForwardTargets {
  telegram: string | null;
  kakao: string | null;
}
export const NO_FORWARD_TARGETS: ForwardTargets = { telegram: null, kakao: null };

// 한 말풍선의 전달 상태(패널 표시용).
export interface ForwardNote {
  state: "sending" | "sent" | "failed";
  text: string;
}

export type ForwardWhy =
  // 기존 보내기 함수의 이유(lib/telegram.ts OwnSendWhy, lib/kakao.ts KakaoSendWhy).
  | "not_connected"
  | "needs_login"
  | "mask_failed"
  | "mask_changed"
  | "too_long"
  | "connection_changed"
  | "send_failed"
  | "aborted"
  | "uncertain"
  // 전달에서 더한 이유.
  | "prepare_failed"
  | "busy"
  | "empty"
  | "refused";

const NAME: Record<ForwardChannel, string> = { telegram: "텔레그램", kakao: "카카오톡" };
const LIMIT_TEXT: Record<ForwardChannel, string> = {
  telegram: "텔레그램으로는 8000자(메시지 4개)까지 보낼 수 있습니다.",
  kakao: "카카오톡으로는 1000자(200자씩 5개)까지 보낼 수 있습니다.",
};

export const forwardChannelName = (channel: ForwardChannel): string => NAME[channel];
export const forwardSendingText = (channel: ForwardChannel): string => `${NAME[channel]}으로 보내는 중…`;
export const forwardSentText = (channel: ForwardChannel, parts: number): string =>
  parts > 1 ? `${NAME[channel]}으로 보냈습니다(메시지 ${parts}개로 나눔).` : `${NAME[channel]}으로 보냈습니다.`;

// 실패 문구. 말풍선 아래에서 사람이 읽는 글이라 도구 결과 문구(모델에게 하는 말)를 쓰지 않는다. 보낸 글·응답 원문은 싣지 않는다.
// sent: 전송을 확인한 조각 수. 0보다 크면 "보내지 않았다"고 하지 않는다.
export function forwardErrorText(channel: ForwardChannel, why: ForwardWhy, sent = 0): string {
  const name = NAME[channel];
  if (sent > 0) {
    return `메시지 ${sent}개까지 전송을 확인했습니다. ${partialReason(channel, why, sent)} 다시 누르면 처음부터 다시 보냅니다.`;
  }
  switch (why) {
    case "not_connected":
      return `${name}이 연결되어 있지 않아 보내지 않았습니다. 설정 → 모델·연결에서 연결을 확인하세요.`;
    case "needs_login":
      return "카카오 로그인이 만료되어 보내지 못했습니다. 설정 → 모델·연결에서 다시 로그인하세요.";
    case "mask_failed":
      return "자동 로그인 값을 가릴 수 없어 보내지 않았습니다. 잠시 뒤 다시 눌러 주세요.";
    case "mask_changed":
      return "보내는 사이 가려야 할 값이 바뀌어 보내지 않았습니다. 다시 눌러 주세요.";
    case "too_long":
      return `글이 길어 보내지 않았습니다. ${LIMIT_TEXT[channel]}`;
    case "connection_changed":
      return `${name} 연결이 바뀌어 보내지 않았습니다. 연결을 확인하고 다시 눌러 주세요.`;
    case "send_failed":
      // 텔레그램의 보내기 함수는 네트워크 실패도 이 이유로 돌려주므로 도착했을 수 있다. 카카오는 그 경우를 uncertain으로 나눈다.
      return channel === "telegram"
        ? "텔레그램으로 보내지 못했습니다. 네트워크 문제였다면 도착했을 수도 있으니, 다시 누르기 전에 텔레그램을 확인하세요."
        : "카카오톡으로 보내지 못했습니다. 잠시 뒤 다시 눌러 주세요.";
    case "aborted":
      return `${name} 연결이 끊겨 보내기를 멈췄습니다. 도착했을 수도 있으니 다시 누르기 전에 ${name}을 확인하세요.`;
    case "uncertain":
      return forwardUnknownText(channel);
    case "prepare_failed":
      return "보낼 준비를 하지 못해 보내지 않았습니다. 잠시 뒤 다시 눌러 주세요.";
    case "busy":
      return "이 글을 이미 보내는 중입니다.";
    case "empty":
      return "보낼 글이 없습니다.";
    case "refused":
      return FORWARD_REFUSED;
  }
}

function partialReason(channel: ForwardChannel, why: ForwardWhy, sent: number): string {
  const name = NAME[channel];
  const next = `${sent + 1}번째 메시지는 도착했는지 알 수 없습니다. 다시 누르기 전에 ${name}을 확인하세요.`;
  switch (why) {
    case "needs_login":
      return "카카오 로그인이 만료되어 나머지를 보내지 못했습니다. 설정 → 모델·연결에서 다시 로그인하세요.";
    case "connection_changed":
    case "not_connected":
      return `${name} 연결이 바뀌어 나머지를 보내지 못했습니다.`;
    case "aborted":
      return `${name} 연결이 끊겨 멈췄습니다. ${next}`;
    case "send_failed":
      return channel === "telegram" ? `나머지를 보내지 못했습니다. ${next}` : "나머지를 보내지 못했습니다.";
    case "uncertain":
      return next;
    default:
      return "나머지를 보내지 못했습니다.";
  }
}

// 결과를 모를 때(응답 없음·예상 못 한 오류). 자동으로 다시 보내지 않는다.
export const forwardUnknownText = (channel: ForwardChannel): string => `보냈는지 알 수 없습니다. 다시 누르기 전에 ${NAME[channel]}을 확인하세요.`;
// 받지 않는 화면·모양이 틀린 요청, 연결이 아직 자리 잡지 않은 화면.
export const FORWARD_REFUSED = "지금 이 화면에서는 보낼 수 없습니다.";

export interface ForwardRequest {
  channel: ForwardChannel;
  token: string;
  messageId: string;
  text: string;
}

const MAX_ID = 100;

// 요청의 모양 확인. 아니면 null.
export function parseForwardRequest(raw: unknown): ForwardRequest | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (r.channel !== "telegram" && r.channel !== "kakao") return null;
  if (typeof r.messageId !== "string" || !r.messageId || r.messageId.length > MAX_ID) return null;
  if (typeof r.token !== "string" || !r.token || r.token.length > MAX_ID) return null;
  if (typeof r.text !== "string") return null;
  return { channel: r.channel, token: r.token, messageId: r.messageId, text: r.text };
}

export type ForwardResponse = { ok: true; data: { parts: number } } | { ok: false; error: string };

// 지금 보낼 수 있는 연결, 아니면 그 이유. until: 저장소가 바뀌지 않아도 끝나는 시각(카카오 로그인 기한), 없으면 null. 패널에는 넘기지 않는다.
export type ForwardConnState = { ok: true; epoch: number; until: number | null } | { ok: false; why: "not_connected" | "needs_login" };

// 매체의 보내기 함수(background/telegramSender.ts·kakaoSender.ts에 등록된 것). current: 지금 연결의 상태.
export interface ForwardSender {
  current(): Promise<ForwardConnState>;
  prepare(text: string): Promise<{ ok: true; prepared: { epoch: number } } | { ok: false; why: ForwardWhy }>;
  send(prepared: { epoch: number }, signal: AbortSignal): Promise<{ ok: true; parts: number } | { ok: false; why: ForwardWhy; sent: number }>;
}

export interface ForwarderDeps {
  sender(channel: ForwardChannel): ForwardSender | null;
  // 원문 상한(가리기 전 길이). 가린 뒤의 상한은 보내기 함수가 따로 본다.
  max: Record<ForwardChannel, number>;
  newToken(): string;
  // 매체 하나의 표식을 다시 읽을 때마다(바뀌지 않았어도) 부른다.
  onTargets(): void;
  // 매체·결과 코드·확인한 조각 수만 넘긴다(글·글자 수·말풍선 id는 넘기지 않는다).
  log(channel: ForwardChannel, result: string, parts: number): void;
  now(): number;
  // ms 뒤에 fn을 부른다. 돌려준 함수로 취소한다.
  later(ms: number, fn: () => void): () => void;
  // 보내는 동안 워커를 붙잡는다.
  hold(): void;
  release(): void;
}

export interface Forwarder {
  targets(): ForwardTargets;
  // 연결을 다시 읽어 표식을 맞춘다(매체마다 따로 — 한 매체가 늦어도 다른 매체는 먼저 알린다). 같은 세대면 같은 표식을 두고, 세대가 바뀌면 새로 만들고, 보낼 수 없으면 지운다.
  refresh(): Promise<void>;
  // 어떤 예외가 나도 거부하지 않고 결과를 돌려준다(패널이 답을 받지 못해 "보내는 중"에 머물지 않게).
  forward(raw: unknown): Promise<ForwardResponse>;
}

// 기한을 한 번에 기다리는 최대 시간. setTimeout은 약 24.8일을 넘으면 바로 실행되고, 컴퓨터가 잠든 시간은 세지 않을 수 있어
// 짧게 끊어 시각을 다시 본다(메모리의 시각만 비교하고 저장소·확장 API는 부르지 않는다 — 워커의 유휴 타이머를 되돌리지 않게).
export const EXPIRY_CHECK_MS = 60_000;

export function createForwarder(deps: ForwarderDeps): Forwarder {
  const marks: Record<ForwardChannel, { token: string; epoch: number; until: number | null } | null> = { telegram: null, kakao: null };
  // 같은 매체의 갱신은 한 줄로 세운다(늦게 끝난 옛 조회가 새 결과를 덮지 않게).
  const serial = { telegram: createSerial(), kakao: createSerial() };
  // 보내는 중인 말풍선(매체와 관계없이 하나씩). 메모리에만 두며, 워커가 내려가면 함께 사라진다(이어 보내지 않는다).
  const inFlight = new Set<string>();

  const expired = (c: { until: number | null }) => c.until !== null && c.until <= deps.now();

  // 지금 연결의 상태. 읽지 못하면 미연결, 읽는 사이 기한이 지났으면 로그인 만료로 본다.
  async function connState(ch: ForwardChannel): Promise<ForwardConnState> {
    try {
      const c = (await deps.sender(ch)?.current()) ?? { ok: false, why: "not_connected" };
      return c.ok && expired(c) ? { ok: false, why: "needs_login" } : c;
    } catch {
      return { ok: false, why: "not_connected" };
    }
  }

  // 가장 이른 기한에 맞춰 표식을 다시 읽는다. 기한이 있는 표식이 없으면 타이머를 두지 않는다.
  let cancelWatch: (() => void) | null = null;
  function watchExpiry(): void {
    cancelWatch?.();
    cancelWatch = null;
    const ends = FORWARD_CHANNELS.flatMap((ch) => marks[ch]?.until ?? []);
    if (!ends.length) return;
    const left = Math.max(0, Math.min(...ends) - deps.now());
    cancelWatch = deps.later(Math.min(left, EXPIRY_CHECK_MS), () => {
      cancelWatch = null;
      const ended = FORWARD_CHANNELS.filter((ch) => marks[ch] && expired(marks[ch]));
      if (ended.length) for (const ch of ended) void refreshOne(ch);
      else watchExpiry();
    });
  }

  const refreshOne = (ch: ForwardChannel): Promise<void> =>
    serial[ch](async () => {
      const c = await connState(ch);
      const old = marks[ch];
      marks[ch] = c.ok ? { token: old?.epoch === c.epoch ? old.token : deps.newToken(), epoch: c.epoch, until: c.until } : null;
      watchExpiry();
      deps.onTargets();
    });
  const refresh = async (): Promise<void> => {
    await Promise.all(FORWARD_CHANNELS.map(refreshOne));
  };

  // 로그가 던져도(로그 글을 가리다 실패 등) 결과는 바뀌지 않는다 — 보낸 것을 실패로 알리지 않는다.
  const log: ForwarderDeps["log"] = (...a) => {
    try {
      deps.log(...a);
    } catch {
      // 다시 로그로 남기지 않는다(같은 까닭으로 또 던질 수 있다).
    }
  };

  async function run(req: ForwardRequest): Promise<ForwardResponse> {
    const { channel } = req;
    const fail = (why: ForwardWhy, sent = 0): ForwardResponse => {
      log(channel, why, sent);
      // 저장소가 바뀌지 않은 만료(카카오 로그인 기한 지남)도 버튼에 반영되게 다시 읽는다.
      if (why === "needs_login" || why === "not_connected" || why === "connection_changed") void refreshOne(channel);
      return { ok: false, error: forwardErrorText(channel, why, sent) };
    };
    if (!req.text.trim()) return fail("empty");
    // 원문 길이를 먼저 본다 — 가리면 짧아지는 글이 한도를 넘긴 채 가지 않게.
    if (req.text.length > deps.max[channel]) return fail("too_long");
    const sender = deps.sender(channel);
    if (!sender) return fail("not_connected");
    // 버튼을 보인 그 연결인지. 표식의 세대는 지금 붙잡아 둔다(아래에서 기다리는 사이 표식이 새 세대로 바뀔 수 있다).
    const mark = marks[channel];
    if (!mark || mark.token !== req.token) {
      // 보내지 않는다. 지금 연결은 안내할 이유를 고르는 데만 쓴다(만료·해제로 표식이 먼저 거둬졌거나, 다른 연결로 바뀜).
      const c = await connState(channel);
      return fail(c.ok ? "connection_changed" : c.why);
    }
    const epoch = mark.epoch;
    let p: Awaited<ReturnType<ForwardSender["prepare"]>>;
    try {
      p = await sender.prepare(req.text);
    } catch {
      return fail("prepare_failed");
    }
    if (!p.ok) {
      // 표식을 확인한 뒤 다른 연결로 바뀌면 준비 함수는 옛 연결만 보고 미연결이라고 한다. 지금 연결이 있고 세대가 다르면 바뀐 것이다.
      if (p.why === "not_connected" || p.why === "needs_login") {
        const c = await connState(channel);
        if (c.ok && c.epoch !== epoch) return fail("connection_changed");
      }
      return fail(p.why);
    }
    if (p.prepared.epoch !== epoch) return fail("connection_changed");
    try {
      const r = await sender.send(p.prepared, new AbortController().signal);
      if (!r.ok) return fail(r.why, r.sent);
      log(channel, "ok", r.parts);
      return { ok: true, data: { parts: r.parts } };
    } catch {
      return fail("uncertain");
    }
  }

  return {
    targets: () => ({ telegram: marks.telegram?.token ?? null, kakao: marks.kakao?.token ?? null }),
    refresh,
    async forward(raw) {
      let req: ForwardRequest | null = null;
      try {
        req = parseForwardRequest(raw);
        if (!req) return { ok: false, error: FORWARD_REFUSED };
        if (inFlight.has(req.messageId)) return { ok: false, error: forwardErrorText(req.channel, "busy") };
        inFlight.add(req.messageId);
        try {
          deps.hold();
          try {
            return await run(req);
          } finally {
            deps.release();
          }
        } finally {
          inFlight.delete(req.messageId);
        }
      } catch {
        // 마지막 처리: 예상 못 한 예외. 다시 던질 수 있는 일(로그 등)은 하지 않는다.
        return { ok: false, error: req ? forwardUnknownText(req.channel) : FORWARD_REFUSED };
      }
    },
  };
}

// 패널이 받은 응답을 말풍선 표시로 바꾼다. 응답이 없거나 모양이 다르면 보냈는지 알 수 없는 것으로 본다.
export function forwardNote(channel: ForwardChannel, res: unknown): ForwardNote {
  const r = (res && typeof res === "object" ? res : {}) as { ok?: unknown; error?: unknown; data?: { parts?: unknown } };
  if (r.ok === true && typeof r.data?.parts === "number") return { state: "sent", text: forwardSentText(channel, r.data.parts) };
  if (r.ok === false && typeof r.error === "string" && r.error) return { state: "failed", text: r.error };
  return { state: "failed", text: forwardUnknownText(channel) };
}
