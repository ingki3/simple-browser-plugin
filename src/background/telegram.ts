// 텔레그램 연동(#139): 봇으로 받은 요청을 원격 대화(ChatAgent channel "telegram")로 처리하고 최종 답만 보낸다.
// - 원격 대화는 승인 카드를 띄우지 않는다(agent/chatAgent.ts의 원격 정책). 승인이 필요한 이동·클릭은 설정에서 켜 두면(기본 켬)
//   원격용으로 만든 질문(remoteApproval.ts — 패널 카드 글이 아님)을 [승인][거절] 버튼으로 묻는다(#185). 그 밖은 거절.
// - 허용 대상은 확인 코드로 연결한 개인 대화 하나(그 채팅의 그 사용자). 그 밖의 메시지는 답하지 않고 버린다.
// - 받기는 1분 알람마다, 요청을 처리하는 동안에는 이어서(/stop을 빨리 받으려고). 수신 루프는 하나만 돈다.
// - 토큰은 패널에 돌려주지 않고, 오류·로그에 요청 주소(토큰 포함)를 남기지 않는다.
import {
  askCallbackData,
  askMessageText,
  askResultLine,
  backoffMs,
  checkPairing,
  MASK_FAILED_TEXT,
  connected,
  newAskId,
  parseAskCallback,
  TELEGRAM_ASK_TTL_MS,
  newPairing,
  parseUpdate,
  remoteErrorText,
  prepareOwnSend,
  runPreparedSend,
  runRepeatNotice,
  splitMessage,
  staleMessage,
  type Pairing,
  type PartSendResult,
  type RepeatNoticeRead,
} from "@/lib/telegram";
import { setTelegramSender } from "./telegramSender";
import type { RemoteApprover, RemoteAskResult, RemoteQuestion } from "@/lib/remoteApproval";
import { idleHoldTuning, RemoteRunner } from "./remoteRunner";
import { maskStringForModel } from "./loginSecrets";
import { onRepeatTriggered } from "./repeatTasks";
import { debugLog } from "./debug";
import { createSerial } from "@/lib/async";
import { beginKeepalive, endKeepalive } from "./keepalive";

const STORE_KEY = "telegram";
const ALARM = "telegram-poll";
const API = "https://api.telegram.org";
const FAST_POLL_S = 20;
// 서비스 워커는 fetch 응답을 30초 넘게 기다리면 내려갈 수 있다.
const FETCH_LIMIT_MS = 25_000;
const RECENT = 5;

export interface TelegramRecent {
  at: number;
  preview: string;
  status: "running" | "done" | "stopped" | "failed" | "interrupted";
}

interface TelegramState {
  token: string;
  botName: string;
  chatId: number | null;
  chatLabel: string;
  connectedAt: number;
  epoch: number;
  offset: number;
  notifyRepeat: boolean;
  // 반복 작업 알림에 확인 결과 요약도 붙이기(#209, 기본 끔). notifyRepeat가 켜져 있을 때만 쓴다.
  notifyRepeatSummary: boolean;
  // 승인이 필요한 이동·클릭을 텔레그램 버튼으로 묻기(#185, 기본 켬). 끄면 지금처럼 거절한다.
  askApproval: boolean;
  status: "idle" | "stopped_auth" | "stopped_conflict";
  failures: number;
  pairing: Pairing | null;
  recent: TelegramRecent[];
}

const EMPTY: TelegramState = {
  token: "",
  botName: "",
  chatId: null,
  chatLabel: "",
  connectedAt: 0,
  epoch: 0,
  offset: 0,
  notifyRepeat: false,
  notifyRepeatSummary: false,
  askApproval: true,
  status: "idle",
  failures: 0,
  pairing: null,
  recent: [],
};

// ---- 저장(한 줄로) ----

const serial = createSerial();

// 연결된 채팅이 있는지(위임 질문의 canAsk용 — 저장할 때와 시작할 때 맞춘다).
let linkedChat = false;
// 설정의 "텔레그램으로 묻기". 저장할 때마다(토큰 지우기로 기본값에 돌아갈 때도) 저장 값으로 맞추고, 시작할 때 읽는다(#224).
let askEnabled = true;

async function load(): Promise<TelegramState> {
  const raw = (await chrome.storage.local.get(STORE_KEY))[STORE_KEY];
  return raw && typeof raw === "object" ? { ...EMPTY, ...(raw as Partial<TelegramState>) } : { ...EMPTY };
}

// fn이 null을 돌려주면 바꾸지 않는다. epoch를 주면 그 연결 세대일 때만 바꾼다.
function update(fn: (s: TelegramState) => TelegramState | null, epoch?: number): Promise<TelegramState | null> {
  return serial(async () => {
    const cur = await load();
    if (epoch !== undefined && cur.epoch !== epoch) return null;
    const next = fn(cur);
    if (!next) return null;
    await chrome.storage.local.set({ [STORE_KEY]: next });
    linkedChat = !!next.token && next.chatId !== null;
    askEnabled = next.askApproval;
    return next;
  });
}

