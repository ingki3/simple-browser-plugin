import { browserWindowFor } from "./uiWindows";

// 패널이 붙은 창의 활성 탭(#174·#173). 패널은 자기 창 id(chrome.windows.getCurrent)를 보내고, 백그라운드는 그 창에서만 찾는다
// (마지막으로 포커스된 창이 아니라 버튼을 누른 패널의 창). 시크릿 창이면 쓰지 않는다.

export interface PanelTab {
  tabId: number;
  url: string;
  // http(s) 페이지인지(기억하기·제안 대상).
  web: boolean;
  // 찾은 브라우저 창(팝업 창이면 묶인 창, #349).
  windowId: number;
}

export async function panelTarget(claimed: unknown): Promise<PanelTab> {
  if (typeof claimed !== "number" || !Number.isInteger(claimed)) throw new Error("창을 확인할 수 없습니다.");
  // 도우미 팝업 창이면 그 팝업이 묶인 브라우저 창에서 찾는다(#349).
  const windowId = await browserWindowFor(claimed);
  let win: chrome.windows.Window;
  try {
    win = await chrome.windows.get(windowId);
  } catch {
    throw new Error("창을 찾을 수 없습니다.");
  }
  if (win.incognito) throw new Error("시크릿 창에서는 쓸 수 없습니다.");
  if (win.type !== "normal") throw new Error("일반 브라우저 창이 아닙니다.");
  const [tab] = await chrome.tabs.query({ active: true, windowId });
  if (!tab?.id) throw new Error("이 창의 활성 탭을 찾을 수 없습니다.");
  const url = tab.url ?? "";
  return { tabId: tab.id, url, web: /^https?:\/\//i.test(url), windowId };
}
