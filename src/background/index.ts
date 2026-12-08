import { keepassxcAssociate, keepassxcForget, keepassxcStatus } from "./keepassxc";
import { PORT_NAME, SETTINGS_KEY, type BgToPanel, type PanelToBg, type Settings, type ToolbarOpens } from "@/lib/messages";
import { HandoffBuffer, isPanelUrl, popupOwns, surfaceActive, surfaceBrowserWindow, surfaceKey, surfaceOf, validSnapshot, type Surface, type SurfaceSnapshot } from "@/lib/uiSurface";
import { bindingOfPopup, onBindingChange, openPopupWindow, panelUrl, pendingPopupOpens, popupOpening, setPopupOwner, popupBindings, popupOfBrowser, uiWindowsReady } from "./uiWindows";
import { PARK_TTL_MS, ParkedConversations, prevDisconnectDetail, type PanelClose, type ResumeMissing } from "@/lib/panelLink";
import { normalizeSettings } from "@/lib/settings";
import { ChatAgent } from "./agent/chatAgent";
import { applyLoginSiteOp, applyManualSiteOp, applyRemoteSiteOp, applySettingsPatch, getSettings, invalidateSettingsCache, migrateLoginGrantIds } from "./storage";
import { parseLoginSiteOp, parseManualSiteOp, parseRemoteSiteOp } from "@/lib/settingsOps";
import { openSettings } from "./settingsTab";
import { deletePages, draftLink, listPages, rememberCurrentPage, rememberedFor, savePage, updateLink } from "./savedPagesStore";
import { panelTarget } from "./panelTarget";
import { handleHistoryPickPort, HISTORY_PICK_PORT } from "./historyPickStore";
import { VOICE_PORT, handleVoicePort } from "./voice";
import { addRule, checkSuggestionRun, deleteRule, listRules, updateRule } from "./pageSuggestStore";
import type { ParamChoice } from "@/lib/savedPages";
import { clearActionLog, pruneActionLog, storedCounts } from "./actionLog";
import { deleteRecipes, listRecipes } from "./readRecipes";
import { deletePaths, listPaths } from "./pathRecipes";
import { mergePathSites } from "@/lib/pathRecipe";
import { MAX_RECIPE_DELETE_KEYS } from "@/lib/readRecipe";
import { translateBatch } from "./translator";
import { checkConnection } from "./connectionCheck";
import { friendlyError } from "@/lib/friendlyError";
import { registerDebugSink, debugLog } from "./debug";
import { listLocalModels, setLocalNote } from "@/lib/providers/local";

// 로컬 서버 어댑터의 메모(뺀 선택 필드 등, #193)를 디버그 타임라인으로.
setLocalNote((tag, detail) => debugLog(tag, detail));
import {
  clearRepeatPlan,
  continueRepeatTask,
  deleteRepeatTask,
  makeRepeatPlan,
  listRepeatTasks,
  pauseRepeatTask,
  registerRepeatSink,
  resumeRepeatTask,
  runRepeatNow,
} from "./repeatTasks";
import { mcpRegenerate, mcpSecret, mcpSet, mcpStatus } from "./mcp";
import {
  telegramClear,
  telegramDisconnect,
  telegramSaveToken,
  telegramSetAskApproval,
  telegramSetNotify,
  telegramSetNotifySummary,
  telegramStartPairing,
  telegramStatus,
} from "./telegram";
// 부수 효과 import: kakao.ts가 로드될 때 send_to_kakao의 보내기 함수를 등록한다(setKakaoSender). 설정 메시지 처리가
// auth/settingsMessages.ts로 옮겨 가 이 파일은 kakao.ts의 이름을 쓰지 않지만, 등록이 다른 모듈의 import 사슬에 기대지 않게 여기서 직접 불러온다.
import "./kakao";
import { handleAuthSettingsMessage } from "./auth/settingsMessages";

// 저장소(API 키·텔레그램 봇 토큰 등)는 확장의 화면·서비스 워커만 읽게 한다(content script는 저장소를 쓰지 않는다, #139).
chrome.storage.local.setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" }).catch(() => {});

pruneActionLog();
// 옛 자동 로그인 항목에 승인 식별자(grantId)를 한 번 채운다(#127 — 설정 화면의 빼기·코드 변경이 그 값과 비교한다).
migrateLoginGrantIds().catch((err) => console.warn("[login grantId]", err));
// 하네스용: 워커를 다시 시작하지 않고 이전을 다시 부른다(이미 채운 값은 바꾸지 않는다).
(globalThis as { __sbpSettings?: unknown }).__sbpSettings = { migrateLoginGrantIds };

// 도구 모음 아이콘을 누르면 열 화면(#349). 사이드 패널이면 Chrome이 아이콘에서 바로 연다(openPanelOnActionClick), 팝업 창이면
// action.onClicked에서 팝업을 연다. 캐시는 아이콘을 누른 순간(사용자 동작 안)에 sidePanel.open을 동기로 부르려고 둔다.
let toolbarOpens: ToolbarOpens | null = null;
function applyToolbarOpens(mode: ToolbarOpens): void {
  toolbarOpens = mode;
  chrome.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: mode === "sidepanel" })
    .catch((err) => console.warn("[sidePanel.setPanelBehavior]", err));
}
getSettings()
  .then((s) => applyToolbarOpens(s.toolbarOpens))
  .catch(() => applyToolbarOpens("sidepanel"));
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes[SETTINGS_KEY]) return;
  const next = normalizeSettings(changes[SETTINGS_KEY].newValue as Partial<Settings> | undefined).toolbarOpens;
  if (next !== toolbarOpens) applyToolbarOpens(next);
});

chrome.runtime.onInstalled.addListener(() => {
  getSettings()
    .then((s) => applyToolbarOpens(s.toolbarOpens))
    .catch(() => applyToolbarOpens("sidepanel"));
});

chrome.action.onClicked.addListener((tab) => {
  if (tab.windowId === undefined) return;
  const windowId = tab.windowId;
  // 사이드 패널: 사용자 동작 안에서 바로 연다(설정을 읽느라 기다리면 동작이 풀린다).
  if (toolbarOpens === "sidepanel") {
    chrome.sidePanel.open({ windowId }).catch((err) => console.warn("[sidePanel.open]", err));
    return;
  }
  void (async () => {
    // 이 이벤트가 왔다는 것은 아이콘으로 패널을 바로 열지 않게 해 둔 것(팝업 모드)이다. 캐시가 아직 없으면 설정을 읽어 확인한다.
    const mode = toolbarOpens ?? (await getSettings().then((s) => s.toolbarOpens).catch(() => "sidepanel" as const));
    if (mode === "sidepanel") {
      chrome.sidePanel.open({ windowId }).catch((err) => console.warn("[sidePanel.open]", err));
      return;
    }
    if (tab.incognito) return;
    await openPopupFromAction(windowId).catch((err) => console.warn("[popup open]", err));
  })();
});

// 이 서비스 워커 실행의 식별자(시작마다 새 값)와 시작 시각(#243 진단 — 패널이 앞 연결과 비교해 워커가 다시 떴는지 안다).
const WORKER_RUN = { id: crypto.randomUUID().slice(0, 8), startedAt: Date.now() };
let panelConnectSeq = 0;
// 끊길 때 쉬고 있던 대화(같은 워커 안에서 60초, #243). 같은 패널이 다시 붙어 resume_conversation을 보내면 한 번 꺼내 이어 쓴다.
// 메모리에만 두고 저장하지 않는다. 만료·밀려나면 abort로 정리한다. key: 보관할 때의 화면(#349 — 같은 화면의 연결에서만 다시 잇는다).
const parked = new ParkedConversations<{ agent: ChatAgent; key: string }>((v) => v.agent.abort());
// 백그라운드가 본 마지막 패널 끊김(다음 연결 때 port:prev_disconnect로 남긴다).
let lastPanelClose: PanelClose | null = null;

// 확장 화면(패널)에서 연 연결인지(content script·웹 페이지의 연결은 sender.url이 웹 주소).
function fromExtensionPage(port: chrome.runtime.Port): boolean {
  return port.sender?.id === chrome.runtime.id && !!port.sender?.url?.startsWith(chrome.runtime.getURL(""));
}

// 대화 연결 하나(패널 문서 하나의 포트).
interface PanelLink {
  port: chrome.runtime.Port;
  // 이 연결의 화면 열쇠(같은 화면의 다시 연결·새로고침은 같은 값).
  docKey: () => string;
  close: () => void;
  agent: () => ChatAgent | null;
  // 화면(정해지기 전에는 null).
  surface: () => Surface | null;
  // 이 연결이 지금 대화를 맡는지(#349).
  active: () => boolean;
  // 화면 상태를 패널에 알린다.
  notifySurface: () => void;
  // 그 브라우저 창에 팝업이 생겨 이 연결이 대화를 맡지 않게 됨(쉬던 대화는 멈춘다 — 다시 맡을 때 패널은 새 대화로 시작한다).
  yieldToPopup: () => void;
  // 묶음이 깨짐(팝업 연결만 — 묶인 창 닫힘·작업 탭이 다른 창으로 옮겨짐).
  breakBinding: (title: string, message: string) => void;
  // 옮기다 되돌아옴(#349 — 팝업을 만들지 못함): 대화 객체와 쌓인 출력을 이 연결에 되돌린다.
  restore: (h: Handoff, message: string) => void;
  // 옮기는 중이면 그 인계 기록 id.
  moving: string | null;
  // 새 팝업 창의 연결이 인계를 받는다.
  sendHandoff: (h: Handoff) => boolean;
  takeHandoff: (h: Handoff) => boolean;
}

