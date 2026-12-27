// 메시지를 보낸 곳이 도우미 화면(사이드 패널·팝업 창의 최상위 패널 문서)인지 판정한다(#353 말풍선 전달).
// 판정은 구조(확장 ID·주소·프레임)로만 한다. 순수 함수 — chrome을 읽지 않고, 부르는 쪽이 지금 값을 넘긴다.
// 이 판정은 첫 관문일 뿐이다. 전달은 그 문서의 대화 연결이 지금 대화를 맡는 사이드 패널·팝업인지도 따로 본다(background/index.ts).
import { isPanelUrl } from "./uiSurface.ts";

export interface PanelSenderLike {
  id?: string;
  url?: string;
  frameId?: number;
  tab?: unknown;
}

// panelUrl은 chrome.runtime.getURL("src/sidepanel/index.html"). 설정 페이지, content script(발신 주소가 웹 주소), 다른 확장,
// 하위 프레임은 아니다. 사이드 패널은 tab이 없고 frameId가 없을 수 있다. 탭·창에서 보낸 것은 최상위 프레임(0)이어야 한다.
export function isPanelSender(sender: PanelSenderLike, runtimeId: string, panelUrl: string): boolean {
  if (sender.id !== runtimeId || !isPanelUrl(sender.url, panelUrl)) return false;
  return sender.tab ? sender.frameId === 0 : sender.frameId === undefined || sender.frameId === 0;
}
