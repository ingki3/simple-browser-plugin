// 도우미 화면(사이드 패널·팝업 창·탭으로 연 패널)의 순수 계산(#349): 연결이 어느 화면인지, 그 화면이 지금 대화를 맡는지,
// 팝업 창 위치를 화면 안으로 맞추기, 옮기는 동안 대화 객체의 출력을 쌓는 곳, 옮길 화면 상태의 모양 확인.
// npm test(Node 타입 제거 실행)로 시험하므로 다른 모듈을 불러오지 않는다. 판정은 창 id·탭 id·포트 같은 구조로만 한다.

// 백그라운드가 만든 팝업 창과 그 창이 묶인 일반 브라우저 창. detached: 묶인 창이 닫혔다(새 요청을 받지 않는다).
// owner: 그 브라우저 창의 대화를 누가 맡는지(#349 추가 결정). ⧉로 옮겨 연 팝업은 popup(기본). 아이콘으로 연 팝업은 그 창의 대화를
// 패널이 맡고 있으면 panel — 팝업은 "다른 화면에서 사용 중"을 보이고 패널은 그대로 맡는다.
export interface PopupBinding {
  popupWindowId: number;
  browserWindowId: number;
  detached?: boolean;
  owner?: "popup" | "panel";
}

// 팝업이 그 창의 대화를 맡는 묶음인지.
export function popupOwns(b: PopupBinding): boolean {
  return !b.detached && b.owner !== "panel";
}

// 연결을 연 화면.
// - popup: 백그라운드 등록부에 있는 팝업 창의 최상위 패널 문서. browserWindowId가 null이면 묶인 창이 없다(닫힘·등록부에 없음).
// - sidepanel: 사이드 패널(sender.tab 없음). windowId는 패널이 처음 보낸 자기 창 id(모르면 null).
// - tab: 일반 탭에 연 패널 문서(하네스·수동). 대화 규칙은 사이드 패널과 같다.
export type Surface =
  | { kind: "popup"; popupWindowId: number; browserWindowId: number | null }
  | { kind: "sidepanel"; windowId: number | null }
  | { kind: "tab"; windowId: number };

export interface SenderInfo {
  // sender.tab?.windowId (사이드 패널은 없음).
  tabWindowId?: number;
  // sender.tab의 창 종류(popup·normal 등, 모르면 없음).
  tabWindowType?: string;
  frameId?: number;
  url?: string;
}

