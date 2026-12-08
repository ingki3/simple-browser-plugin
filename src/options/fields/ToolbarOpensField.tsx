import type { ToolbarOpens } from "@/lib/messages";
import { FieldHelp } from "./FieldHelp";

interface Props {
  value: ToolbarOpens;
  onChange: (value: ToolbarOpens) => void;
}

// 도구 모음 아이콘을 누르면 열 화면(#349).
export function ToolbarOpensField({ value, onChange }: Props) {
  return (
    <div className="field toolbar-opens-field">
      <span className="field-label">아이콘을 누르면 열 화면</span>
      <label className="check-row">
        <input type="radio" name="toolbarOpens" value="sidepanel" checked={value === "sidepanel"} onChange={() => onChange("sidepanel")} />
        <span>사이드 패널</span>
      </label>
      <label className="check-row">
        <input type="radio" name="toolbarOpens" value="popup" checked={value === "popup"} onChange={() => onChange("popup")} />
        <span>팝업 창</span>
      </label>
      <FieldHelp summary="팝업 창은 페이지 옆에 따로 뜨는 도우미 창입니다. 페이지 폭을 그대로 쓸 수 있습니다.">
        팝업 창은 아이콘을 누른 브라우저 창 하나에 묶여, 그 창의 지금 탭에서 작업합니다. 다른 창을 누르면 뒤로 가려질 수 있습니다(항상 위에
        띄우지는 않습니다). 창의 위치와 크기는 기억합니다. 지금 대화를 팝업 창으로 옮기려면 사이드 패널 위쪽의 ⧉ 버튼을 누르세요(아이콘은 대화를 옮기지 않습니다).
      </FieldHelp>
    </div>
  );
}