// 대화를 팝업 창으로 옮기는 중인 기록(#349). 옛 연결에서 떼어 낸 대화 객체를 들고, 새 팝업 창의 첫 연결이 받을 때까지
// 설정 변경·탭 이동·묶인 창 닫힘·기한을 여기서 처리한다(link의 감시에서 빠지지 않게).
interface Handoff {
  id: string;
  agent: ChatAgent | null;
  conversationId: string;
  buffer: HandoffBuffer<BgToPanel>;
  browserWindowId: number;
  from: PanelLink | null;
  snapshot: SurfaceSnapshot | null;
  popupWindowId: number | null;
  state: "await_snapshot" | "opening" | "await_claim";
  // 새 팝업의 연결이 받아 갔다(창 생성 응답보다 먼저 받을 수 있다 — 그때 생성 응답이 실패로 보지 않게).
  claimed: boolean;
  // 옮기기를 시작한 패널 화면(그 패널의 포트가 옮기는 중에 다시 연결해도 끝났다는 알림을 보낸다).
  fromKey: string;
  // 화면 상태와 쌓인 출력을 보낸 새 팝업 연결(그 연결이 반영했다고 답하면 넘긴다)과 그때 보낸 출력 수.
  claimedBy: PanelLink | null;
  sentCount: number;
  // 인계 중에 작업을 멈춘 이유(넘침 등 — 쌓을 수 없어 받을 때 따로 보낸다).
  stopped: { title: string; message: string } | null;
  timer: ReturnType<typeof setTimeout> | null;
}
const HANDOFF_TTL_MS = 20_000;
const handoffs = new Map<string, Handoff>();
const MOVE_OVERFLOW = { title: "작업을 멈췄습니다", message: "팝업 창으로 옮기는 동안 내용이 너무 많아 진행 중이던 작업을 멈췄습니다. 다시 요청해 주세요." };
const BROWSER_CLOSED = { title: "연결된 브라우저 창이 닫혔습니다", message: "이 팝업 창이 묶인 브라우저 창이 닫혀 진행 중이던 작업을 멈췄습니다. 이 창을 닫고 브라우저 창에서 다시 여세요." };
const TAB_MOVED = { title: "작업을 멈췄습니다", message: "작업하던 탭이 다른 창으로 옮겨져 진행 중이던 작업을 멈췄습니다. 팝업 창이 묶인 브라우저 창에서 다시 요청해 주세요." };

// 지금 열린 패널 연결(하네스가 끊김을 만들 때 쓴다). close: onDisconnect와 같은 정리(연결마다 한 번).
const panelLinks = new Set<PanelLink>();
// 팝업 창마다 대화를 맡는 연결 하나(#349 — 먼저 붙은 연결, 끊기면 풀림).
const popupOwners = new Map<number, PanelLink>();
// 일반 창마다 대화를 맡는 패널 하나(#349 — 사이드 패널·탭 패널 중 먼저 붙은 화면). 포트가 아니라 화면(사이드 패널은 창마다 하나,
// 탭 패널은 그 탭)으로 잡아 같은 화면의 다시 연결(#243)·새로고침은 그대로 맡고, 그 화면의 연결이 기한 넘게 없으면 그 창의 다른 패널이
// 맡는다. 다른 패널은 "다른 화면에서 사용 중".
const panelOwnerDoc = new Map<number, string>();
// 맡던 패널 문서의 연결이 끊긴 창 → 그 문서가 다시 연결할 수 있는 기한(그 안에는 다른 패널이 가져가지 않는다).
const panelOwnerGrace = new Map<number, number>();
// 창마다 맡은 패널은 storage.session에도 둔다(#349 — 워커가 다시 떠도 대기하던 다른 패널이 먼저 붙어 가져가지 않게). 다시 뜬 워커는
// 적어 둔 패널에 다시 연결할 기한을 준다.
const PANEL_OWNERS_KEY = "sbp_panel_owners";
const PANEL_OWNER_GRACE_MS = 1_500;
const PANEL_OWNER_RESTART_GRACE_MS = 3_000;
function savePanelOwners(): void {
  chrome.storage.session.set({ [PANEL_OWNERS_KEY]: Object.fromEntries(panelOwnerDoc) }).catch(() => {});
}
const panelOwnersReady: Promise<void> = (async () => {
  try {
    const raw = (await chrome.storage.session.get(PANEL_OWNERS_KEY))[PANEL_OWNERS_KEY] as Record<string, unknown> | undefined;
    const until = Date.now() + PANEL_OWNER_RESTART_GRACE_MS;
    for (const [w, key] of Object.entries(raw ?? {})) {
      const W = Number(w);
      if (!Number.isInteger(W) || typeof key !== "string" || panelOwnerDoc.has(W)) continue;
      panelOwnerDoc.set(W, key);
      panelOwnerGrace.set(W, until);
      setTimeout(() => releasePanelOwner(W, key), PANEL_OWNER_RESTART_GRACE_MS + 100);
    }
  } catch {
    /* 없으면 처음부터 */
  }
})();

function settledPanelLinkOf(windowId: number): PanelLink | undefined {
  return [...panelLinks].find((l) => {
    const s = l.surface();
    return !!s && s.kind !== "popup" && s.windowId === windowId;
  });
}

// 그 창의 패널 소유를 다음 패널(있으면)에 넘긴다.
function releasePanelOwner(windowId: number, docKey: string): void {
  if (panelOwnerDoc.get(windowId) !== docKey) return;
  // 더 늦게 끊긴 기한이 아직 남았으면 그 기한의 타이머가 다시 본다(앞 끊김의 타이머가 새 기한을 끊지 않게).
  if ((panelOwnerGrace.get(windowId) ?? 0) > Date.now()) return;
  // 같은 창에서 그 문서가 다시 연결했으면 그대로(다른 창으로 옮겨 간 같은 문서는 이 창을 맡지 않는다).
  if ([...panelLinks].some((l) => l.docKey() === docKey && l.surface()?.kind !== "popup" && (l.surface() as { windowId: number | null } | null)?.windowId === windowId)) {
    panelOwnerGrace.delete(windowId);
    return;
  }
  panelOwnerGrace.delete(windowId);
  panelOwnerDoc.delete(windowId);
  const next = settledPanelLinkOf(windowId);
  if (next) panelOwnerDoc.set(windowId, next.docKey());
  savePanelOwners();
  for (const l of panelLinks) l.notifySurface();
}



function handoffSink(h: Handoff): { postMessage: (m: BgToPanel) => void } {
  return {
    postMessage: (m) => {
      h.buffer.postMessage(m);
      if (h.buffer.overflow && !h.stopped) {
        h.stopped = MOVE_OVERFLOW;
        // 대화 객체 안에서 불린 것이므로 그 호출이 끝난 뒤에 멈춘다.
        queueMicrotask(() => h.agent?.breakBinding(MOVE_OVERFLOW.title, MOVE_OVERFLOW.message));
      }
    },
  };
}

// 인계를 끝내지 못함. 팝업을 아직 만들지 않았고 넘치지 않았고 옛 연결이 살아 있으면 되돌린다. 아니면 작업을 멈추고(만든 팝업은 닫는다 —
// 그러면 옛 패널이 다시 대화를 맡는다) 옛 패널에 알린다.
function failHandoff(h: Handoff, message: string, opts: { noRestore?: boolean } = {}): void {
  if (!handoffs.has(h.id)) return;
  handoffs.delete(h.id);
  // 옮기기 예약이 풀렸으니 그 창의 다른 연결(옮기는 중에 다시 연결한 패널 등)에 화면 상태를 다시 알린다.
  queueMicrotask(() => {
    for (const l of panelLinks) l.notifySurface();
  });
  if (h.timer !== null) clearTimeout(h.timer);
  debugLog("ui:move_failed", message, "warn");
  const from = h.from;
  if (!opts.noRestore && h.popupWindowId === null && from && !h.buffer.overflow && !h.stopped && panelLinks.has(from)) {
    from.restore(h, message);
    return;
  }
  h.agent?.abort();
  if (h.popupWindowId !== null) chrome.windows.remove(h.popupWindowId).catch(() => {});
  if (from && panelLinks.has(from)) {
    from.moving = null;
    try {
      // 대화 객체를 멈췄으니 옛 패널은 새 대화로 비운다(허락 표시도 지운다).
      from.port.postMessage({ kind: "move_failed", conversationId: h.conversationId, message, lost: true } satisfies BgToPanel);
    } catch {
      /* port closed */
    }
    from.notifySurface();
  }
}

// 옛 패널에 옮기기가 끝났다고 알린다 — 새 팝업의 연결이 대화를 받아 간 뒤에만(그 전에 사이드 패널을 닫으면 실패를 알릴 화면이 없다).
function finishFrom(h: Handoff): void {
  const from = h.from && panelLinks.has(h.from) ? h.from : null;
  // 옮기는 중에 옛 패널의 포트가 다시 연결했으면 같은 화면의 새 연결에 알린다(Chrome 141 이상이면 그 패널이 닫힌다).
  const targets = from
    ? [from]
    : [...panelLinks].filter((l) => {
        const s = l.surface();
        return l.docKey() === h.fromKey && !!s && s.kind !== "popup" && s.windowId === h.browserWindowId;
      });
  for (const t of targets) {
    t.moving = null;
    try {
      t.port.postMessage({ kind: "move_done", conversationId: h.conversationId } satisfies BgToPanel);
    } catch {
      /* port closed */
    }
    t.notifySurface();
  }
}

function handoffForPopup(popupWindowId: number): Handoff | null {
  for (const h of handoffs.values()) if (h.popupWindowId === popupWindowId && h.state === "await_claim") return h;
  return null;
}

// 팝업 창의 소유 연결이 있고 그 창으로 가는 인계가 있으면 넘긴다(창 등록과 첫 연결 중 늦은 쪽이 부른다).
// 새 팝업 연결에 화면 상태와 그때까지 쌓인 출력을 보낸다. 넘기기는 그 연결이 반영했다고 답할 때(handoff_ack, finishClaim)다 —
// 답하기 전에 그 문서가 다시 뜨면 새 연결이 처음부터 다시 받는다. 그때까지 대화 객체의 출력은 계속 버퍼에 쌓인다.
function tryClaim(popupWindowId: number): void {
  const owner = popupOwners.get(popupWindowId);
  const h = handoffForPopup(popupWindowId);
  if (!owner || !h || owner.agent() || h.claimedBy) return;
  if (!owner.sendHandoff(h)) return;
  h.claimedBy = owner;
}

