// agent/tabContext.ts 단위 시험용 ../tools/handlers 대역(#263 단계 2). handlers.ts는 TS 매개변수 속성을 써서 Node 타입 제거로
// 불러올 수 없다. tabContext가 쓰는 두 함수만, 실제와 같은 모양(오류 턴 탭은 null, 따라가는 팝업 중 맨 위 → 그 탭)으로 흉내 내고
// 불린 순서를 globalThis.__tabEvents에 남긴다. 실제 currentToolTab처럼 첫 줄 뒤 한 번 기다린다(pruneClosedPopups).
const log = (e) => (globalThis.__tabEvents ??= []).push(e);

export async function currentToolTab(turnTab) {
  log(`currentToolTab(${"error" in turnTab ? "error" : turnTab.tabId})`);
  if ("error" in turnTab) return null;
  await null;
  const top = turnTab.popups?.[turnTab.popups.length - 1];
  return top ? { tabId: top.tabId, popup: true, ...(top.kind === "tab" ? { asTab: true } : {}) } : { tabId: turnTab.tabId, popup: false };
}

export async function topDocumentId(tabId) {
  log(`topDocumentId(${tabId})`);
  return `doc-${tabId}`;
}

// 같은 대상 확인(#349): 실제처럼 오류 턴 탭·깨진 묶음·확장 페이지면 던지고, 아니면 그 탭을 돌려준다.
export async function checkTargetTab(turnTab, tabId, known) {
  log(`checkTargetTab(${tabId})`);
  if ("error" in turnTab) throw new Error(turnTab.error);
  if (turnTab.broken) throw new Error(turnTab.broken);
  const tab = known ?? (await chrome.tabs.get(tabId));
  if (/^chrome-extension:/i.test(tab.url ?? "") || /^chrome-extension:/i.test(tab.pendingUrl ?? "")) throw new Error("확장 페이지");
  if (turnTab.boundWindowId !== undefined && tab.windowId !== undefined && tab.windowId !== turnTab.boundWindowId) throw new Error("묶음");
  return tab;
}
