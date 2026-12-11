// 이 패널 문서가 어느 화면인지(#349). main.tsx가 렌더 전에 한 번 정한다.
// - sidepanel: 사이드 패널. selfWindowId는 붙은 브라우저 창.
// - tab: 일반 탭에 연 패널(하네스·수동). selfWindowId는 그 탭의 창.
// - popup: 도우미 팝업 창. browserWindowId는 백그라운드가 알려 준 묶인 브라우저 창(없으면 null — 묶인 창이 닫혔거나 등록부에 없음).
// browserWindowId: 이 화면이 보는 브라우저 창(현재 탭 표시·기억하기·설정 열기·방문 기록 고르기). 판정은 백그라운드가 다시 한다.
export interface SurfaceInfo {
  kind: "sidepanel" | "tab" | "popup";
  selfWindowId: number | null;
  browserWindowId: number | null;
}

let info: SurfaceInfo = { kind: "sidepanel", selfWindowId: null, browserWindowId: null };

export function surfaceInfo(): SurfaceInfo {
  return info;
}

// 백그라운드가 알려 준 이 화면의 브라우저 창(#349 — 탭으로 연 패널의 탭을 다른 창으로 옮기면 다시 연결하며 바뀐다). 팝업 창은 묶인 창이
// 바뀌지 않으므로 사이드 패널·탭만 고친다.
const listeners = new Set<() => void>();
export function onSurfaceWindowChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// role: 백그라운드가 본 이 연결의 화면. 팝업 창이 "탭으로 표시"로 일반 창에 옮겨지면 tab으로 바뀐다(그 창을 쓴다).
// 팝업으로 남아 있으면 묶인 창은 바뀌지 않는다.
export function updateSurface(role: "popup" | "sidepanel" | "tab", windowId: number | null): void {
  if (windowId === null) return;
  if (role === "popup") {
    // 처음에 묶인 창(또는 자기가 팝업이라는 것)을 알아내지 못한 팝업(워커가 다시 뜨는 중 조회 실패)은 백그라운드가 확인한 역할과
    // 묶인 창으로 고친다(#349).
    if (info.kind === "popup" && info.browserWindowId === windowId) return;
    info = { kind: "popup", selfWindowId: info.selfWindowId, browserWindowId: windowId };
    for (const fn of [...listeners]) fn();
    return;
  }
  if (info.kind === role && info.browserWindowId === windowId) return;
  info = { kind: role, selfWindowId: windowId, browserWindowId: windowId };
  for (const fn of [...listeners]) fn();
}

export async function resolveSurfaceInfo(): Promise<SurfaceInfo> {
  let win: chrome.windows.Window | null = null;
  try {
    win = await chrome.windows.getCurrent();
  } catch {
    win = null;
  }
  let tab: chrome.tabs.Tab | undefined;
  try {
    tab = await chrome.tabs.getCurrent();
  } catch {
    tab = undefined;
  }
  const selfWindowId = win?.id ?? null;
  if (win?.type === "popup") {
    let browserWindowId: number | null = null;
    try {
      const res = (await chrome.runtime.sendMessage({ kind: "ui_surface_info" })) as { ok?: boolean; data?: { browserWindowId?: unknown } } | undefined;
      const b = res?.ok ? res.data?.browserWindowId : null;
      browserWindowId = typeof b === "number" ? b : null;
    } catch {
      browserWindowId = null;
    }
    info = { kind: "popup", selfWindowId, browserWindowId };
  } else {
    info = { kind: tab ? "tab" : "sidepanel", selfWindowId, browserWindowId: selfWindowId };
  }
  return info;
}