// ---- API 호출(토큰을 오류·로그에 남기지 않는다) ----

class TgError extends Error {
  constructor(
    readonly method: string,
    readonly status: number,
    readonly retryAfter = 0,
  ) {
    super(`텔레그램 ${method} 실패(${status || "연결 실패"})`);
    this.name = "TgError";
  }
}

async function tgCall<T>(token: string, method: string, params: Record<string, unknown>, signal?: AbortSignal, limitMs = FETCH_LIMIT_MS): Promise<T> {
  // 이미 멈춘 연결(연결 끊기·토큰 지우기)이면 보내지 않는다.
  if (signal?.aborted) throw new TgError(method, 0);
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), limitMs);
  try {
    let res: Response;
    try {
      res = await fetch(`${API}/bot${token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(params),
        signal: controller.signal,
      });
    } catch {
      throw new TgError(method, 0);
    }
    const body = (await res.json().catch(() => null)) as { ok?: boolean; result?: T; error_code?: number; parameters?: { retry_after?: number } } | null;
    if (!res.ok || !body?.ok) throw new TgError(method, body?.error_code ?? res.status, body?.parameters?.retry_after ?? 0);
    return body.result as T;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

// 평문으로 보낸다(마크다운 해석·링크 미리보기 없음). 429면 한 번 기다려 다시.
async function sendText(s: Pick<TelegramState, "token" | "chatId">, text: string, signal?: AbortSignal): Promise<void> {
  if (!s.token || s.chatId === null) return;
  for (const part of splitMessage(text)) {
    if (signal?.aborted) return;
    const params = { chat_id: s.chatId, text: part, link_preview_options: { is_disabled: true } };
    try {
      await tgCall(s.token, "sendMessage", params, signal);
    } catch (err) {
      if (err instanceof TgError && err.status === 429 && err.retryAfter > 0 && err.retryAfter <= 30) {
        await new Promise((r) => setTimeout(r, err.retryAfter * 1000));
        if (signal?.aborted) return;
        await tgCall(s.token, "sendMessage", params, signal);
      } else throw err;
    }
  }
}

// 자동 로그인 값을 가린 뒤 보낸다. 가림 목록을 못 읽으면 내용을 보내지 않는다.
async function sendMasked(s: Pick<TelegramState, "token" | "chatId">, text: string, signal?: AbortSignal): Promise<void> {
  let safe: string;
  try {
    safe = (await maskStringForModel(text)).text;
  } catch {
    safe = MASK_FAILED_TEXT;
  }
  if (signal?.aborted) return;
  await sendText(s, safe, signal);
}

// ---- 연결 관리(설정 화면) ----

export interface TelegramStatus {
  hasToken: boolean;
  botName: string;
  connected: boolean;
  chatLabel: string;
  pairingCode: string | null;
  pairingExpiresAt: number | null;
  status: TelegramState["status"];
  notifyRepeat: boolean;
  notifyRepeatSummary: boolean;
  askApproval: boolean;
  recent: TelegramRecent[];
}

function statusOf(s: TelegramState): TelegramStatus {
  const pairing = s.pairing && Date.now() <= s.pairing.expiresAt ? s.pairing : null;
  return {
    hasToken: !!s.token,
    botName: s.botName,
    connected: s.chatId !== null,
    chatLabel: s.chatLabel,
    pairingCode: pairing?.code ?? null,
    pairingExpiresAt: pairing?.expiresAt ?? null,
    status: s.status,
    notifyRepeat: s.notifyRepeat,
    notifyRepeatSummary: s.notifyRepeatSummary,
    askApproval: s.askApproval,
    recent: s.recent,
  };
}

export async function telegramStatus(): Promise<TelegramStatus> {
  await recovered;
  const s = await load();
  // 확인 코드를 기다리는 동안 설정 화면이 상태를 물으면 한 번 받아 본다(알람을 기다리지 않고 연결이 빨리 끝나게).
  if (s.pairing && s.chatId === null) await receive(0);
  return statusOf(await load());
}

// 토큰을 확인(getMe)하고 저장한다. 다른 토큰이면 연결·기록을 모두 새로 시작한다.
export async function telegramSaveToken(raw: string): Promise<TelegramStatus> {
  await recovered;
  const token = raw.trim();
  if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(token)) throw new Error("봇 토큰 모양이 아닙니다. BotFather가 준 토큰(숫자:글자)을 그대로 붙여 넣으세요.");
  let me: { username?: string; first_name?: string };
  try {
    me = await tgCall(token, "getMe", {});
  } catch (err) {
    throw new Error(err instanceof TgError && err.status === 401 ? "텔레그램이 이 토큰을 받지 않았습니다. 토큰을 다시 확인하세요." : "텔레그램에 연결하지 못했습니다. 인터넷 연결을 확인하세요.");
  }
  endSession("토큰을 바꿈");
  const s = await update((cur) => ({ ...EMPTY, epoch: cur.epoch + 1, token, botName: me.username ? `@${me.username}` : (me.first_name ?? "봇"), notifyRepeat: cur.notifyRepeat, notifyRepeatSummary: cur.notifyRepeatSummary, askApproval: cur.askApproval }));
  debugLog("telegram:token", s?.botName ?? "");
  return statusOf(s ?? (await load()));
}

// 확인 코드를 만든다. 이 코드를 봇과의 개인 대화에 보내면 그 대화가 허용 대상이 된다.
export async function telegramStartPairing(): Promise<TelegramStatus> {
  await recovered;
  const s = await update((cur) => {
    if (!cur.token) return null;
    return { ...cur, pairing: newPairing(Date.now(), secureRandom), status: "idle", failures: 0 };
  });
  if (!s) throw new Error("먼저 봇 토큰을 저장하세요.");
  await ensureAlarm();
  void receive(0);
  return statusOf(s);
}

export async function telegramDisconnect(): Promise<TelegramStatus> {
  await recovered;
  endSession("연결 끊기");
  const s = await update((cur) => ({ ...cur, epoch: cur.epoch + 1, chatId: null, chatLabel: "", connectedAt: 0, pairing: null, status: "idle", failures: 0 }));
  await chrome.alarms.clear(ALARM).catch(() => false);
  return statusOf(s ?? (await load()));
}

export async function telegramClear(): Promise<TelegramStatus> {
  await recovered;
  endSession("토큰 지우기");
  const s = await update((cur) => ({ ...EMPTY, epoch: cur.epoch + 1 }));
  await chrome.alarms.clear(ALARM).catch(() => false);
  return statusOf(s ?? (await load()));
}

export async function telegramSetNotify(on: boolean): Promise<TelegramStatus> {
  await recovered;
  const s = await update((cur) => ({ ...cur, notifyRepeat: on }));
  return statusOf(s ?? (await load()));
}

export async function telegramSetNotifySummary(on: boolean): Promise<TelegramStatus> {
  await recovered;
  const s = await update((cur) => ({ ...cur, notifyRepeatSummary: on }));
  return statusOf(s ?? (await load()));
}

export async function telegramSetAskApproval(on: boolean): Promise<TelegramStatus> {
  await recovered;
  const s = await update((cur) => ({ ...cur, askApproval: on }));
  askEnabled = on;
  // 끄면 기다리는 질문을 거두고(물을 수 없는 것으로 — 사용자 거절이 아님) 맡긴 작업도 거둔다(다시 켜도 그 요청의 승인이 되살아나지 않게).
  if (!on) {
    if (pendingAsk) settleAsk(pendingAsk, "unavailable", "withdrawn");
    runner.withdrawTask();
  }
  return statusOf(s ?? (await load()));
}

function secureRandom(): number {
  const a = new Uint32Array(1);
  crypto.getRandomValues(a);
  return a[0] / 2 ** 32;
}

// ---- 받기 ----

type PollResult = "ok" | "error" | "stopped";
let receiving: Promise<PollResult> | null = null;
let pollAbort: AbortController | null = null;

// 수신 루프는 하나만: 이미 받는 중이면 그 결과를 기다린다.
function receive(timeoutS: number): Promise<PollResult> {
  if (!receiving) {
    receiving = pollOnce(timeoutS).finally(() => {
      receiving = null;
    });
  }
  return receiving;
}

async function pollOnce(timeoutS: number): Promise<PollResult> {
  const s = await load();
  if (!s.token || s.status !== "idle" || (s.chatId === null && !s.pairing)) return "stopped";
  const epoch = s.epoch;
  // 이 받기가 속한 연결. 그 뒤 연결을 끊거나 토큰을 바꾸면 이 받기에서 나온 요청은 실행하지 않는다.
  const conn = connAbort.signal;
  pollAbort = new AbortController();
  let updates: Array<{ update_id: number }>;
  try {
    // 전체 요청을 25초 안에 끝낸다(서비스 워커는 fetch 응답을 30초 넘게 기다리면 내려갈 수 있다). 대기는 그보다 짧게.
    updates = await tgCall(s.token, "getUpdates", { offset: s.offset, timeout: Math.min(timeoutS, 20), allowed_updates: ["message", "callback_query"] }, pollAbort.signal);
  } catch (err) {
    if (pollAbort.signal.aborted) return "stopped";
    const status = err instanceof TgError ? err.status : 0;
    // 401: 토큰 무효, 409: 다른 곳(웹훅·다른 폴러)이 같은 봇을 쓴다. 알람이 다시 켜지 않는다.
    const stop = status === 401 ? "stopped_auth" : status === 409 ? "stopped_conflict" : null;
    const saved = await update((cur) => ({ ...cur, status: stop ?? cur.status, failures: stop ? cur.failures : cur.failures + 1 }), epoch);
    // 지금 연결 세대에서 수신 중지가 확정됐으면 대화용 참조를 놓는다(대화는 버리지 않는다 — #307). 받지 못하니 이어질 요청도 없다.
    if (stop && saved) runner.releaseIdleHold("수신 중지");
    debugLog("telegram:poll_error", String(status), "warn");
    return stop ? "stopped" : "error";
  } finally {
    pollAbort = null;
  }
  if (s.failures) await update((cur) => ({ ...cur, failures: 0 }), epoch);
  for (const u of [...updates].sort((a, b) => a.update_id - b.update_id)) {
    // 처리하기 전에 다음 offset을 저장한다(같은 메시지를 두 번 실행하지 않는다 — 저장하지 못하면 실행하지 않는다).
    const saved = await update((cur) => (u.update_id < cur.offset ? null : { ...cur, offset: u.update_id + 1 }), epoch).catch(() => null);
    if (!saved) continue;
    if (conn.aborted) return "stopped";
    await handleUpdate(saved, u, conn);
  }
  return "ok";
}

async function handleUpdate(s: TelegramState, u: unknown, conn: AbortSignal): Promise<void> {
  const a = parseUpdate(u, s.chatId);
  const now = Date.now();
  switch (a.kind) {
    case "ignore":
      return;
    case "callback":
      onAskCallback(s, a.queryId, a.data, now);
      return;
    case "pair": {
      const r = checkPairing(s.pairing, a.code, now);
      if (!r.ok) {
        await update((cur) => ({ ...cur, pairing: r.next }), s.epoch);
        return;
      }
      if (now - a.at > 10 * 60_000) return;
      const next = await update((cur) => (cur.chatId !== null ? null : { ...cur, chatId: a.chatId, chatLabel: a.label, connectedAt: now, pairing: null }), s.epoch);
      if (!next) return;
      debugLog("telegram:paired");
      await ensureAlarm();
      await sendText(next, "간편 브라우저 도우미와 연결되었습니다. 할 일을 보내면 브라우저에서 처리하고 답을 보냅니다. /help로 사용법을 볼 수 있습니다.", conn).catch(() => {});
      return;
    }
    case "command":
      if (staleMessage(a.at, s.connectedAt, now)) return;
      if (a.command === "help") await sendText(s, HELP, conn).catch(() => {});
      else if (a.command === "stop") await sendText(s, stopRun() ? "멈췄습니다." : "진행 중인 요청이 없습니다.", conn).catch(() => {});
      else {
        stopRun();
        runner.drop();
        await sendText(s, "새 대화를 시작합니다.", conn).catch(() => {});
      }
      return;
    case "text":
      if (staleMessage(a.at, s.connectedAt, now)) {
        await sendText(s, "오래된 요청이라 실행하지 않았습니다. 다시 보내 주세요.", conn).catch(() => {});
        return;
      }
      if (runner.busy || sending > 0) {
        await sendText(s, "앞의 요청을 처리하고 있습니다. /stop으로 멈출 수 있습니다.", conn).catch(() => {});
        return;
      }
      // MCP 요청의 승인 질문을 기다리는 중이면 새 요청을 받지 않는다(질문 칸은 한 번에 하나, #192).
      if (pendingAsk?.delegate) {
        await sendText(s, "다른 요청(MCP)의 승인 질문을 기다리고 있습니다. 그 질문에 답한 뒤 다시 보내 주세요.", conn).catch(() => {});
        return;
      }
      if (conn.aborted) return;
      startRun(s, a.text, conn);
      return;
  }
}

const HELP = [
  "간편 브라우저 도우미 텔레그램 연동",
  "- 할 일을 글로 보내면 브라우저의 새 탭에서 처리하고 최종 답만 보냅니다. 예: \"naver.com에서 오늘 날씨 알려 줘\"",
  "- 이동·클릭·입력처럼 승인이 필요한 일은 요청마다 처음 한 번 [승인][거절] 버튼으로 맡길지 묻고, 맡기면 그 요청이 끝날 때까지 묻지 않고 진행합니다(결제·삭제도 묻지 않음, 10분 안에 누르지 않으면 하지 않음).",
  "- 설정에서 버튼으로 묻기를 끄면 승인이 필요한 일은 원격에서 하지 않습니다. 자동 로그인·저장한 링크 열기·반복 작업 등록·텔레그램으로 보내기는 원격에서 하지 않습니다(패널에서 요청하세요).",
  "- /stop: 진행 중인 요청 멈추기, /new: 새 대화",
  "- 브라우저가 켜져 있어야 하고, 받는 데 최대 1분쯤 걸립니다.",
].join("\n");

// ---- 실행 ----

// holdWhileIdle(#307): 받아들인 마지막 요청 뒤 1시간(대화가 이어지는 동안) 서비스 워커를 붙잡는다 — 패널이 숨겨져 다른 이벤트가
// 없어도 대화(메모리)가 유휴 종료로 사라지지 않게. /new·연결 끊기·토큰 변경·수신 중지면 놓는다.
const runner = new RemoteRunner("telegram", { holdWhileIdle: true });
// 연결 세대마다 하나. 연결 끊기·토큰 바꾸기·지우기에서 끊어, 진행 중인 결과 보내기(가림·나눠 보내기·재시도 포함)를 멈춘다.
let connAbort = new AbortController();
// 답을 보내는 중(가림·나눠 보내기·재시도)인 요청 수. 그동안에는 다음 요청을 받지 않는다(답이 섞이거나 순서가 뒤바뀌지 않게).
let sending = 0;

// 답을 보내는 중인 요청의 중단(실행이 끝나 실행부의 슬롯이 빈 뒤에도 /stop·/new가 보내기를 멈추게).
let sendAbort: AbortController | null = null;

function stopRun(): boolean {
  if (pendingAsk) settleAsk(pendingAsk, "aborted", "withdrawn");
  const stopped = runner.stop();
  if (sendAbort) {
    sendAbort.abort();
    sendAbort = null;
    return true;
  }
  return stopped;
}

// 연결 끊기·토큰 바꾸기: 진행 중인 요청·받기를 멈추고 대화를 버린다.
function endSession(why: string): void {
  if (runner.busy) debugLog("telegram:stop", why);
  if (pendingAsk) settleAsk(pendingAsk, "aborted", "withdrawn");
  pollAbort?.abort();
  connAbort.abort();
  connAbort = new AbortController();
  sendAbort?.abort();
  sendAbort = null;
  runner.drop();
}

function startRun(s: TelegramState, text: string, conn: AbortSignal): void {
  // 요청을 처리하는 동안에는 이어서 받아 /stop을 빨리 처리한다. 받기가 멈췄으면(401·409·연결 끊기) 그만, 실패는 간격을 둔다.
  askEnabled = s.askApproval;
  const run = runner.run(text, (mine) => {
    void (async () => {
      let failures = 0;
      while (mine()) {
        const r = await receive(FAST_POLL_S);
        if (r === "stopped") break;
        failures = r === "error" ? failures + 1 : 0;
        if (failures) await new Promise((res) => setTimeout(res, Math.min(20_000, backoffMs(failures))));
      }
    })();
  }, approverFor(s, conn));
  if (!run) return;
  debugLog("telegram:request", `${text.length}자`);
  // 이 요청의 중단(/stop·새 대화)과 연결 끊기: 실행과 결과 보내기(가림·나눠 보내기·재시도)를 함께 멈춘다.
  const sendCtl = new AbortController();
  sendAbort = sendCtl;
  const out = AbortSignal.any([conn, run.signal, sendCtl.signal]);
  sending++;
  // 답을 보내는 동안(가림·나눠 보내기·429 재시도)에도 서비스 워커를 붙잡아 둔다(#145). 아래 finally에서 놓는다.
  beginKeepalive();
  void (async () => {
    const at = Date.now();
    let status: TelegramRecent["status"] = "failed";
    try {
      const recorded = await update((st) => ({ ...st, recent: [{ at, preview: text.slice(0, 40), status: "running" as const }, ...st.recent].slice(0, RECENT) }), s.epoch);
      // 그 사이 연결이 바뀌었으면(끊기·토큰 바꾸기) 실행하지 않는다.
      if (!recorded || out.aborted) {
        runner.stop();
        await run.end;
        status = "stopped";
        return;
      }
      void tgCall(s.token, "sendChatAction", { chat_id: s.chatId, action: "typing" }, out).catch(() => {});
      run.start();
      const end = await run.end;
      if (end.status === "stopped" || out.aborted) {
        status = "stopped";
        return;
      }
      if (end.status === "failed") {
        debugLog("telegram:run_error", end.error instanceof Error ? end.error.message : String(end.error), "warn");
        await sendText(s, remoteErrorText(undefined), out);
        return;
      }
      if (end.result.outcome === "error") {
        await sendText(s, remoteErrorText(end.result.action), out);
        return;
      }
      await sendMasked(s, end.result.finalText || "끝났습니다(답할 내용이 없습니다).", out);
      // 보낸 뒤에 기록한다(보내다 멈췄으면 멈춤, 보내기가 실패하면 catch에서 실패로 남는다).
      status = out.aborted ? "stopped" : "done";
    } catch (err) {
      debugLog("telegram:send_error", err instanceof Error ? err.message : String(err), "warn");
      // 시작하기 전에 실패했으면(요청 기록 저장 등) 잡아 둔 슬롯을 놓는다.
      runner.stop();
    } finally {
      sending--;
      endKeepalive();
      if (sendAbort === sendCtl) sendAbort = null;
      await update((st) => ({ ...st, recent: st.recent.map((r) => (r.at === at && r.status === "running" ? { ...r, status } : r)) }), s.epoch).catch(() => {});
    }
  })();
}

// ---- 원격 승인 버튼(#185) ----

// 기다리는 질문(한 번에 하나, 메모리). 서비스 워커가 다시 뜨면 사라지고 그 턴도 끝난다 — 그 뒤 온 버튼은 모르는 id라 "끝난 질문".
interface PendingAsk {
  askId: string;
  epoch: number;
  // MCP 작업의 질문을 위임받아 묻는 중인지(#192). 그동안 새 텔레그램 요청은 받지 않는다(질문 칸은 한 번에 하나).
  delegate?: boolean;
  // 절대 만료 시각. 타이머는 깨우기 용도이고 판정은 늘 이 시각으로 한다(절전 뒤 늦은 타이머·버튼).
  expiresAt: number;
  token: string;
  chatId: number;
  // 보낸 질문 메시지 글(남은 시간 안내 포함). 답한 뒤 고칠 때 같은 글에 결과를 붙인다.
  prompt: string;
  messageId: number | null;
  settled: boolean;
  // 확정한 결과의 표시(메시지를 고칠 때 쓴다).
  line: "approved" | "denied" | "expired" | "withdrawn" | null;
  resolve: (r: RemoteAskResult) => void;
  timer: ReturnType<typeof setTimeout> | null;
}
let pendingAsk: PendingAsk | null = null;

// 한 번만 확정한다. 확정을 먼저 하고, 메시지 고치기(버튼 지우기)는 최선 노력(실패해도 확정은 그대로).
function settleAsk(p: PendingAsk, r: RemoteAskResult, line: "approved" | "denied" | "expired" | "withdrawn"): boolean {
  if (p.settled) return false;
  p.settled = true;
  if (p.timer) clearTimeout(p.timer);
  if (pendingAsk === p) pendingAsk = null;
  p.line = line;
  p.resolve(r);
  debugLog("telegram:ask_settled", r);
  closeAskMessage(p);
  return true;
}

// 확정한 질문의 메시지에서 버튼을 지우고 결과를 붙인다(메시지 id를 아직 모르면 보내기가 끝난 뒤 다시 부른다).
function closeAskMessage(p: PendingAsk): void {
  if (p.messageId === null || !p.line) return;
  void tgCall(p.token, "editMessageText", {
    chat_id: p.chatId,
    message_id: p.messageId,
    text: `${p.prompt}\n\n${askResultLine(p.line)}`,
    link_preview_options: { is_disabled: true },
  }).catch(() => {});
}

// ---- MCP 작업의 질문 위임(#192) ----

// 텔레그램이 연결돼 있고 "텔레그램으로 묻기"가 켜져 있으며, 지금 텔레그램 요청이 실행 중이 아니고 열린 질문이 없는지.
// 상태는 저장소를 읽어 확인한다(연결 끊기·토큰 바꾸기를 놓치지 않게).
async function delegateReady(): Promise<TelegramState | null> {
  await recovered;
  // 저장 큐를 거쳐 읽는다 — 연결 끊기·토큰 바꾸기는 새 연결 신호를 만든 같은 순간에 저장을 큐에 넣으므로, 그 뒤에 읽으면
  // 옛 토큰·채팅이 아니라 바뀐 상태를 본다(#192 리뷰).
  const s = await serial(() => load());
  if (!askEnabled || !s.token || s.chatId === null) return null;
  if (runner.busy || sending > 0 || pendingAsk) return null;
  return s;
}

// MCP 작업의 승인 질문을 텔레그램 버튼으로 묻는다. until: MCP 작업 기한에 맞춘 절대 만료 시각. 연결 세대에 묶여(끊기·토큰 바꾸기·묻기 끄기면
// 거둠) 열려 있는 동안 받기를 이어서 돌린다(1분 알람을 기다리지 않게). 등록 직전에 다시 확인하고, 그 사이 다른 질문·요청이 있으면 묻지 않는다.
export async function telegramAskDelegated(q: RemoteQuestion, signal: AbortSignal, until: number): Promise<RemoteAskResult> {
  // 상태를 읽기 전의 연결 세대를 붙잡는다 — 읽는 사이 연결을 끊거나 토큰을 바꾸면(세대가 바뀜) 옛 채팅으로 묻지 않는다(#192 리뷰).
  const conn = connAbort.signal;
  const s = await delegateReady();
  if (!s || conn.aborted || conn !== connAbort.signal) return "unavailable";
  if (signal.aborted) return "aborted";
  // 여기서 등록까지 await가 없다.
  const asking = askByTelegram(s, conn, q, signal, { until, delegate: true });
  // 질문이 열려 있는 동안 받기를 이어서 돌린다.
  void (async () => {
    let failures = 0;
    while (pendingAsk?.delegate && !signal.aborted && !conn.aborted) {
      const r = await receive(FAST_POLL_S);
      if (r === "stopped") break;
      failures = r === "error" ? failures + 1 : 0;
      if (failures) await new Promise((res) => setTimeout(res, Math.min(20_000, backoffMs(failures))));
    }
  })();
  return asking;
}

// 지금 위임 질문을 받을 수 있는지(MCP approver의 canAsk — 동기). 실제 확인은 telegramAskDelegated가 다시 한다.
export function telegramCanDelegate(): boolean {
  return askEnabled && !connAbort.signal.aborted && linkedChat;
}

function approverFor(s: TelegramState, conn: AbortSignal): RemoteApprover {
  return {
    canAsk: () => askEnabled && !conn.aborted && s.chatId !== null,
    ask: (q, signal) => askByTelegram(s, conn, q, signal),
  };
}

async function askByTelegram(
  s: TelegramState,
  conn: AbortSignal,
  q: RemoteQuestion,
  signal: AbortSignal,
  opts: { until?: number; delegate?: boolean } = {},
): Promise<RemoteAskResult> {
  if (signal.aborted || conn.aborted) return "aborted";
  if (!askEnabled || s.chatId === null) return "unavailable";
  const expiresAt = Math.min(Date.now() + TELEGRAM_ASK_TTL_MS, opts.until ?? Infinity);
  if (expiresAt <= Date.now()) return "unavailable";
  // 한 번에 하나(앞 질문이 남았으면 거둔다). 위임 질문은 다른 질문이 있으면 묻지 않는다(부르는 쪽이 이미 확인했지만 한 번 더).
  if (pendingAsk) {
    if (opts.delegate) return "unavailable";
    settleAsk(pendingAsk, "aborted", "withdrawn");
  }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const askId = newAskId(bytes);
  let resolve!: (r: RemoteAskResult) => void;
  const done = new Promise<RemoteAskResult>((r) => (resolve = r));
  // 보내기 전에 대기를 등록한다(버튼이 sendMessage 응답보다 먼저 와도 반영되게).
  const p: PendingAsk = {
    askId,
    epoch: s.epoch,
    ...(opts.delegate ? { delegate: true } : {}),
    expiresAt,
    token: s.token,
    chatId: s.chatId,
    prompt: askMessageText(q.text, expiresAt - Date.now()),
    messageId: null,
    settled: false,
    line: null,
    resolve,
    timer: null,
  };
  pendingAsk = p;
  p.timer = setTimeout(() => settleAsk(p, "expired", "expired"), expiresAt - Date.now());
  const onAbort = () => settleAsk(p, "aborted", "withdrawn");
  signal.addEventListener("abort", onAbort, { once: true });
  conn.addEventListener("abort", onAbort, { once: true });
  try {
    const sent = await tgCall<{ message_id?: number }>(
      s.token,
      "sendMessage",
      {
        chat_id: s.chatId,
        text: p.prompt,
        link_preview_options: { is_disabled: true },
        reply_markup: {
          inline_keyboard: [[
            { text: "승인", callback_data: askCallbackData(askId, true) },
            { text: "거절", callback_data: askCallbackData(askId, false) },
          ]],
        },
      },
      // 턴이 끝나면(/stop 등) 보내기 응답을 기다리지 않는다(실행 슬롯이 바로 비게).
      AbortSignal.any([conn, signal]),
    );
    if (typeof sent?.message_id === "number") {
      p.messageId = sent.message_id;
      // 보내는 사이 이미 확정됐으면(빠른 버튼·중단) 이제 메시지를 고칠 수 있다.
      if (p.settled) closeAskMessage(p);
    }
  } catch (err) {
    debugLog("telegram:ask_send_error", err instanceof TgError ? String(err.status) : "error", "warn");
    settleAsk(p, "unavailable", "withdrawn");
  }
  try {
    return await done;
  } finally {
    signal.removeEventListener("abort", onAbort);
    conn.removeEventListener("abort", onAbort);
  }
}

// 버튼을 눌렀을 때. 지금 기다리는 질문(같은 id·같은 연결 세대·미확정·만료 전)일 때만 반영한다. 그 밖은 승인으로 보지 않고 알리기만.
function onAskCallback(s: TelegramState, queryId: string, data: string, now: number): void {
  const parsed = parseAskCallback(data);
  const p = pendingAsk;
  let reply = "이미 끝난 질문입니다.";
  if (parsed && p && !p.settled && p.askId === parsed.askId && p.epoch === s.epoch) {
    if (now > p.expiresAt) {
      settleAsk(p, "expired", "expired");
      reply = "응답 시간이 지나 하지 않았습니다.";
    } else {
      settleAsk(p, parsed.approve ? "approved" : "denied", parsed.approve ? "approved" : "denied");
      reply = parsed.approve ? "승인했습니다." : "거절했습니다.";
    }
  }
  void tgCall(s.token, "answerCallbackQuery", { callback_query_id: queryId, text: reply }).catch(() => {});
}

// ---- 알람·복구 ----

async function ensureAlarm(): Promise<void> {
  if (!(await chrome.alarms.get(ALARM))) await chrome.alarms.create(ALARM, { periodInMinutes: 1 });
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== ALARM) return;
  void recovered.then(async () => {
    const s = await load();
    if (!s.token || (s.chatId === null && !s.pairing)) {
      await chrome.alarms.clear(ALARM).catch(() => false);
      return;
    }
    // 실패가 이어지면 알람 몇 번을 건너뛴다(1분 단위 백오프).
    if (s.failures > 1 && Math.random() * (backoffMs(s.failures) / 60_000) > 1) return;
    await receive(0);
  });
});

// 서비스 워커가 다시 뜨면: 진행 중이던 요청은 중단된 것으로 기록하고 알린다(자동으로 다시 실행하지 않는다).
const recovered = (async () => {
  try {
    const s = await load();
    // 위임 질문(#192)의 canAsk가 저장된 설정·연결을 따르게.
    askEnabled = s.askApproval;
    linkedChat = !!s.token && s.chatId !== null;
    if (s.recent.some((r) => r.status === "running")) {
      const next = await update((cur) => ({ ...cur, recent: cur.recent.map((r) => (r.status === "running" ? { ...r, status: "interrupted" as const } : r)) }));
      if (next && next.chatId !== null) await sendText(next, "브라우저가 다시 시작되어 진행 중이던 요청이 중단되었습니다. 필요하면 다시 보내 주세요.").catch(() => {});
    }
    if (s.token && (s.chatId !== null || s.pairing)) await ensureAlarm();
  } catch (err) {
    debugLog("telegram:recover", err instanceof Error ? err.message : String(err), "warn");
  }
})();

// 저장 큐를 거쳐 읽는다: 읽기 전에 연결 신호를 붙잡고, 앞선 저장(설정 끄기·연결 끊기·토큰 바꾸기)이 끝난 뒤의 상태와
// 붙잡은 신호가 아직 지금 연결인지를 함께 돌려준다(끊기·토큰 바꾸기는 신호를 바꾼 같은 순간에 저장을 큐에 넣는다).
async function readQueued(): Promise<RepeatNoticeRead<TelegramState>> {
  const conn = connAbort.signal;
  const s = await serial(() => load());
  return { s, conn, alive: !conn.aborted && conn === connAbort.signal };
}

// 조각 하나 보내기(반복 작업 알림·send_to_telegram). 429(기다릴 시간이 짧을 때)면 보내지 않고 기다릴 시간을 돌려줘 부르는 쪽이
// 다시 확인한 뒤 보내게 한다. 그 밖의 실패는 TgError(메서드·상태 코드만)로 던진다. sendText는 그대로 둔다.
async function sendOnePart(s: Pick<TelegramState, "token" | "chatId">, part: string, signal: AbortSignal): Promise<PartSendResult> {
  const params = { chat_id: s.chatId, text: part, link_preview_options: { is_disabled: true } };
  try {
    await tgCall(s.token, "sendMessage", params, signal);
    return "ok";
  } catch (err) {
    if (err instanceof TgError && err.status === 429 && err.retryAfter > 0 && err.retryAfter <= 30) return { retryAfterMs: err.retryAfter * 1000 };
    throw err;
  }
}

// 429 대기. 신호가 끊기면 바로 끝난다.
function waitAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

const maskForSend = async (text: string) => (await maskStringForModel(text)).text;

// 패널 요청 결과를 연결한 채팅으로 보내기(send_to_telegram, #210). 받는 곳은 저장된 chatId뿐이다(매개변수 없음).
// 준비(미리보기)와 실행 모두 저장 큐를 거쳐 읽고 연결 세대·신호를 확인한다(lib/telegram.ts prepareOwnSend·runPreparedSend).
setTelegramSender({
  current: async () => {
    await recovered;
    const r = await readQueued();
    return r.alive && connected(r.s) ? { ok: true, epoch: r.s.epoch, until: null } : { ok: false, why: "not_connected" };
  },
  prepare: async (text) => {
    await recovered;
    return prepareOwnSend({ read: readQueued, mask: maskForSend }, text);
  },
  send: async (p, signal) => {
    await recovered;
    const r = await runPreparedSend({ read: readQueued, mask: maskForSend, send: sendOnePart, wait: waitAbortable }, p, signal);
    debugLog("telegram:own_send", r.ok ? `${r.parts}개` : `${r.why} · ${r.sent}개 감`, r.ok ? "info" : "warn");
    return r;
  },
});

// 반복 작업 알림(설정에서 켰을 때만): 작업 이름을 보내고, "확인 결과 요약도 보내기"를 켰으면 가려 저장한 이유를 붙인다(#209).
// 할 일은 보내지 않는다. 처음과 보내기 직전에 상태를 다시 읽어 그 사이 끈 설정·끊은 연결을 따른다(lib/telegram.ts runRepeatNotice).
onRepeatTriggered(async (t) => {
  await runRepeatNotice<TelegramState>(
    {
      read: readQueued,
      mask: maskForSend,
      // 조각 하나씩, 429면 기다릴 시간을 돌려줘 runRepeatNotice가 다시 확인한 뒤 보내게.
      send: sendOnePart,
      wait: waitAbortable,
    },
    t,
  ).catch(() => {});
});

// 하네스(tests/harness/scenarios/telegram.mjs)가 알람을 기다리지 않고 받기를 부르는 진입점. 서비스 워커 안에서만 보인다.
// idleHold: 대화용 참조의 기한(ms)을 짧게 하거나 끈다(off — 유휴 생존 시나리오의 대조, #307). 새 대화 기준(1시간)은 그대로다.
(globalThis as { __sbpTelegram?: unknown }).__sbpTelegram = {
  poll: () => receive(0),
  idleHold: (t: { ms?: number; off?: boolean }) => Object.assign(idleHoldTuning, t),
};