// 새 팝업이 화면 상태를 반영했다고 답함(#349): 그 뒤 쌓인 출력을 보내고 대화 객체를 넘긴 뒤 옛 패널에 끝났다고 알린다.
function finishClaim(owner: PanelLink): void {
  const h = [...handoffs.values()].find((x) => x.claimedBy === owner);
  if (!h) return;
  if (!owner.takeHandoff(h)) {
    // 보내다 끊김 — 그 연결의 정리가 claimedBy를 풀고, 다시 뜬 문서가 처음부터 받는다(기한 안).
    return;
  }
  handoffs.delete(h.id);
  h.claimed = true;
  if (h.timer !== null) clearTimeout(h.timer);
  // 이제 그 창의 대화는 이 팝업이 맡는다(그 전까지 등록부에는 패널이 맡는 것으로 적혀 있었다).
  if (h.popupWindowId !== null) setPopupOwner(h.popupWindowId, "popup");
  finishFrom(h);
  for (const l of panelLinks) l.notifySurface();
}

// 아이콘(팝업 모드, #349 추가 결정): 그 창에 팝업이 있으면 앞으로 가져오고, 없으면 빈 팝업을 연다. 열린 패널의 대화는 옮기지 않는다
// (옮기기는 패널의 ⧉만). 그 창의 대화를 패널이 맡고 있으면 새 팝업은 맡지 않는다(owner "panel" — "다른 화면에서 사용 중").
async function openPopupFromAction(windowId: number): Promise<void> {
  await uiWindowsReady;
  // 이 창의 대화를 옮기는 중이면 그 옮기기가 팝업을 연다.
  if ([...handoffs.values()].some((h) => h.browserWindowId === windowId)) return;
  await openPopupWindow(windowId, undefined, {
    decideOwner: () => panelOwnsWindow(windowId),
    panelActiveNow: () => panelLinkActive(windowId),
  });
}

// 그 창에 대화를 맡은 패널 연결이 지금 있는지(동기).
function panelLinkActive(windowId: number): boolean {
  return [...panelLinks].some((l) => {
    const s = l.surface();
    return !!s && s.kind !== "popup" && s.windowId === windowId && (l.active() || !!l.moving);
  });
}

// 아이콘으로 열 팝업이 그 창의 대화를 맡을지: 그 창에 패널 연결이 있거나 살아 있는 패널 문서가 있으면 패널이 맡는다.
// 패널 문서의 창은 브라우저가 알려 준 값(사이드 패널은 -1일 수 있음)이 없으면 적어 둔 짝으로 찾고, 그래도 모르는 사이드 패널 문서가
// 있으면 패널 쪽으로 둔다(대화를 잃지 않는 쪽).
async function panelOwnsWindow(windowId: number): Promise<boolean> {
  if (panelLinkActive(windowId)) return true;
  const getContexts = (chrome.runtime as unknown as { getContexts?: (f: object) => Promise<Array<{ documentId?: string; documentUrl?: string; windowId: number; contextType: string }>> }).getContexts;
  // 문서 목록을 볼 수 없으면 판단할 수 없다 — 패널 쪽으로 둔다(패널의 대화와 쓰던 글을 지키는 쪽).
  if (!getContexts) return true;
  let ctx: Array<{ documentId?: string; documentUrl?: string; windowId: number; contextType: string }>;
  try {
    ctx = await getContexts({});
  } catch {
    return true;
  }
  const docs = await panelDocuments();
  for (const c of ctx) {
    if (!isPanelUrl(c.documentUrl, panelUrl())) continue;
    if (c.windowId >= 0 && bindingOfPopup(c.windowId)) continue;
    const w = c.windowId >= 0 ? c.windowId : c.documentId ? docs[c.documentId] : undefined;
    if (w === windowId) return true;
    if (w === undefined && c.contextType === "SIDE_PANEL") return true;
  }
  return false;
}

const PANEL_DOCS_KEY = "sbp_panel_docs";
async function panelDocuments(): Promise<Record<string, number>> {
  try {
    const raw = (await chrome.storage.session.get(PANEL_DOCS_KEY))[PANEL_DOCS_KEY];
    return raw && typeof raw === "object" ? (raw as Record<string, number>) : {};
  } catch {
    return {};
  }
}
let panelDocsWrite: Promise<void> = Promise.resolve();
function rememberPanelDocument(documentId: string | undefined, windowId: number): Promise<void> {
  if (!documentId) return Promise.resolve();
  panelDocsWrite = panelDocsWrite.then(async () => {
    const docs = await panelDocuments();
    docs[documentId] = windowId;
    const keys = Object.keys(docs);
    for (const k of keys.slice(0, Math.max(0, keys.length - 50))) delete docs[k];
    await chrome.storage.session.set({ [PANEL_DOCS_KEY]: docs }).catch(() => {});
  });
  return panelDocsWrite;
}

// 등록부가 바뀌면(팝업 생김·닫힘·묶인 창 닫힘) 영향받는 연결을 정리하고 화면 상태를 다시 알린다.
onBindingChange((change) => {
  const b = change.binding;
  if (change.kind === "opened") {
    // 아이콘으로 연 팝업이 패널 소유(owner panel)면 패널은 그대로 맡는다.
    if (popupOwns(b)) for (const l of [...panelLinks]) {
      const s = l.surface();
      if (s && s.kind !== "popup" && s.windowId === b.browserWindowId) l.yieldToPopup();
    }
    tryClaim(b.popupWindowId);
  } else if (change.kind === "popup_closed") {
    // 팝업 창이 없어졌다(닫힘·"탭으로 표시"로 일반 창에 옮겨짐). 그 문서의 연결이 살아 있어도 끊어 작업을 멈춘다(다시 연결하면 화면을 새로 정한다).
    const owner = popupOwners.get(b.popupWindowId);
    popupOwners.delete(b.popupWindowId);
    if (owner) {
      owner.close();
      try {
        owner.port.disconnect();
      } catch {
        /* already closed */
      }
    }
    for (const h of [...handoffs.values()]) if (h.popupWindowId === b.popupWindowId) failHandoff(h, "팝업 창이 닫혔습니다.");
  } else {
    popupOwners.get(b.popupWindowId)?.breakBinding(BROWSER_CLOSED.title, BROWSER_CLOSED.message);
    for (const h of handoffs.values()) {
      if (h.browserWindowId === b.browserWindowId && h.agent && !h.stopped) {
        h.agent.breakBinding(BROWSER_CLOSED.title, BROWSER_CLOSED.message);
      }
    }
  }
  for (const l of panelLinks) l.notifySurface();
});

// 옮기는 중에 묶을 브라우저 창이 닫힘(#349 — 팝업을 아직 등록하기 전이면 등록부 알림이 오지 않는다): 그 옮기기를 바로 멈춘다(되돌리지 않음).
chrome.windows.onRemoved.addListener((windowId) => {
  for (const h of [...handoffs.values()]) {
    if (h.browserWindowId !== windowId) continue;
    h.agent?.breakBinding(BROWSER_CLOSED.title, BROWSER_CLOSED.message);
    failHandoff(h, "브라우저 창이 닫혔습니다.", { noRestore: true });
  }
});

// 작업 탭이 다른 창으로 옮겨짐(#349): 팝업 창의 대화(옮기는 중 포함)가 묶인 창에서 그 탭을 쓰던 중이면 멈춘다.
// 묶인 창의 탭뿐 아니라 따라가던 팝업 창(별도 창)의 탭·번역 중인 탭이 옮겨져도 멈춘다 — 이 대화가 쓰는 탭이 창을 떠난 것이다.
// 번역 중인 탭만 옮겨졌으면 그 탭의 번역만 멈춘다(다른 탭의 작업은 그대로).
chrome.tabs.onDetached.addListener((tabId) => {
  for (const l of panelLinks) {
    if (l.surface()?.kind !== "popup") continue;
    l.agent()?.stopTranslationFor(tabId);
    if (l.agent()?.involvesTab(tabId)) l.breakBinding(TAB_MOVED.title, TAB_MOVED.message);
  }
  for (const h of handoffs.values()) {
    h.agent?.stopTranslationFor(tabId);
    if (h.agent?.involvesTab(tabId)) h.agent.breakBinding(TAB_MOVED.title, TAB_MOVED.message);
  }
});

// 탭으로 연 패널의 탭이 다른 창으로 옮겨지면 그 연결을 끊는다(#349 — 다시 연결하며 화면(창)을 새로 정한다).
chrome.tabs.onAttached.addListener((tabId) => {
  for (const l of [...panelLinks]) {
    // 화면을 정하기 전의 연결도 끊는다(정하는 사이 옮겨지면 옛 창으로 정해지지 않게).
    const s = l.surface();
    if ((s === null || s.kind === "tab") && l.port.sender?.tab?.id === tabId) {
      l.close();
      try {
        l.port.disconnect();
      } catch {
        /* already closed */
      }
    }
  }
});

// 옮기는 중인 대화 객체에도 설정 변경을 알린다(연결의 감시에서 빠져 있으므로).
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes[SETTINGS_KEY] || !handoffs.size) return;
  const next = normalizeSettings(changes[SETTINGS_KEY].newValue as Partial<Settings> | undefined);
  for (const h of handoffs.values()) h.agent?.onSettingsChanged(next);
});

