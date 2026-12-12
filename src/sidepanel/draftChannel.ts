// 저장 카드 초안 요청 통로(#349 추가 결정 4): 대화를 맡은 연결(포트)로만 묻는다. useChatSession이 보내는 함수를 둔다.
// 연결이 없거나 끊기면 null(카드는 초안 없이 직접 채운다).
type Sender = (offerId: string) => Promise<unknown>;

let sender: Sender | null = null;

export function setDraftSender(fn: Sender | null): void {
  sender = fn;
}

export function requestDraft(offerId: string): Promise<unknown> {
  return sender ? sender(offerId) : Promise.resolve(null);
}
