import { useEffect, useId, useRef, useState } from "react";
import { FORWARD_CHANNELS, forwardChannelName, type ForwardNote } from "@/lib/forward";
import { forwardMessage } from "../forward";
import { useChatStore } from "../state/chatStore";
import { KO } from "../i18n/ko";

// 말풍선의 [전달](#353): 누르면 연결된 매체가 펼쳐지고, 고르면 그 말풍선의 글을 바로 보낸다(고르는 것이 승인이라 매체가 하나여도 고른다).
// 연결된 매체가 없으면 보이지 않는다(백그라운드가 알려 준 표식으로만 정한다).
export function ForwardButton({ messageId, label, sending }: { messageId: string; label: string; sending: boolean }) {
  const targets = useChatStore((s) => s.forwardTargets);
  // 어느 연결들을 보고 펼쳤는지. 펼친 사이 연결이 바뀌면 접는다(누르려던 순간 버튼이 다른 연결을 가리키지 않게).
  const key = `${targets.telegram}|${targets.kakao}`;
  const [openKey, setOpenKey] = useState<string | null>(null);
  const open = openKey === key && !sending;
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const pickRef = useRef<HTMLSpanElement | null>(null);
  const pickId = useId();

  // 연결 구성이 원래대로 돌아와도 저절로 다시 펼치지 않는다.
  useEffect(() => setOpenKey(null), [key]);

  useEffect(() => {
    if (open) pickRef.current?.scrollIntoView({ block: "nearest" });
  }, [open]);

  const channels = FORWARD_CHANNELS.flatMap((ch) => {
    const token = targets[ch];
    return token ? [{ ch, token }] : [];
  });
  if (!channels.length) return null;

  const close = () => {
    setOpenKey(null);
    btnRef.current?.focus();
  };
  return (
    <span
      className="forward"
      onKeyDown={(e) => {
        if (e.key !== "Escape" || !open) return;
        e.stopPropagation();
        close();
      }}
    >
      <button
        ref={btnRef}
        type="button"
        className="link-btn forward-btn"
        aria-label={label}
        aria-expanded={open}
        aria-controls={open ? pickId : undefined}
        aria-disabled={sending || undefined}
        onClick={() => {
          if (!sending) setOpenKey(open ? null : key);
        }}
      >
        {KO.forward}
      </button>
      {open && (
        <span ref={pickRef} id={pickId} className="forward-picker" role="group" aria-label={KO.forwardPickLabel}>
          {channels.map(({ ch, token }) => (
            <button
              key={ch}
              type="button"
              className="forward-pick"
              onClick={(e) => {
                // 연달아 누른 클릭의 뒤 클릭은 고른 것이 아니다 — [전달]을 두 번 누르는 사이 펼친 목록이 보이게 화면이 밀려
                // 이 단추가 같은 자리에 올 수 있다. detail은 대상이 바뀌어도 이어 세고, 키보드는 0이다.
                if (e.detail > 1) return;
                close();
                void forwardMessage(messageId, ch, token);
              }}
            >
              {forwardChannelName(ch)}
            </button>
          ))}
        </span>
      )}
    </span>
  );
}

// 전달의 진행·결과. 버튼과 따로 둔다 — 보내는 사이 로그인이 만료돼 버튼이 사라져도 이유는 남는다.
export function ForwardStatus({ note }: { note?: ForwardNote }) {
  if (!note) return null;
  return (
    <div className={`forward-status ${note.state}`} role="status">
      {note.text}
    </div>
  );
}