// 패널 페이지 주소인지(쿼리·해시는 무시). panelUrl은 chrome.runtime.getURL("src/sidepanel/index.html").
export function isPanelUrl(url: string | undefined, panelUrl: string): boolean {
  if (!url) return false;
  const bare = url.split(/[?#]/)[0];
  return bare === panelUrl;
}

// 연결의 화면을 정한다. 팝업으로 인정하는 것은 등록부에 있는 창의 최상위 패널 문서뿐이다.
// 등록부에 없는 팝업 종류 창(또는 등록 창의 하위 프레임·다른 페이지)은 묶인 창이 없는 popup으로 보고 대화 요청을 받지 않는다.
export function surfaceOf(sender: SenderInfo, panelUrl: string, bindings: readonly PopupBinding[], helloWindowId: number | null): Surface {
  if (typeof sender.tabWindowId !== "number") return { kind: "sidepanel", windowId: helloWindowId };
  const wid = sender.tabWindowId;
  const bound = bindings.find((b) => b.popupWindowId === wid);
  if (bound) {
    const top = sender.frameId === 0 && isPanelUrl(sender.url, panelUrl);
    return { kind: "popup", popupWindowId: wid, browserWindowId: top && !bound.detached ? bound.browserWindowId : null };
  }
  if (sender.tabWindowType !== undefined && sender.tabWindowType !== "normal") return { kind: "popup", popupWindowId: wid, browserWindowId: null };
  return { kind: "tab", windowId: wid };
}

// 그 화면이 지금 대화를 맡는지(브라우저 창 하나에 화면 하나). popup은 묶인 창이 살아 있을 때만,
// 사이드 패널·탭은 자기 창에 묶인 팝업 창이 없을 때만. 창을 모르는 사이드 패널은 지금처럼 맡는다.
export function surfaceActive(s: Surface, bindings: readonly PopupBinding[]): boolean {
  if (s.kind === "popup") return s.browserWindowId !== null && bindings.some((b) => b.popupWindowId === s.popupWindowId && popupOwns(b));
  if (s.windowId === null) return true;
  return !bindings.some((b) => b.browserWindowId === s.windowId && popupOwns(b));
}

// 이 화면이 대화를 맡는 브라우저 창(사이드 패널·탭은 자기 창, popup은 묶인 창).
export function surfaceBrowserWindow(s: Surface): number | null {
  return s.kind === "popup" ? s.browserWindowId : s.windowId;
}

// 쉬는 대화 보관(#243)의 화면 열쇠. 같은 열쇠의 연결에서만 다시 잇는다.
export function surfaceKey(s: Surface): string {
  if (s.kind === "popup") return `popup:${s.popupWindowId}`;
  return `${s.kind}:${s.windowId ?? "?"}`;
}

// ── 팝업 창 위치·크기 ──

export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export const POPUP_MIN_WIDTH = 320;
export const POPUP_MIN_HEIGHT = 400;
export const POPUP_DEFAULT_WIDTH = 420;
export const POPUP_DEFAULT_HEIGHT = 720;
// 기억한 위치가 작업 영역과 가로·세로로 이만큼은 겹쳐야 화면 안으로 본다(제목 표시줄을 잡을 수 있게).
export const POPUP_MIN_VISIBLE = 80;

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? Math.round(v) : null;
}

// 저장한 값의 모양 확인(아니면 null).
export function parseRect(raw: unknown): Rect | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const left = num(r.left);
  const top = num(r.top);
  const width = num(r.width);
  const height = num(r.height);
  if (left === null || top === null || width === null || height === null || width <= 0 || height <= 0) return null;
  return { left, top, width, height };
}

function overlap(a: Rect, b: Rect): { x: number; y: number } {
  const x = Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left);
  const y = Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top);
  return { x: Math.max(0, x), y: Math.max(0, y) };
}

function clampInto(r: Rect, area: Rect): Rect {
  const width = Math.max(Math.min(r.width, area.width), Math.min(POPUP_MIN_WIDTH, area.width));
  const height = Math.max(Math.min(r.height, area.height), Math.min(POPUP_MIN_HEIGHT, area.height));
  const left = Math.min(Math.max(r.left, area.left), area.left + area.width - width);
  const top = Math.min(Math.max(r.top, area.top), area.top + area.height - height);
  return { left, top, width, height };
}

// 기억한 위치(saved)를 화면 안으로 맞춘다. workAreas: 모니터들의 작업 영역(모르면 빈 배열), anchor: 묶인 브라우저 창 영역.
// - 기억한 위치가 어느 작업 영역과 충분히 겹치면 그 영역 안으로만 살짝 맞춘다(다른 모니터에 둔 것은 그대로).
// - 겹치지 않으면(화면 밖·뺀 모니터) 묶인 창이 있는 영역(없으면 첫 영역)의 오른쪽 위로 옮긴다.
// - 기억한 값이 없으면 묶인 창의 오른쪽 안쪽에 기본 크기로.
export function placePopup(saved: Rect | null, workAreas: readonly Rect[], anchor: Rect | null): Rect {
  const areas = workAreas.filter((a) => a.width > 0 && a.height > 0);
  const anchorArea =
    (anchor && areas.find((a) => {
      const o = overlap(a, anchor);
      return o.x > 0 && o.y > 0;
    })) ??
    areas[0] ??
    anchor ??
    { left: 0, top: 0, width: 1280, height: 800 };
  if (saved) {
    const width = Math.max(saved.width, POPUP_MIN_WIDTH);
    const height = Math.max(saved.height, POPUP_MIN_HEIGHT);
    const r = { ...saved, width, height };
    const visible = areas.find((a) => {
      const o = overlap(a, r);
      return o.x >= Math.min(POPUP_MIN_VISIBLE, width) && o.y >= Math.min(POPUP_MIN_VISIBLE, height);
    });
    if (visible) return clampInto(r, visible);
    if (!areas.length && anchor) {
      const o = overlap(anchor, r);
      if (o.x >= Math.min(POPUP_MIN_VISIBLE, width) && o.y >= Math.min(POPUP_MIN_VISIBLE, height)) return r;
    }
    return clampInto({ left: anchorArea.left + anchorArea.width - width, top: anchorArea.top, width, height }, anchorArea);
  }
  const base = anchor ?? anchorArea;
  const width = POPUP_DEFAULT_WIDTH;
  const height = Math.min(POPUP_DEFAULT_HEIGHT, base.height);
  return clampInto({ left: base.left + base.width - width - 16, top: base.top + 60, width, height }, anchorArea);
}