// 사이드 패널 문서의 브라우저 창(브라우저가 준 값). 못 얻으면 null.
async function sidePanelWindow(documentId: string | undefined): Promise<number | null> {
  const getContexts = (chrome.runtime as unknown as { getContexts?: (f: { documentIds?: string[] }) => Promise<Array<{ windowId: number; contextType: string }>> }).getContexts;
  if (!documentId || !getContexts) return null;
  try {
    const [ctx] = await getContexts({ documentIds: [documentId] });
    return ctx && ctx.contextType === "SIDE_PANEL" && typeof ctx.windowId === "number" && ctx.windowId >= 0 ? ctx.windowId : null;
  } catch {
    return null;
  }
}

// 하네스용(기존 __sbpSettings와 같은 방식, 확장 맥락에서만 접근): 백그라운드 쪽에서 패널 연결을 끊는다. 자기 쪽 disconnect()는
// 자기 onDisconnect를 부르지 않으므로 정리(보관 포함)를 먼저 직접 부르고, forget이면 보관함을 비운 뒤 끊는다 — 패널의 재연결은 그
// 뒤에야 일어나므로 "끊김 정리 → 보관함 비우기 → 재연결" 순서가 보장된다.
(globalThis as { __sbpPorts?: unknown }).__sbpPorts = {
  dropPanelPorts(opts: { forget?: boolean } = {}): number {
    const links = [...panelLinks];
    for (const l of links) l.close();
    if (opts.forget) parked.clear();
    for (const l of links) {
      try {
        l.port.disconnect();
      } catch {
        /* already closed */
      }
    }
    return links.length;
  },
  parkedCount: (): number => parked.size,
  // 지금 연결의 대화를 "사용자가 디버깅을 취소함" 상태로(실제 막대 취소는 하네스에서 누를 수 없다) / 그 상태를 읽는다.
  cancelInput(): void {
    for (const l of panelLinks) l.agent()?.markInputCanceledForHarness();
  },
  inputCanceled: (): boolean[] => [...panelLinks].map((l) => l.agent()?.inputCanceled() ?? false),
  // #349: 연결별 화면·맡음 여부, 옮기는 중인 기록 수, 아이콘 동작.
  surfaces: () => [...panelLinks].map((l) => ({ surface: l.surface(), active: l.active(), hasAgent: !!l.agent(), moving: !!l.moving })),
  handoffCount: (): number => handoffs.size,
  openFromAction: (windowId: number) => openPopupFromAction(windowId),
  panelOwnsWindow: (windowId: number) => panelOwnsWindow(windowId),
};

// 대화 동작(화면이 대화를 맡을 때만 받는다, #349).
const CONVERSATION_KINDS = new Set<PanelToBg["kind"]>([
  "user_msg",
  "approve_tool",
  "cancel_tool",
  "revoke_chat_grant",
  "revoke_task",
  "abort_stream",
  "reset_conversation",
  "repeat_continue",
  "suggestion_run",
  "resume_conversation",
  "move_begin",
]);

