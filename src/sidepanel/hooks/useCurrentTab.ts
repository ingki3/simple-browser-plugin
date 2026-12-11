import { useEffect, useRef, useState } from "react";
import { SETTINGS_KEY } from "@/lib/messages";
import { SAVED_PAGES_KEY } from "@/lib/savedPages";
import { onSurfaceWindowChange, surfaceInfo } from "../surface";

export interface CurrentTab {
  windowId: number;
  tabId: number;
  url: string;
  web: boolean;
  // 이미 기억한 페이지면 그 저장 링크(#191, 표시용 — 누르면 백그라운드가 다시 확인한다).
  remembered: { id: string; name: string } | null;
}

// 패널이 붙은 창의 활성 탭(#174·#173). 표시용이며, 이 값으로 하는 동작은 백그라운드가 다시 확인한다.
// 탭 전환·주소 변화·로드 완료·저장 링크나 설정 변경마다 다시 묻고, 겹친 조회는 순번으로 늦은 응답을 버린다. 시크릿 창이면 null.
// loadSeq: 지금 탭이 새로 로드를 시작한 횟수(새로고침 포함, 탭마다 따로) — 페이지 제안을 페이지마다 한 번만 띄우는 데 쓴다.
// 탭을 오가도 그 탭의 값은 그대로라, 닫은 제안이 탭 전환만으로 다시 뜨지 않는다.
export function useCurrentTab(): { tab: CurrentTab | null; loadSeq: number } {
  const [tab, setTab] = useState<CurrentTab | null>(null);
  const [loads, setLoads] = useState<Record<number, number>>({});
  const seq = useRef(0);
  const windowId = useRef<number | null>(null);

  useEffect(() => {
    let alive = true;
    const refresh = async () => {
      const mine = ++seq.current;
      try {
        // 팝업 창이면 묶인 브라우저 창, 아니면 이 패널의 창(#349 — 탭 패널을 다른 창으로 옮기면 백그라운드가 알려 준 새 창).
        const fallback = surfaceInfo().browserWindowId ?? windowId.current ?? (await chrome.windows.getCurrent()).id ?? null;
        // 기다리는 사이 백그라운드가 묶인 창을 알려 왔으면 그 값이 먼저다(늦게 끝난 조회가 덮지 않게).
        windowId.current = surfaceInfo().browserWindowId ?? fallback;
        const wid = windowId.current;
        if (wid === null) throw new Error("no window");
        const res = (await chrome.runtime.sendMessage({ kind: "current_tab_info", windowId: wid })) as
          | { ok: boolean; data?: { tabId: number; url: string; web: boolean; remembered?: { id: string; name: string } | null } | null }
          | undefined;
        if (!alive || mine !== seq.current) return;
        const d = res?.ok ? res.data : null;
        setTab(d ? { windowId: wid, tabId: d.tabId, url: d.url, web: d.web, remembered: d.remembered ?? null } : null);
      } catch {
        if (alive && mine === seq.current) setTab(null);
      }
    };
    const onActivated = (info: chrome.tabs.TabActiveInfo) => {
      if (windowId.current === null || info.windowId === windowId.current) void refresh();
    };
    const onUpdated = (id: number, change: chrome.tabs.TabChangeInfo, t: chrome.tabs.Tab) => {
      if (windowId.current !== null && t.windowId !== windowId.current) return;
      if (change.status === "loading") setLoads((cur) => ({ ...cur, [id]: (cur[id] ?? 0) + 1 }));
      if (t.active && (change.url !== undefined || change.status !== undefined)) void refresh();
    };
    // 저장 링크를 저장·수정·삭제하거나 페이지 기억하기를 켜고 끄면 "이미 기억한 페이지" 표시를 다시 확인한다(#191).
    const onStorage = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === "local" && (SAVED_PAGES_KEY in changes || SETTINGS_KEY in changes)) void refresh();
    };
    // 이 화면의 창이 바뀌면(#349 — 탭 패널을 다른 창으로 옮김) 새 창의 탭으로 다시 읽는다. 그 전까지의 값은 버린다.
    const offSurface = onSurfaceWindowChange(() => {
      windowId.current = surfaceInfo().browserWindowId;
      setTab(null);
      void refresh();
    });
    chrome.tabs.onActivated.addListener(onActivated);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.storage.onChanged.addListener(onStorage);
    void refresh();
    return () => {
      alive = false;
      offSurface();
      chrome.tabs.onActivated.removeListener(onActivated);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.storage.onChanged.removeListener(onStorage);
    };
  }, []);

  return { tab, loadSeq: tab ? (loads[tab.tabId] ?? 0) : 0 };
}