// ── 옮기기(인계) ──

// 옮기는 동안 대화 객체가 보내는 메시지를 쌓아 두었다가 새 화면에 순서대로 흘린다.
export const HANDOFF_BUFFER_MAX = 4000;

export class HandoffBuffer<M> {
  readonly items: M[] = [];
  overflow = false;
  private readonly max: number;

  constructor(max = HANDOFF_BUFFER_MAX) {
    this.max = max;
  }

  postMessage(m: M): void {
    if (this.items.length >= this.max) {
      this.overflow = true;
      return;
    }
    this.items.push(m);
  }

  // 쌓인 것을 순서대로 보내고 비운다. send가 던지면 거기서 멈추고 false.
  drainTo(send: (m: M) => void): boolean {
    while (this.items.length) {
      const m = this.items.shift() as M;
      try {
        send(m);
      } catch {
        return false;
      }
    }
    return true;
  }
}

// 옮길 화면 상태(패널의 대화 표시). 백그라운드는 내용을 해석하지 않고 새 화면에 그대로 넘긴다 — 승인·허락 판정에는 쓰지 않는다
// (승인은 백그라운드 대화 객체가 callId로 받는다).
export interface SurfaceSnapshot {
  conversationId: string;
  // 입력창에 쓰던 글(#349 — 보내기 전이면 새 화면의 입력창에 그대로). 모델·로그로 가지 않는다.
  composer: string;
  messages: unknown[];
  streaming: boolean;
  statusText: string | null;
  hopProgress: { used: number; limit: number } | null;
}

export const SNAPSHOT_MAX_BYTES = 8 * 1024 * 1024;
export const SNAPSHOT_MAX_MESSAGES = 5000;

// 모양과 크기 확인. 맞으면 필요한 필드만 담은 새 객체, 아니면 null.
export function validSnapshot(raw: unknown, conversationId: string): SurfaceSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (r.conversationId !== conversationId || typeof conversationId !== "string" || !conversationId) return null;
  if (!Array.isArray(r.messages) || r.messages.length > SNAPSHOT_MAX_MESSAGES) return null;
  if (!r.messages.every((m) => !!m && typeof m === "object" && typeof (m as { type?: unknown }).type === "string" && typeof (m as { id?: unknown }).id === "string")) return null;
  const hp = r.hopProgress as { used?: unknown; limit?: unknown } | null | undefined;
  const hopProgress = hp && typeof hp === "object" && typeof hp.used === "number" && typeof hp.limit === "number" ? { used: hp.used, limit: hp.limit } : null;
  const snap: SurfaceSnapshot = {
    conversationId,
    messages: r.messages,
    streaming: r.streaming === true,
    statusText: typeof r.statusText === "string" ? r.statusText.slice(0, 500) : null,
    hopProgress,
    // 입력창 글은 자르지 않는다(넘치면 아래 전체 크기 확인에서 옮기기를 거절해 원래 패널에 남긴다).
    composer: typeof r.composer === "string" ? r.composer : "",
  };
  let size: number;
  try {
    // UTF-8 바이트로 잰다(한글은 글자당 3바이트).
    size = new TextEncoder().encode(JSON.stringify(snap)).length;
  } catch {
    return null;
  }
  return size <= SNAPSHOT_MAX_BYTES ? snap : null;
}