chrome.runtime.onConnect.addListener((port) => {
  // 방문 기록에서 기억할 페이지 찾기(#175): 이 확장의 화면(설정)에서 연 연결만.
  if (port.name === HISTORY_PICK_PORT) {
    if (port.sender?.id === chrome.runtime.id && port.sender.url?.startsWith(chrome.runtime.getURL(""))) handleHistoryPickPort(port);
    else port.disconnect();
    return;
  }
  // 음성 입력(#184): 패널에서 연 연결만.
  if (port.name === VOICE_PORT) {
    if (port.sender?.id === chrome.runtime.id && port.sender.url?.startsWith(chrome.runtime.getURL(""))) handleVoicePort(port);
    else port.disconnect();
    return;
  }
  if (port.name !== PORT_NAME) return;
  // 대화 연결은 이 확장의 패널 문서(탭·팝업이면 최상위 프레임)만 받는다(#349).
  const sender = port.sender;
  if (sender?.id !== chrome.runtime.id || !isPanelUrl(sender.url, panelUrl()) || (sender.tab && sender.frameId !== 0)) {
    port.disconnect();
    return;
  }

  let agent: ChatAgent | null = null;
  let activeConversationId: string | null = null;
  // 사용자의 대화 동작(요청·중단·새 대화·이어서 진행)마다 올린다. 이어서 진행의 준비를 기다리는 사이 이 값이 바뀌면
  // 그 준비는 버린다(사용자가 연 새 대화를 덮지 않게, #138).
  let actionSeq = 0;
  // 준비 중인 반복 작업 이어서 진행·페이지 제안 실행 수(#349 — 그 사이에는 옮기지 않는다).
  let preparing = 0;
  let disconnected = false;
  // 이 연결의 화면 열쇠(#349 — 창마다 대화를 맡는 패널). 사이드 패널은 창마다 하나라 "sidepanel", 탭 패널은 그 탭.
  const docKey = sender.tab?.id !== undefined ? `tab:${sender.tab.id}` : "sidepanel";
  const connectedAt = Date.now();
  let lastHeartbeatAt: number | null = null;
  // 화면(#349). 정해지기 전에는 대화 동작을 처리하지 않는다(메시지는 순서대로 기다린다).
  let surface: Surface | null = null;
  let helloWindowId: number | null = null;
  let resolveHello: () => void = () => {};
  const helloSeen = new Promise<void>((r) => (resolveHello = r));
  // 마지막으로 알린 화면 상태(같으면 다시 보내지 않는다).
  let lastNotified = "";
  // 화면 판정(소유·인계 받기 포함)이 끝났는지. 끝나기 전에는 화면 상태를 알리지 않는다(#349 — 인계 받을 팝업이 잠깐 "다른 화면"을 받지 않게).
  let surfaceSettled = false;
  registerDebugSink(port);
  registerRepeatSink(port);
  panelConnectSeq += 1;
  debugLog("port:connect", `worker ${WORKER_RUN.id} · 가동 ${Math.round((connectedAt - WORKER_RUN.startedAt) / 1000)}초 · 이 워커의 ${panelConnectSeq}번째 연결`);
  debugLog("port:prev_disconnect", prevDisconnectDetail(lastPanelClose, connectedAt));
  try {
    port.postMessage({ kind: "port_hello", workerRun: WORKER_RUN.id, uptimeMs: connectedAt - WORKER_RUN.startedAt } satisfies BgToPanel);
  } catch {
    /* port closed */
  }

  const post = (m: BgToPanel) => {
    try {
      port.postMessage(m);
    } catch {
      /* port closed */
    }
  };

  const isActive = (): boolean => {
    if (!surface || disconnected || link.moving) return false;
    // 옮겨 받는 중(화면 상태를 보냈고 반영했다는 답을 기다림)이면 아직 맡지 않는다.
    if (surface.kind === "popup")
      return surfaceActive(surface, popupBindings()) && popupOwners.get(surface.popupWindowId) === link && ![...handoffs.values()].some((h) => h.claimedBy === link);
    if (surface.windowId === null) return false;
    // 그 창의 대화를 옮기는 중이면(다른 연결 — 같은 패널이 옮기는 중에 다시 연결한 경우 포함) 맡지 않는다.
    const W = surface.windowId;
    if ([...handoffs.values()].some((h) => h.browserWindowId === W)) return false;
    // 그 창의 대화를 맡은 패널 문서만(같은 창의 다른 패널은 맡지 않는다).
    if (panelOwnerDoc.get(W) !== docKey) return false;
    return surfaceActive(surface, popupBindings());
  };

  const surfaceStateMsg = (): Extract<BgToPanel, { kind: "surface_state" }> | null => {
    if (!surface) return null;
    const active = isActive();
    const role = surface.kind;
    const browserWindowId = surfaceBrowserWindow(surface);
    if (active) return { kind: "surface_state", active: true, role, browserWindowId };
    const reason: "popup_open" | "detached" | "unknown_window" | "other_owner" =
      surface.kind === "popup"
        ? surface.browserWindowId === null || bindingOfPopup(surface.popupWindowId)?.detached
          ? "detached"
          : "other_owner"
        : surface.windowId === null
          ? "unknown_window"
          : surfaceActive(surface, popupBindings()) && panelOwnerDoc.get(surface.windowId) !== docKey && !link.moving
            ? "other_owner"
            : "popup_open";
    return { kind: "surface_state", active: false, role, browserWindowId, reason };
  };

  // 화면을 정한다: 등록부를 읽고(워커 재시작 직후), 팝업 종류 창이 아직 등록 전이면 진행 중인 여는 작업을 기다린 뒤 다시 본다.
  const resolveSurface = async (): Promise<void> => {
    await uiWindowsReady;
    await panelOwnersReady;
    let tabWindowType: string | undefined;
    // 탭은 연결한 뒤 다른 창으로 옮겨졌을 수 있다 — 지금 그 탭의 창으로 본다(#349).
    let tabWindowId = sender.tab?.windowId;
    if (sender.tab?.id !== undefined) tabWindowId = (await chrome.tabs.get(sender.tab.id).catch(() => null))?.windowId ?? tabWindowId;
    if (tabWindowId !== undefined) {
      tabWindowType = (await chrome.windows.get(tabWindowId).catch(() => null))?.type;
      if (tabWindowType !== "normal" && !bindingOfPopup(tabWindowId)) await pendingPopupOpens();
    }
    let windowHint: number | null = null;
    if (!sender.tab) {
      windowHint = await sidePanelWindow((sender as { documentId?: string }).documentId);
      if (windowHint === null) {
        // 브라우저가 창을 알려 주지 못하면 패널이 보낸 자기 창 id(연결의 첫 메시지)를 쓴다.
        await Promise.race([helloSeen, new Promise((r) => setTimeout(r, 2000))]);
        windowHint = helloWindowId;
      }
    }
    if (disconnected) return;
    surface = surfaceOf(
      { tabWindowId, tabWindowType, frameId: sender.frameId, url: sender.url },
      panelUrl(),
      popupBindings(),
      windowHint,
    );
    // 이 창으로 대화를 옮기는 중이고 아직 창을 여는 중이면(인계 기록에 이 창 id가 들어가기 전) 끝날 때까지 기다린다 — 받기 전에 대화를
    // 맡았다고 알리면 새 요청이 옮겨 올 대화를 밀어낸다.
    if (surface.kind === "popup" && surface.browserWindowId !== null) {
      const bw = surface.browserWindowId;
      if ([...handoffs.values()].some((h) => h.browserWindowId === bw && h.state !== "await_claim")) await pendingPopupOpens();
      if (disconnected) return;
    }
    if (surface.kind === "popup" && surface.browserWindowId !== null && !popupOwners.has(surface.popupWindowId)) popupOwners.set(surface.popupWindowId, link);
    debugLog("ui:surface", `${surface.kind}${surface.kind === "popup" ? ` 창 ${surface.popupWindowId} → ${surface.browserWindowId ?? "없음"}` : ` 창 ${surface.windowId ?? "모름"}`}`);
    // 옮겨 받을 대화가 있으면 먼저 넘긴 뒤(handoff_snapshot) 화면 상태를 알린다 — 팝업은 화면 상태를 받을 때까지 동작을 보내지 않는다.
    // 패널 문서와 그 창을 적어 둔다(#349 — 아이콘으로 연 팝업이 그 창의 대화를 패널이 맡는지 볼 때, 워커가 다시 떠도 찾게).
    if (surface.kind !== "popup" && surface.windowId !== null) {
      void rememberPanelDocument((sender as { documentId?: string }).documentId, surface.windowId);
      // 맡은 문서가 없거나 그 문서의 연결이 하나도 없으면(닫혔거나 다시 연결 전) 이 문서가 맡는다.
      // 다만 맡던 문서가 끊긴 지 얼마 안 됐으면(다시 연결할 기한 안) 그 문서만 다시 맡을 수 있다.
      const W = surface.windowId;
      const owner = panelOwnerDoc.get(W);
      const inGrace = (panelOwnerGrace.get(W) ?? 0) > Date.now();
      const ownerConnected = [...panelLinks].some((l) => l !== link && l.docKey() === owner && (l.surface() as { windowId: number | null } | null)?.windowId === W);
      if (!owner || owner === docKey || (!ownerConnected && !inGrace)) {
        panelOwnerDoc.set(W, docKey);
        if (owner === docKey) panelOwnerGrace.delete(W);
        if (owner !== docKey) savePanelOwners();
      }
    }
    if (surface.kind === "popup") tryClaim(surface.popupWindowId);
    surfaceSettled = true;
    link.notifySurface();
  };
  // link를 만든 뒤에 시작한다(아래).
  let surfaceReady: Promise<void> = Promise.resolve();

  const handle = (msg: PanelToBg): void => {
    if (CONVERSATION_KINDS.has(msg.kind) && !isActive()) {
      debugLog("ui:refused", `${msg.kind} · 이 화면은 지금 대화를 맡지 않음`, "warn");
      const why = surface?.kind === "popup" ? "이 팝업 창은 연결된 브라우저 창이 없어 요청을 받지 않습니다. 이 창을 닫고 브라우저 창에서 다시 여세요." : "이 브라우저 창의 대화는 팝업 창에서 하고 있습니다.";
      if (msg.kind === "user_msg" || msg.kind === "repeat_continue") post({ kind: "error", message: why });
      else if (msg.kind === "suggestion_run") post({ kind: "suggestion_failed", runId: String(msg.runId), message: why });
      else if (msg.kind === "move_begin") post({ kind: "move_failed", conversationId: String(msg.conversationId), message: why });
      else if (msg.kind === "resume_conversation") post({ kind: "conversation_resume", conversationId: String(msg.conversationId), gen: Number(msg.gen), resumed: false, reason: "sender" });
      link.notifySurface();
      return;
    }
    // 팝업 창의 요청은 그 팝업이 묶인 브라우저 창에서 한다(#349).
    const boundWindow = surface?.kind === "popup" ? (surface.browserWindowId ?? undefined) : undefined;

    if (msg.kind === "user_msg" || msg.kind === "abort_stream" || msg.kind === "reset_conversation" || msg.kind === "repeat_continue" || msg.kind === "suggestion_run") actionSeq += 1;
    switch (msg.kind) {
      case "user_msg": {
        if (!agent || activeConversationId !== msg.conversationId) {
          agent?.abort();
          agent = new ChatAgent(port);
          activeConversationId = msg.conversationId;
        }
        agent.sendUserTurn(msg.text, boundWindow !== undefined ? { windowId: boundWindow } : {}).catch((err) => {
          console.error("[sendUserTurn]", err);
        });
        return;
      }
      case "approve_tool":
        agent?.approveTool(
          msg.callId,
          msg.allowLinksThisTurn === true,
          Array.isArray(msg.choiceIds) ? msg.choiceIds.filter((x): x is string => typeof x === "string") : undefined,
          msg.allowToolThisChat === true,
          msg.allowUrlsThisChat === true,
          msg.rememberLoginSite === true,
        );
        return;
      case "revoke_chat_grant":
        agent?.revokeChatGrant(String(msg.tool));
        return;
      case "revoke_task":
        agent?.revokeTask();
        return;
      case "cancel_tool":
        agent?.cancelTool(msg.callId);
        return;
      case "abort_stream":
        // 패널의 멈춤: 멈춘 뒤 끝난 카카오 보내기의 결과 줄(이미 간 조각 수)은 패널에 남긴다(#336).
        agent?.stopByUser();
        return;
      case "reset_conversation":
        agent?.abort();
        agent = new ChatAgent(port);
        activeConversationId = msg.conversationId;
        return;
      case "repeat_continue": {
        // 반복 작업의 "이어서 진행"(#138): 백그라운드가 한 번만 진행 상태로 바꾸고, 저장된 작업 내용으로 만든 요청을
        // 새 대화 객체로 그 작업의 탭에서 시작한다(패널이 보낸 글자는 쓰지 않는다).
        const conversationId = String(msg.conversationId);
        const taskId = String(msg.taskId);
        const seq = actionSeq;
        // 기다리는 사이 다른 대화 동작이 있었거나 패널이 닫혔으면 시작하지 않는다(연 탭은 닫고 다시 누를 수 있게 되돌린다, #145).
        preparing += 1;
        continueRepeatTask(taskId, {
          cancelled: () => seq !== actionSeq || disconnected || !isActive(),
          // 팝업 창이면 작업 탭을 묶인 브라우저 창에 열고, 준비가 끝날 때 그 창에 있는지 다시 본다(#349).
          ...(boundWindow !== undefined ? { windowId: boundWindow } : {}),
          handOver: (text, tabId, site) => {
            // 패널에 알리지 못하면 던진다(탭을 닫고 되돌림).
            port.postMessage({ kind: "repeat_started", text });
            agent?.abort();
            agent = new ChatAgent(port);
            activeConversationId = conversationId;
            agent.sendUserTurn(text, { tabId, site, ...(boundWindow !== undefined ? { windowId: boundWindow } : {}) }).catch((err) => console.error("[sendUserTurn]", err));
          },
        })
          .catch((err: unknown) => {
            // 그 사이 사용자가 다른 대화 동작을 했으면 알리지 않는다(새 대화의 화면 상태를 덮지 않게).
            if (seq !== actionSeq || disconnected) return;
            post({ kind: "error", message: `반복 작업을 이어서 진행하지 못했습니다(${err instanceof Error ? err.message : String(err)}).` });
          })
          .finally(() => {
            preparing -= 1;
          });
        return;
      }
      case "suggestion_run": {
        // 페이지 제안 실행(#173): 규칙·탭·문서를 다시 확인한 뒤 저장된 규칙의 요청으로 시작한다(패널이 보낸 글자는 쓰지 않는다).
        // 같은 대화면 대화 객체를 그대로 쓴다(외부 본문 보호 등 대화 상태 유지). 팝업 창이면 창은 묶인 브라우저 창으로 본다(#349).
        const runId = String(msg.runId);
        const conversationId = String(msg.conversationId);
        const seq = actionSeq;
        preparing += 1;
        checkSuggestionRun(boundWindow !== undefined ? { ...msg, windowId: boundWindow } : msg)
          .then(({ rule, tabId, url, documentId }) => {
            if (seq !== actionSeq || disconnected || !isActive()) return;
            try {
              port.postMessage({ kind: "suggestion_started", runId, text: rule.request });
            } catch {
              return;
            }
            if (!agent || activeConversationId !== conversationId) {
              agent?.abort();
              agent = new ChatAgent(port);
              activeConversationId = conversationId;
            }
            agent
              .sendUserTurn(rule.request, { tabId, expect: { tabId, url, documentId }, ...(boundWindow !== undefined ? { windowId: boundWindow } : {}) })
              .catch((err) => console.error("[sendUserTurn]", err));
          })
          .catch((err: unknown) => {
            if (seq !== actionSeq || disconnected) return;
            post({ kind: "suggestion_failed", runId, message: err instanceof Error ? err.message : String(err) });
          })
          .finally(() => {
            preparing -= 1;
          });
        return;
      }
      case "resume_conversation": {
        // 다시 연결한 패널의 앞 대화 이어 쓰기(#243): 확장 화면 연결이고, 이 연결에 아직 대화가 없고, 같은 대화가 같은 화면에서 보관돼 있을 때만.
        const conversationId = String(msg.conversationId);
        const gen = Number(msg.gen);
        const reply = (resumed: boolean, reason?: ResumeMissing) => {
          debugLog(resumed ? "conversation:resumed" : "conversation:not_resumed", reason ?? "");
          post({ kind: "conversation_resume", conversationId, gen, resumed, ...(reason ? { reason } : {}) } satisfies BgToPanel);
        };
        if (!fromExtensionPage(port) || !surface) return reply(false, "sender");
        if (agent) return reply(false, "missing");
        const got = parked.take(conversationId, Date.now());
        if ("value" in got) {
          // 다른 화면이 보관한 대화는 잇지 않는다(#349).
          if (got.value.key !== surfaceKey(surface)) {
            got.value.agent.abort();
            return reply(false, "sender");
          }
          agent = got.value.agent;
          activeConversationId = conversationId;
          agent.attachPort(port);
          return reply(true);
        }
        const busy = lastPanelClose?.conversationId === conversationId && lastPanelClose.busy;
        return reply(false, busy ? "busy" : got.missing);
      }
      case "move_begin": {
        // 대화를 팝업 창으로 옮기기(#349) 1단계: 사이드 패널·탭 패널에서만. 대화 객체의 출력을 버퍼로 돌리고 이 연결에서 뗀다 — 이 뒤로 이 연결의
        // 승인·요청은 받지 않는다(moving). 패널은 move_ready를 받은 뒤의 화면 상태를 보낸다(이 앞의 출력은 이미 패널에 닿았다).
        const conversationId = String(msg.conversationId);
        const W = surface && surface.kind !== "popup" ? surface.windowId : null;
        // 창마다 옮기기는 하나만(이 시점에 예약 — 같은 창의 다른 패널이 겹쳐 옮기지 않게).
        if (W !== null && popupOfBrowser(W)) {
          // 아이콘으로 연 팝업(패널이 대화를 맡음)이 이미 있다 — 그 창으로는 옮기지 않는다(보수적).
          post({ kind: "move_failed", conversationId, message: "이 창에 팝업 창이 이미 열려 있습니다. 팝업 창을 닫은 뒤 다시 눌러 주세요." });
          return;
        }
        if (W === null || popupOpening(W) || [...handoffs.values()].some((x) => x.browserWindowId === W)) {
          post({ kind: "move_failed", conversationId, message: "이 창에서는 팝업 창으로 옮길 수 없습니다." });
          return;
        }
        if (preparing > 0) {
          post({ kind: "move_failed", conversationId, message: "준비 중인 작업(반복 작업 이어서 진행·페이지 제안)이 끝난 뒤 다시 눌러 주세요." });
          return;
        }
        actionSeq += 1;
        let moved = agent;
        if (moved && activeConversationId !== conversationId) {
          // 패널이 새 대화를 열었는데 아직 요청이 없다 — 옛 대화 객체는 버린다.
          moved.abort();
          moved = null;
        }
        const h: Handoff = {
          id: crypto.randomUUID(),
          agent: moved,
          conversationId,
          buffer: new HandoffBuffer<BgToPanel>(),
          browserWindowId: W,
          from: link,
          snapshot: null,
          popupWindowId: null,
          state: "await_snapshot",
          stopped: null,
          timer: null,
          claimed: false,
          claimedBy: null,
          sentCount: 0,
          fromKey: docKey,
        };
        h.timer = setTimeout(() => failHandoff(h, "팝업 창이 제때 열리지 않았습니다."), HANDOFF_TTL_MS);
        handoffs.set(h.id, h);
        moved?.attachPort(handoffSink(h));
        agent = null;
        activeConversationId = null;
        link.moving = h.id;
        debugLog("ui:move_begin", `브라우저 창 ${W}${moved ? ` · 대화 ${moved.idle() ? "쉬는 중" : "진행 중"}` : " · 대화 없음"}`);
        // 대화가 쓰는 탭(턴 탭·따라가는 탭·번역 중인 탭)이 그 창에 있을 때만 옮긴다 — 확인한 뒤에 화면 상태를 받는다(받은 뒤 확인하지 않는다).
        // 확인하는 사이 이 연결은 이미 moving이라 승인·요청을 받지 않고, 탭이 옮겨지면 인계 기록의 감시가 멈춘다.
        void (moved ? moved.turnInWindow(W) : Promise.resolve(true)).then((ok) => {
          if (!handoffs.has(h.id)) return;
          if (!ok) {
            failHandoff(h, "이 대화가 다른 브라우저 창의 탭에서 작업하고 있거나 요청을 막 시작하는 중이라 팝업 창으로 옮기지 않았습니다. 잠시 뒤 다시 눌러 주세요.");
            return;
          }
          moved?.bindTurnTo(W);
          post({ kind: "move_ready", conversationId });
        });
        return;
      }
    }
  };

  // 옮기기 2단계(화면 상태): 옮기는 중인 연결에서만(대화 동작 검사 밖 — 이 연결은 이미 대화를 맡지 않는다).
  const handleSnapshot = (msg: Extract<PanelToBg, { kind: "move_snapshot" }>): void => {
    const h = link.moving ? handoffs.get(link.moving) : undefined;
    if (!h || h.state !== "await_snapshot" || h.conversationId !== String(msg.conversationId)) return;
    const snap = validSnapshot(msg.snapshot, h.conversationId);
    if (!snap) {
      failHandoff(h, "화면 내용이 너무 커서 옮기지 못했습니다.");
      return;
    }
    h.snapshot = snap;
    h.state = "opening";
    // 창을 만든 순간(등록·알림 전에) 인계 기록에 창 id를 둔다 — 새 문서의 첫 연결이 등록 알림보다 먼저 와도 받을 수 있게.
    // 그 사이 끝난 옮기기(기한·실패 — 대화는 이미 옛 패널에 되돌림)면 false로 등록을 거절한다(늦게 뜬 창이 옛 패널을 쉬게 하지 않게).
    const onCreated = (popupWindowId: number): boolean => {
      if (!handoffs.has(h.id)) return false;
      h.popupWindowId = popupWindowId;
      h.state = "await_claim";
      return true;
    };
    openPopupWindow(h.browserWindowId, onCreated, { initialOwner: "panel" })
      .then(({ popupWindowId, created }) => {
        // 창 생성 응답보다 새 팝업의 연결이 먼저 받아 갔다(옛 패널에는 받을 때 알렸다).
        if (h.claimed) return;
        if (!handoffs.has(h.id)) {
          // 그 사이 끝남(기한·실패) — 만든 창은 닫는다.
          if (created) chrome.windows.remove(popupWindowId).catch(() => {});
          return;
        }
        if (!created) {
          failHandoff(h, "이 브라우저 창에는 이미 팝업 창이 있습니다.");
          return;
        }
        // 옛 패널은 새 팝업이 받아 갈 때까지 "옮기는 중"이다(finishFrom).
        tryClaim(popupWindowId);
      })
      .catch((err: unknown) => failHandoff(h, err instanceof Error ? err.message : String(err)));
  };

  // 포트 메시지는 화면이 정해질 때까지만 순서대로 기다린다(대화 처리 자체는 기다리지 않는다 — 승인이 앞 요청 뒤에 막히지 않게).
  let chain: Promise<void> = Promise.resolve();
  port.onMessage.addListener((raw: unknown) => {
    const msg = raw as PanelToBg;
    if (!msg || typeof msg !== "object") return;
    if (msg.kind === "surface_hello") {
      if (helloWindowId === null && typeof msg.windowId === "number" && Number.isInteger(msg.windowId)) helloWindowId = msg.windowId;
      resolveHello();
      return;
    }
    if (msg.kind === "heartbeat") {
      // panel liveness ping — keep the service worker from idling out
      lastHeartbeatAt = Date.now();
      return;
    }
    chain = chain
      .then(() => surfaceReady)
      .then(() => {
        if (disconnected) return;
        if (msg.kind === "move_snapshot") handleSnapshot(msg);
        else if (msg.kind === "handoff_ack") finishClaim(link);
        else handle(msg);
      })
      .catch((err) => console.error("[panel message]", err));
  });

  // 설정이 바뀌면 지금 대화에 알린다(제공자·키·모델이 바뀌면 진행 중인 번역을 멈춘다).
  const onStorage = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
    if (area === "local" && changes[SETTINGS_KEY]) agent?.onSettingsChanged(normalizeSettings(changes[SETTINGS_KEY].newValue as Partial<Settings> | undefined));
  };
  chrome.storage.onChanged.addListener(onStorage);

  // 연결이 끝났을 때의 정리(패널이 끊었거나 백그라운드가 끊음). 연결마다 한 번만.
  // 쉬고 있던 대화는 허용을 넓히는 상태를 지운 뒤 잠깐 보관하고(#243), 진행 중이던 대화는 지금처럼 멈추고 버린다.
  const link: PanelLink = {
    port,
    docKey: () => docKey,
    moving: null,
    agent: () => agent,
    surface: () => surface,
    active: () => isActive(),
    notifySurface: () => {
      // 옮기는 중·옮겨 받는 중에는 알리지 않는다(옛 패널은 옮기는 중 화면, 새 팝업은 연결 중 — 끝나거나 되돌아오면 알린다).
      if (link.moving || !surfaceSettled || [...handoffs.values()].some((h) => h.claimedBy === link)) return;
      const m = surfaceStateMsg();
      if (!m) return;
      const key = JSON.stringify(m);
      if (key === lastNotified) return;
      lastNotified = key;
      post(m);
    },
    yieldToPopup: () => {
      if (link.moving || !agent) return;
      debugLog("ui:yield", `대화 ${agent.idle() ? "쉬는 중" : "진행 중"} · 팝업 창이 맡음`);
      actionSeq += 1;
      agent.abort();
      agent = null;
      activeConversationId = null;
    },
    breakBinding: (title, message) => {
      agent?.breakBinding(title, message);
    },
    restore: (h, message) => {
      link.moving = null;
      // 패널이 "옮기는 중"을 먼저 풀어야 쌓인 출력(저장 카드 등)을 받는다.
      post({ kind: "move_failed", conversationId: h.conversationId, message });
      h.agent?.unbindTurn();
      h.buffer.drainTo((m) => port.postMessage(m));
      agent = h.agent;
      activeConversationId = h.agent ? h.conversationId : null;
      if (h.agent) h.agent.attachPort(port);
      link.notifySurface();
    },
    sendHandoff: (h) => {
      debugLog("ui:move_claim", `팝업 창 ${h.popupWindowId} · 쌓인 출력 ${h.buffer.items.length}개${h.stopped ? " · 멈춤" : ""}`);
      try {
        port.postMessage({ kind: "handoff_snapshot", snapshot: h.snapshot } satisfies BgToPanel);
        // 쌓인 출력은 지우지 않고 보낸다(답이 오기 전에 이 문서가 다시 뜨면 처음부터 다시 보낸다).
        for (const m of h.buffer.items) port.postMessage(m);
        h.sentCount = h.buffer.items.length;
      } catch {
        return false;
      }
      return true;
    },
    takeHandoff: (h) => {
      try {
        for (const m of h.buffer.items.slice(h.sentCount)) port.postMessage(m);
        if (h.stopped) port.postMessage({ kind: "turn_stopped", title: h.stopped.title, message: h.stopped.message } satisfies BgToPanel);
      } catch {
        return false;
      }
      h.buffer.items.length = 0;
      if (h.agent) {
        agent = h.agent;
        activeConversationId = h.conversationId;
        h.agent.attachPort(port);
      }
      debugLog("ui:move_done", `팝업 창 ${h.popupWindowId}`);
      return true;
    },
    close: () => {
      if (disconnected) return;
      disconnected = true;
      panelLinks.delete(link);
      chrome.storage.onChanged.removeListener(onStorage);
      if (surface?.kind === "popup" && popupOwners.get(surface.popupWindowId) === link) popupOwners.delete(surface.popupWindowId);
      // 화면 상태를 보냈지만 반영했다는 답을 받기 전에 끊김: 다시 뜬 문서의 연결이 처음부터 받게 한다.
      for (const h of handoffs.values()) if (h.claimedBy === link) h.claimedBy = null;
      // 맡던 패널 문서의 연결이 끊김: 같은 문서가 다시 연결할 틈(1.5초)을 두고, 그래도 연결이 없으면 그 창의 다른 패널에 넘긴다.
      if (surface && surface.kind !== "popup" && surface.windowId !== null && panelOwnerDoc.get(surface.windowId) === docKey) {
        const W = surface.windowId;
        panelOwnerGrace.set(W, Date.now() + PANEL_OWNER_GRACE_MS);
        setTimeout(() => releasePanelOwner(W, docKey), PANEL_OWNER_GRACE_MS + 100);
      }
      // 옮기는 중에 옛 패널이 닫힘: 화면 상태를 받기 전이면 옮길 것이 없으니 멈춘다. 받은 뒤면 팝업으로 계속 옮긴다.
      if (link.moving) {
        const h = handoffs.get(link.moving);
        if (h) {
          h.from = null;
          if (h.state === "await_snapshot") failHandoff(h, "패널이 닫혔습니다.");
        }
      }
      const now = Date.now();
      const busy = !!agent && !agent.idle();
      let kept = false;
      if (agent && !busy && activeConversationId && surface) {
        agent.suspendForReconnect();
        parked.put(activeConversationId, { agent, key: surfaceKey(surface) }, now);
        kept = true;
        setTimeout(() => parked.expire(Date.now()), PARK_TTL_MS + 1_000);
      } else agent?.abort();
      lastPanelClose = { at: now, connectedMs: now - connectedAt, heartbeatAt: lastHeartbeatAt, conversationId: activeConversationId, busy, parked: kept };
      agent = null;
      activeConversationId = null;
    },
  };
  panelLinks.add(link);
  port.onDisconnect.addListener(() => link.close());
  surfaceReady = resolveSurface().catch((err) => console.warn("[surface]", err));
});

