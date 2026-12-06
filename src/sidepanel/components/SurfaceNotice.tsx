import { KO } from "../i18n/ko";
import type { InactiveReason, SurfaceMode } from "../state/chatStore";

// 이 화면이 대화를 맡지 않을 때의 안내(#349): 옮기는 중 / 팝업 창에서 사용 중 / 묶인 창 없음.
export function SurfaceNotice({ mode, reason }: { mode: SurfaceMode; reason: InactiveReason | null }) {
  const [title, body] =
    mode === "moving"
      ? [KO.movingTitle, KO.movingBody]
      : reason === "detached"
        ? [KO.detachedTitle, KO.detachedBody]
        : reason === "unknown_window"
          ? [KO.unknownWindowTitle, KO.unknownWindowBody]
          : reason === "other_owner"
            ? [KO.inUseOtherTitle, KO.inUseOtherBody]
            : [KO.inUsePopupTitle, KO.inUsePopupBody];
  return (
    <div className={`surface-notice surface-${mode}`} role="status" data-reason={reason ?? ""}>
      <h2 className="surface-notice-title">{title}</h2>
      <p className="surface-notice-body">{body}</p>
    </div>
  );
}
