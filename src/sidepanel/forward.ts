// 말풍선 전달(#353)의 패널 쪽 보내기. 말풍선이 다시 그려지거나 사라져도 이어지게 컴포넌트 밖에 둔다.
// 결과는 말풍선 메시지의 표시 필드에만 둔다. 실패해도 자동으로 다시 보내지 않는다(다시 누르는 것이 새 선택이다).
import { forwardNote, forwardSendingText, type ForwardChannel } from "@/lib/forward";
import { useChatStore } from "./state/chatStore";

// token: 사용자가 누른 버튼이 가리키던 연결의 표식(누른 뒤 새로 읽지 않는다 — 그 사이 연결이 바뀌면 백그라운드가 거절한다).
export async function forwardMessage(messageId: string, channel: ForwardChannel, token: string): Promise<void> {
  const s = useChatStore.getState();
  if (s.surfaceMode !== "normal") return;
  const m = s.messages.find((x) => x.id === messageId);
  if (!m || (m.type !== "user" && m.type !== "assistant_text") || (m.type === "assistant_text" && m.streaming)) return;
  // 그리기를 기다리지 않고 지금 상태를 본다(연달아 누름).
  if (m.forward?.state === "sending") return;
  s.setForward(messageId, { state: "sending", text: forwardSendingText(channel) });
  // 답을 기다리는 동안은 팝업 창으로 옮기지 않는다(#349 — 답을 받을 화면이 사라지지 않게).
  s.bumpLocalPending(1);
  let res: unknown;
  try {
    res = await chrome.runtime.sendMessage({ kind: "forward_send", link: s.forwardLink, channel, token, messageId, text: m.text });
  } catch {
    // 워커가 내려감 등 — 보냈는지 알 수 없다.
    res = undefined;
  }
  s.setForward(messageId, forwardNote(channel, res));
  s.bumpLocalPending(-1);
}