chrome.runtime.onMessage.addListener((msg: unknown, sender, sendResponse) => {
  if (!msg || typeof msg !== "object") return false;
  const m = msg as { kind?: string };

  // 도우미 팝업 창의 묶인 브라우저 창(#349): 보낸 문서가 등록한 팝업 창에 있을 때만 그 창 id, 아니면 null. 등록 전에 붙은
  // 문서는 진행 중인 여는 작업을 기다린 뒤 본다.
  if (m.kind === "ui_surface_info") {
    if (sender.id !== chrome.runtime.id || !isPanelUrl(sender.url, panelUrl())) {
      sendResponse({ ok: false, error: "허용되지 않은 요청" });
      return false;
    }
    void (async () => {
      await uiWindowsReady;
      const wid = sender.tab?.windowId;
      if (wid !== undefined && !bindingOfPopup(wid)) await pendingPopupOpens();
      const b = wid !== undefined && sender.frameId === 0 ? bindingOfPopup(wid) : null;
      sendResponse({ ok: true, data: { browserWindowId: b && !b.detached ? b.browserWindowId : null } });
    })();
    return true;
  }

  // 저장한 페이지: 이 확장의 화면(패널·설정, 탭으로 연 경우 포함)에서만 받는다. content script가 보낸 메시지는
  // 발신 주소가 웹 페이지라 거절된다.
  if (
    m.kind === "save_page" ||
    m.kind === "saved_pages_list" ||
    m.kind === "saved_pages_delete" ||
    m.kind === "saved_link_draft" ||
    m.kind === "saved_link_update" ||
    m.kind === "remember_current_page" ||
    m.kind === "current_tab_info"
  ) {
    if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(""))) {
      sendResponse({ ok: false, error: "허용되지 않은 요청" });
      return false;
    }
    const p = msg as {
      offerId?: unknown;
      name?: unknown;
      purpose?: unknown;
      choices?: unknown;
      hints?: unknown;
      confirmedWarning?: unknown;
      optional?: unknown;
      id?: unknown;
      expectEvictId?: unknown;
      windowId?: unknown;
      tabId?: unknown;
      url?: unknown;
    };
    const job: Promise<unknown> =
      m.kind === "save_page"
        ? savePage({
            offerId: String(p.offerId ?? ""),
            name: String(p.name ?? ""),
            purpose: String(p.purpose ?? ""),
            choices: parseChoices(p.choices),
            hints: parseHints(p.hints),
            // 비워도 되는 자리 이름(문자열 배열만, #저장 링크 선택 자리).
            optional: Array.isArray(p.optional) ? p.optional.filter((k): k is string => typeof k === "string").slice(0, 20) : [],
            confirmedWarning: p.confirmedWarning === true,
            expectEvictId: typeof p.expectEvictId === "string" ? p.expectEvictId : null,
          })
        : m.kind === "remember_current_page"
          ? rememberCurrentPage(p.windowId, { tabId: p.tabId, url: p.url })
          : m.kind === "current_tab_info"
            ? // 패널 버튼 표시용(실행 때 다시 확인한다). 시크릿 창·활성 탭 없음이면 null. remembered: 이미 기억한 페이지(#191).
              panelTarget(p.windowId)
                .then(async (t) => ({ ...t, remembered: t.web ? await rememberedFor(t.url) : null }))
                .catch(() => null)
            : m.kind === "saved_link_draft"
              ? draftLink(String(p.offerId ?? ""))
              : m.kind === "saved_link_update"
                ? updateLink(String(p.id ?? ""), { name: p.name, purpose: p.purpose, hints: p.hints }).then(() => listPages())
                : m.kind === "saved_pages_delete"
                  ? deletePages(typeof p.id === "string" ? p.id : null).then(() => listPages())
                  : listPages();
    job
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err: unknown) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    return true;
  }

  // 페이지 제안 규칙(#173): 이 확장의 화면에서만.
  if (m.kind === "page_suggest_list" || m.kind === "page_suggest_add" || m.kind === "page_suggest_update" || m.kind === "page_suggest_delete") {
    if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(""))) {
      sendResponse({ ok: false, error: "허용되지 않은 요청" });
      return false;
    }
    const p = msg as { id?: unknown; origin?: unknown; path?: unknown; label?: unknown; request?: unknown; enabled?: unknown; expectVersion?: unknown };
    const job =
      m.kind === "page_suggest_add"
        ? addRule(p)
        : m.kind === "page_suggest_update"
          ? updateRule(String(p.id ?? ""), { origin: p.origin, path: p.path, label: p.label, request: p.request, enabled: p.enabled, expectVersion: p.expectVersion })
          : m.kind === "page_suggest_delete"
            ? deleteRule(String(p.id ?? ""))
            : listRules();
    job
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err: unknown) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    return true;
  }

  if (m.kind === "settings_patch") {
    // 이 확장의 화면(패널)에서만 받는다.
    if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(""))) {
      sendResponse({ ok: false, error: "허용되지 않은 요청" });
      return false;
    }
    const patch = (msg as { patch?: unknown }).patch;
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      sendResponse({ ok: false, error: "잘못된 설정" });
      return false;
    }
    applySettingsPatch(patch as Partial<Settings>)
      .then(() => sendResponse({ ok: true }))
      .catch((err: unknown) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    return true;
  }

  // 직접 조작할 사이트·자동 로그인 목록의 항목 하나 바꾸기(#127). 이 확장의 화면에서만 받고, 값은 여기서 다시 검사한다.
  if (m.kind === "manual_site_op" || m.kind === "login_site_op" || m.kind === "remote_site_op") {
    if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(""))) {
      sendResponse({ ok: false, error: "허용되지 않은 요청" });
      return false;
    }
    const raw = (msg as { op?: unknown }).op;
    const job =
      m.kind === "manual_site_op"
        ? (() => {
            const op = parseManualSiteOp(raw);
            return op ? applyManualSiteOp(op) : Promise.reject(new Error("잘못된 사이트"));
          })()
        : m.kind === "remote_site_op"
          ? (() => {
              const op = parseRemoteSiteOp(raw);
              return op ? applyRemoteSiteOp(op) : Promise.reject(new Error("잘못된 사이트"));
            })()
        : (() => {
            const op = parseLoginSiteOp(raw);
            return op ? applyLoginSiteOp(op) : Promise.reject(new Error("잘못된 자동 로그인 항목"));
          })();
    job
      .then(() => sendResponse({ ok: true }))
      .catch((err: unknown) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    return true;
  }

  // 설정 페이지 열기(#127). 이 확장의 화면(패널)에서만 받는다.
  if (m.kind === "open_settings") {
    if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(""))) {
      sendResponse({ ok: false, error: "허용되지 않은 요청" });
      return false;
    }
    const p = msg as { section?: unknown; windowId?: unknown };
    openSettings(p.section, p.windowId)
      .then(() => sendResponse({ ok: true }))
      .catch((err: unknown) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    return true;
  }

  // 설정의 연결 확인(#129). 이 확장의 화면에서만 받는다.
  // 로컬 서버의 모델 목록(#193): 저장한 주소·키로 GET {주소}/models. 이 확장의 화면에서만 받는다.
  if (m.kind === "local_models") {
    if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(""))) {
      sendResponse({ ok: false, error: "허용되지 않은 요청" });
      return false;
    }
    void (async () => {
      const s = await getSettings();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10_000);
      try {
        const ids = await listLocalModels({ apiKey: s.apiKeys.local ?? "", baseUrl: s.localServer.baseUrl }, controller.signal);
        sendResponse({ ok: true, data: ids });
      } catch (err) {
        sendResponse({ ok: false, error: controller.signal.aborted ? "10초 안에 응답이 없습니다." : friendlyError(err).message });
      } finally {
        clearTimeout(timer);
      }
    })();
    return true;
  }

  if (m.kind === "check_connection") {
    if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(""))) {
      sendResponse({ ok: false, error: "허용되지 않은 요청" });
      return false;
    }
    checkConnection()
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err: unknown) => {
        // 원문은 '자세히'로(#132). 키는 checkConnection이 이미 그 호출의 키로 가렸다.
        const f = friendlyError(err, { check: true });
        sendResponse({ ok: false, error: f.message, ...(f.detail ? { detail: f.detail } : {}) });
      });
    return true;
  }

  // 자동 로그인의 KeePassXC 연결(설정 화면). 이 확장의 화면에서만 받는다.
  if (m.kind === "keepassxc_status" || m.kind === "keepassxc_associate" || m.kind === "keepassxc_forget") {
    if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(""))) {
      sendResponse({ ok: false, error: "허용되지 않은 요청" });
      return false;
    }
    const job =
      m.kind === "keepassxc_associate"
        ? keepassxcAssociate()
        : m.kind === "keepassxc_forget"
          ? keepassxcForget().then(() => keepassxcStatus())
          : keepassxcStatus();
    job
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err: unknown) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    return true;
  }

  // 반복 작업 관리(#138, 설정 화면). 이 확장의 화면에서만 받는다.
  if (
    m.kind === "repeat_list" ||
    m.kind === "repeat_pause" ||
    m.kind === "repeat_resume" ||
    m.kind === "repeat_delete" ||
    m.kind === "repeat_run_now" ||
    m.kind === "repeat_clear_plan" ||
    m.kind === "repeat_make_plan"
  ) {
    if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(""))) {
      sendResponse({ ok: false, error: "허용되지 않은 요청" });
      return false;
    }
    const id = String((msg as { id?: unknown }).id ?? "");
    const job =
      m.kind === "repeat_pause"
        ? pauseRepeatTask(id)
        : m.kind === "repeat_resume"
          ? resumeRepeatTask(id)
          : m.kind === "repeat_delete"
            ? deleteRepeatTask(id)
            : m.kind === "repeat_run_now"
              ? runRepeatNow(id)
              : m.kind === "repeat_clear_plan"
                ? clearRepeatPlan(id)
                : m.kind === "repeat_make_plan"
                  ? makeRepeatPlan(id)
                  : listRepeatTasks();
    job
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err: unknown) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    return true;
  }

  // 텔레그램 연동(#139, 설정 화면). 이 확장의 화면에서만 받는다. 토큰은 돌려주지 않는다.
  if (
    m.kind === "telegram_status" ||
    m.kind === "telegram_save_token" ||
    m.kind === "telegram_pair" ||
    m.kind === "telegram_disconnect" ||
    m.kind === "telegram_clear" ||
    m.kind === "telegram_set_notify" ||
    m.kind === "telegram_set_notify_summary" ||
    m.kind === "telegram_set_ask"
  ) {
    if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(""))) {
      sendResponse({ ok: false, error: "허용되지 않은 요청" });
      return false;
    }
    const p = msg as { token?: unknown; on?: unknown };
    const job =
      m.kind === "telegram_save_token"
        ? telegramSaveToken(typeof p.token === "string" ? p.token : "")
        : m.kind === "telegram_pair"
          ? telegramStartPairing()
          : m.kind === "telegram_disconnect"
            ? telegramDisconnect()
            : m.kind === "telegram_clear"
              ? telegramClear()
              : m.kind === "telegram_set_notify"
                ? telegramSetNotify(p.on === true)
                : m.kind === "telegram_set_notify_summary"
                  ? telegramSetNotifySummary(p.on === true)
                  : m.kind === "telegram_set_ask"
                    ? telegramSetAskApproval(p.on === true)
                    : telegramStatus();
    job
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err: unknown) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    return true;
  }

  // 인증 설정 메시지(#319 공용 인증 층 — 카카오톡 나에게 보내기 #310의 kakao_*, Google 연동의 google_*).
  // kakao_*는 설정 페이지에서만 받는다.
  const authHandled = handleAuthSettingsMessage(msg, sender, sendResponse);
  if (authHandled !== undefined) return authHandled;

  // MCP 연동(#140, 설정 화면). 이 확장의 화면에서만 받는다. 비밀은 mcp_secret으로만 돌려준다(다리 설정에 넣어야 한다).
  if (m.kind === "mcp_status" || m.kind === "mcp_secret" || m.kind === "mcp_set" || m.kind === "mcp_regenerate") {
    if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(""))) {
      sendResponse({ ok: false, error: "허용되지 않은 요청" });
      return false;
    }
    const p = msg as { enabled?: unknown; port?: unknown; askApproval?: unknown; askViaTelegram?: unknown };
    const job: Promise<unknown> =
      m.kind === "mcp_secret"
        ? mcpSecret()
        : m.kind === "mcp_regenerate"
          ? mcpRegenerate()
          : m.kind === "mcp_set"
            ? mcpSet({
                ...(typeof p.enabled === "boolean" ? { enabled: p.enabled } : {}),
                ...(typeof p.port === "number" ? { port: p.port } : {}),
                ...(typeof p.askViaTelegram === "boolean" ? { askViaTelegram: p.askViaTelegram } : {}),
                ...(typeof p.askApproval === "boolean" ? { askApproval: p.askApproval } : {}),
              })
            : mcpStatus();
    job
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err: unknown) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    return true;
  }

  if (m.kind === "settings_updated") {
    invalidateSettingsCache();
    sendResponse({ ok: true });
    return true;
  }

  // 동작 기록 개수·지우기와 읽기 레시피·이동 경로 목록·지우기(#297): 이 확장의 화면(설정 탭)에서만 받는다(content script·웹 페이지 발신 거절).
  if (m.kind === "action_log_count" || m.kind === "action_log_clear" || m.kind === "recipes_list" || m.kind === "recipe_delete") {
    if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(""))) {
      sendResponse({ ok: false, error: "허용되지 않은 요청" });
      return false;
    }
    let job: Promise<unknown>;
    if (m.kind === "recipe_delete") {
      const keys = (msg as { keys?: unknown }).keys;
      if (!Array.isArray(keys) || keys.length > MAX_RECIPE_DELETE_KEYS || !keys.every((k) => typeof k === "string" && k.length <= 2000)) {
        sendResponse({ ok: false, error: "잘못된 요청" });
        return false;
      }
      // 읽기 레시피(read:)와 이동 경로(path:) key를 각자 지운다(둘 다 큐에 넣기 전에 동기적으로 삭제 표식을 남긴다).
      const ks = keys as string[];
      job = Promise.all([deleteRecipes(ks), deletePaths(ks)]).then(([recipes, paths]) => ({ recipes, paths }));
    } else if (m.kind === "recipes_list") job = Promise.all([listRecipes(), listPaths()]).then(([r, paths]) => ({ sites: mergePathSites(r.sites, paths) }));
    else if (m.kind === "action_log_clear") job = clearActionLog().then(() => ({ log: 0, recipes: 0, paths: 0 }));
    else job = storedCounts();
    job
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err: unknown) =>
        sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }),
      );
    return true;
  }

  if (m.kind === "translate_text_batch") {
    const payload = msg as { kind: "translate_text_batch"; texts: string[]; targetLang: string; session?: unknown };
    if (!Array.isArray(payload.texts) || typeof payload.targetLang !== "string") {
      sendResponse({ ok: false, error: "invalid payload" });
      return true;
    }
    // 세션 id가 없는 옛 형식(업데이트 직후 열려 있던 옛 content script)은 보내지 않는다(#193 — 대상을 고정할 수 없다).
    translateBatch(payload.texts, payload.targetLang, typeof payload.session === "string" ? payload.session : "")
      .then((translations) => sendResponse({ ok: true, data: translations }))
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        sendResponse({ ok: false, error: message });
      });
    return true; // keep channel open for async response
  }

  return false;
});

// 저장 카드의 쿼리 값 선택(패널에서 온 값이라 형태를 다시 본다).
function parseChoices(raw: unknown): ParamChoice[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((c): ParamChoice => {
    const x = c as { mode?: unknown; slot?: unknown };
    if (x?.mode === "drop") return { mode: "drop" };
    if (x?.mode === "slot") return { mode: "slot", slot: typeof x.slot === "string" ? x.slot : "" };
    return { mode: "keep" };
  });
}

function parseHints(raw: unknown): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  if (!raw || typeof raw !== "object") return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) if (typeof v === "string") out[k] = v;
  return out;
}
