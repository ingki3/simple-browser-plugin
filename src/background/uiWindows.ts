// 도우미 팝업 창 등록부(#349). 백그라운드가 chrome.windows.create({type:"popup"})로 만든 창과 그 창이 묶인 일반 브라우저 창을 둔다.
// - 요청·승인은 이 등록부에 있는 팝업 창의 최상위 패널 문서에서만 popup으로 받는다(lib/uiSurface.ts surfaceOf).
// - 서비스 워커가 다시 떠도 창은 남으므로 chrome.storage.session(메모리 전용, 화면·워커만 읽음)에 둔다.
// - 창 위치·크기는 storage.local에 기억하고, 열 때 모니터 작업 영역 안으로 맞춘다(placePopup).
import { parseRect, placePopup, popupOwns, type PopupBinding, type Rect } from "@/lib/uiSurface";
import { debugLog } from "./debug";

const BINDINGS_KEY = "sbp_ui_popups";
export const POPUP_BOUNDS_KEY = "sbp_popup_bounds";
export const PANEL_PATH = "src/sidepanel/index.html";

export function panelUrl(): string {
  return chrome.runtime.getURL(PANEL_PATH);
}

let bindings: PopupBinding[] = [];
// 이 워커가 본 닫힌 창 id(#349 — 팝업을 만드는 사이 묶을 창이 닫히면 등록하지 않는다. 창 id는 다시 쓰이지 않는다).
const closedWindows = new Set<number>();
const listeners = new Set<(change: BindingChange) => void>();

// 등록부가 바뀐 이유(연결 쪽이 화면 상태를 다시 알리고, 묶인 창이 닫혔으면 작업을 멈춘다).
export type BindingChange =
  | { kind: "opened"; binding: PopupBinding }
  | { kind: "popup_closed"; binding: PopupBinding }
  | { kind: "browser_closed"; binding: PopupBinding };

function parseBindings(raw: unknown): PopupBinding[] {
  if (!Array.isArray(raw)) return [];
  const out: PopupBinding[] = [];
  for (const b of raw) {
    if (!b || typeof b !== "object") continue;
    const r = b as Record<string, unknown>;
    if (typeof r.popupWindowId !== "number" || typeof r.browserWindowId !== "number") continue;
    out.push({ popupWindowId: r.popupWindowId, browserWindowId: r.browserWindowId, ...(r.detached === true ? { detached: true } : {}), ...(r.owner === "panel" ? { owner: "panel" as const } : {}) });
  }
  return out;
}

async function load(): Promise<void> {
  try {
    const raw = (await chrome.storage.session.get(BINDINGS_KEY))[BINDINGS_KEY];
    const stored = parseBindings(raw);
    // 워커가 쉬는 사이 닫힌 창은 지운다(onRemoved를 놓쳤을 수 있다).
    const alive: PopupBinding[] = [];
    for (const b of stored) {
      const popupAlive = await chrome.windows.get(b.popupWindowId).then(() => true, () => false);
      if (!popupAlive) continue;
      const browserAlive = b.detached ? false : await chrome.windows.get(b.browserWindowId).then(() => true, () => false);
      alive.push(browserAlive ? { ...b } : { ...b, detached: true });
    }
    // 읽는 사이 새로 만든 창이 있으면 함께 둔다.
    for (const b of bindings) if (!alive.some((a) => a.popupWindowId === b.popupWindowId)) alive.push(b);
    bindings = alive;
    await save();
  } catch (err) {
    console.warn("[uiWindows load]", err);
  }
}

async function save(): Promise<void> {
  try {
    await chrome.storage.session.set({ [BINDINGS_KEY]: bindings });
  } catch (err) {
    console.warn("[uiWindows save]", err);
  }
}

// 등록부를 다 읽었을 때 풀린다. 연결 처리는 이것을 기다린 뒤 화면을 정한다(워커가 다시 뜬 직후 팝업을 놓치지 않게).
export const uiWindowsReady: Promise<void> = load();

export function popupBindings(): readonly PopupBinding[] {
  return bindings;
}

export function bindingOfPopup(popupWindowId: number): PopupBinding | null {
  return bindings.find((b) => b.popupWindowId === popupWindowId) ?? null;
}

// 그 브라우저 창에 묶인(아직 묶음이 살아 있는) 팝업.
export function popupOfBrowser(browserWindowId: number): PopupBinding | null {
  return bindings.find((b) => b.browserWindowId === browserWindowId && !b.detached) ?? null;
}

// 그 창의 대화를 맡은(owner popup) 팝업.
export function owningPopupOf(browserWindowId: number): PopupBinding | null {
  return bindings.find((b) => b.browserWindowId === browserWindowId && popupOwns(b)) ?? null;
}

export function onBindingChange(fn: (change: BindingChange) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function emit(change: BindingChange): void {
  for (const fn of [...listeners]) {
    try {
      fn(change);
    } catch (err) {
      console.warn("[uiWindows listener]", err);
    }
  }
}

async function workAreas(): Promise<Rect[]> {
  const display = (chrome as unknown as { system?: { display?: { getInfo?: () => Promise<Array<{ workArea: Rect }>> } } }).system?.display;
  if (!display?.getInfo) return [];
  try {
    const info = await display.getInfo();
    return info.map((d) => d.workArea).filter((a) => !!a);
  } catch {
    return [];
  }
}

function windowRect(w: chrome.windows.Window): Rect | null {
  return parseRect({ left: w.left, top: w.top, width: w.width, height: w.height });
}

// 같은 창에 대해 동시에 두 번 열지 않게(아이콘 연타·옮기기와 겹침).
const opening = new Map<number, Promise<{ popupWindowId: number; created: boolean }>>();

// 그 브라우저 창의 팝업을 지금 여는 중인지(#349 — 여는 중에는 같은 창의 옮기기를 시작하지 않는다).
export function popupOpening(browserWindowId: number): boolean {
  return opening.has(browserWindowId);
}

// 진행 중인 여는 작업이 모두 끝날 때까지(등록 전에 붙은 팝업 연결이 다시 판정하려고 기다린다, #349 계획 리뷰 P1-2).
export async function pendingPopupOpens(): Promise<void> {
  await Promise.allSettled([...opening.values()]);
}

// 브라우저 창 W에 묶인 팝업 창을 연다. 이미 있으면 그 창에 포커스만 준다(created false).
// W는 일반 창이고 시크릿이 아니어야 한다(시크릿 창은 지원하지 않는다).
// onCreated: 창을 만든 직후, 등록·알림 전에 부른다(옮기기 기록에 창 id를 먼저 두려고). 동시에 들어온 다른 요청의 onCreated는 부르지 않는다.
// opts.decideOwner: 아이콘으로 열 때 그 창의 대화를 패널이 맡는지(true면 owner "panel"). 창을 만들기 전에 묻고,
// opts.panelActiveNow로 등록 직전에 한 번 더 본다(그 사이 패널이 붙었으면 패널이 맡는다). 없으면(⧉ 옮기기) 팝업이 맡는다.
export function openPopupWindow(
  browserWindowId: number,
  onCreated?: (popupWindowId: number) => boolean,
  // initialOwner "panel": ⧉ 옮기기로 여는 팝업 — 새 팝업이 옮겨 받았다고 답할 때까지(setPopupOwner) 패널이 맡는 것으로 적는다
  // (그 사이 워커가 다시 떠 인계 기록을 잃어도 빈 팝업이 대화를 맡지 않게).
  opts: { decideOwner?: () => Promise<boolean>; panelActiveNow?: () => boolean; initialOwner?: "panel" } = {},
): Promise<{ popupWindowId: number; created: boolean }> {
  const inflight = opening.get(browserWindowId);
  // 이미 여는 중이면 그 결과를 함께 쓴다(이 요청이 만든 창은 아니므로 created false로 돌려준다).
  if (inflight) return inflight.then((r) => ({ popupWindowId: r.popupWindowId, created: false }));
  const job = (async () => {
    await uiWindowsReady;
    const existing = popupOfBrowser(browserWindowId);
    if (existing) {
      const alive = await chrome.windows.update(existing.popupWindowId, { focused: true }).then(() => true, () => false);
      if (alive) return { popupWindowId: existing.popupWindowId, created: false };
      // 등록부에 남은 닫힌 창(이벤트를 놓침): 지우고(닫힌 것으로 알린 뒤) 새로 만든다.
      dropBinding(existing.popupWindowId);
      await save();
      emit({ kind: "popup_closed", binding: existing });
    }
    let win: chrome.windows.Window;
    try {
      win = await chrome.windows.get(browserWindowId);
    } catch {
      throw new Error("브라우저 창을 찾을 수 없습니다.");
    }
    if (win.incognito) throw new Error("시크릿 창에서는 쓸 수 없습니다.");
    if (win.type !== "normal") throw new Error("일반 브라우저 창에서만 팝업 창을 열 수 있습니다.");
    const panelOwns = opts.decideOwner ? await opts.decideOwner().catch(() => true) : false;
    const saved = parseRect((await chrome.storage.local.get(POPUP_BOUNDS_KEY))[POPUP_BOUNDS_KEY]);
    const bounds = placePopup(saved, await workAreas(), windowRect(win));
    const created = await chrome.windows.create({ type: "popup", url: panelUrl(), focused: true, ...bounds });
    if (created?.id === undefined) throw new Error("팝업 창을 만들지 못했습니다.");
    const popupId = created.id;
    // 만든 즉시(다른 await 전에) 등록한다 — 그 뒤 팝업이 닫히면 onRemoved가 지운다. 등록 전에 이미 닫혔으면(closedWindows) 등록하지 않는다.
    if (closedWindows.has(popupId)) throw new Error("팝업 창이 닫혔습니다.");
    const owner: "popup" | "panel" = opts.initialOwner === "panel" || panelOwns || (!!opts.panelActiveNow && opts.panelActiveNow()) ? "panel" : "popup";
    const binding: PopupBinding = { popupWindowId: popupId, browserWindowId, ...(owner === "panel" ? { owner } : {}) };
    bindings = [...bindings.filter((b) => b.popupWindowId !== popupId), binding];
    // 만드는 사이 묶을 창이 닫혔으면 만든 창을 닫는다(등록은 onRemoved가 지운다).
    const stillThere = !closedWindows.has(browserWindowId) && (await chrome.windows.get(browserWindowId).then(() => true, () => false));
    const popupThere = !closedWindows.has(popupId) && (await chrome.windows.get(popupId).then(() => true, () => false));
    if (!stillThere || !popupThere || closedWindows.has(browserWindowId) || closedWindows.has(popupId)) {
      dropBinding(popupId);
      await chrome.windows.remove(popupId).catch(() => {});
      await save();
      throw new Error(stillThere ? "팝업 창이 닫혔습니다." : "브라우저 창이 닫혔습니다.");
    }
    let accepted = true;
    try {
      accepted = onCreated ? onCreated(popupId) : true;
    } catch (err) {
      console.warn("[uiWindows onCreated]", err);
      accepted = false;
    }
    if (!accepted) {
      // 요청한 쪽이 이미 그만둠 — 등록·알림 없이 만든 창을 닫는다.
      dropBinding(popupId);
      await chrome.windows.remove(popupId).catch(() => {});
      await save();
      throw new Error("팝업 창 열기를 그만두었습니다.");
    }
    await save();
    debugLog("ui:popup_open", `창 ${popupId} → 브라우저 창 ${browserWindowId}${owner === "panel" ? " · 대화는 패널이 맡음" : ""}`);
    emit({ kind: "opened", binding });
    return { popupWindowId: popupId, created: true };
  })();
  opening.set(browserWindowId, job);
  job.finally(() => opening.delete(browserWindowId)).catch(() => {});
  return job;
}

function dropBinding(popupWindowId: number): void {
  bindings = bindings.filter((b) => b.popupWindowId !== popupWindowId);
}

// 포커스 검사용(#349 불변식): 마지막으로 포커스를 받은 Chrome 창. 그 창이 등록한 팝업이면(묶음이 살아 있을 때만) 묶인 브라우저 창으로
// 바꿔 돌려준다. 다른 경우는 getLastFocused 그대로다(검사를 한꺼번에 풀지 않는다). 못 읽으면 null.
export async function focusedBrowserWindowId(): Promise<number | null> {
  let w: chrome.windows.Window;
  try {
    w = await chrome.windows.getLastFocused();
  } catch {
    return null;
  }
  if (w.id === undefined) return null;
  await uiWindowsReady;
  const b = bindingOfPopup(w.id);
  if (!b) return w.id;
  // 대화를 맡은 팝업일 때만 묶인 창으로 바꾼다(패널이 맡는 창의 팝업은 승인을 받는 화면이 아니다).
  return popupOwns(b) ? b.browserWindowId : null;
}

let boundsTimer: ReturnType<typeof setTimeout> | null = null;

chrome.windows.onBoundsChanged?.addListener(async (w) => {
  // 워커를 깨운 첫 이동도 저장하게 등록부를 읽은 뒤 본다.
  await uiWindowsReady;
  if (w.id === undefined || !bindingOfPopup(w.id)) return;
  const r = windowRect(w);
  if (!r) return;
  if (boundsTimer !== null) clearTimeout(boundsTimer);
  boundsTimer = setTimeout(() => {
    boundsTimer = null;
    chrome.storage.local.set({ [POPUP_BOUNDS_KEY]: r }).catch(() => {});
  }, 500);
});

chrome.windows.onRemoved.addListener((windowId) => {
  closedWindows.add(windowId);
  void (async () => {
    await uiWindowsReady;
    const popup = bindingOfPopup(windowId);
    // 알림(작업 멈춤)은 저장을 기다리기 전에 보낸다(#349 — 저장하는 사이 도구가 실행되지 않게).
    if (popup) {
      bindings = bindings.filter((b) => b.popupWindowId !== windowId);
      debugLog("ui:popup_closed", `창 ${windowId}`);
      emit({ kind: "popup_closed", binding: popup });
    }
    const bound = bindings.filter((b) => b.browserWindowId === windowId && !b.detached);
    if (bound.length) {
      bindings = bindings.map((b) => (b.browserWindowId === windowId ? { ...b, detached: true } : b));
      for (const b of bound) {
        debugLog("ui:browser_closed", `브라우저 창 ${windowId} · 팝업 ${b.popupWindowId}`);
        emit({ kind: "browser_closed", binding: { ...b, detached: true } });
      }
    }
    if (popup || bound.length) await save();
  })();
});

// 옮기기를 넘겨받은 팝업을 그 창의 대화를 맡는 팝업으로 바꾼다(#349 — 새 팝업의 연결이 대화를 넘겨받은 뒤). 알림은 저장보다 먼저.
export function setPopupOwner(popupWindowId: number, owner: "popup" | "panel"): void {
  const b = bindingOfPopup(popupWindowId);
  if (!b || b.detached) return;
  const next: PopupBinding = { popupWindowId: b.popupWindowId, browserWindowId: b.browserWindowId, ...(owner === "panel" ? { owner } : {}) };
  bindings = bindings.map((x) => (x.popupWindowId === popupWindowId ? next : x));
  emit({ kind: "opened", binding: next });
  void save();
}

// 창 id가 등록한 팝업이면 그 팝업이 묶인 브라우저 창으로 바꾼다(묶음이 깨졌으면 오류). 아니면 그대로(#349 — 패널 화면의
// 현재 탭·기억하기·설정 열기·방문 기록 고르기가 팝업 창 자신이 아니라 묶인 창을 보게).
export async function browserWindowFor(windowId: number): Promise<number> {
  await uiWindowsReady;
  const b = bindingOfPopup(windowId);
  if (!b) return windowId;
  if (b.detached) throw new Error("팝업 창이 묶인 브라우저 창이 닫혔습니다.");
  return b.browserWindowId;
}

// 하네스용(기존 __sbpPorts와 같은 방식, 확장 맥락에서만 접근).
(globalThis as { __sbpUi?: unknown }).__sbpUi = {
  bindings: () => bindings.map((b) => ({ ...b })),
  openPopupWindow,
  focusedBrowserWindowId,
};
