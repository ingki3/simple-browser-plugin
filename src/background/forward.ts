// 말풍선 전달(#353)의 백그라운드 쪽 배선. 규칙은 lib/forward.ts, 보내기는 telegram.ts·kakao.ts가 등록한 함수(도구와 같은 것)를 쓴다.
// 누가 보냈는지(지금 대화를 맡는 사이드 패널·팝업 창)는 index.ts가 연결 목록으로 먼저 확인한다.
import { createForwarder } from "@/lib/forward";
import { SEND_TO_KAKAO_MAX } from "@/lib/kakao";
import { SEND_TO_TELEGRAM_MAX } from "@/lib/telegram";
import { debugLog } from "./debug";
import { beginKeepalive, endKeepalive } from "./keepalive";
import { kakaoSender } from "./kakaoSender";
import { telegramSender } from "./telegramSender";

let listener: () => void = () => {};
// 표식을 다시 읽을 때마다 부를 함수(열린 화면마다 알리기).
export function onForwardTargets(fn: () => void): void {
  listener = fn;
}

export const forwarder = createForwarder({
  sender: (ch) => (ch === "telegram" ? telegramSender() : kakaoSender()),
  max: { telegram: SEND_TO_TELEGRAM_MAX, kakao: SEND_TO_KAKAO_MAX },
  newToken: () => crypto.randomUUID(),
  onTargets: () => listener(),
  log: (ch, result, parts) => debugLog("ui:forward", `${ch} · ${result} · ${parts}개`, result === "ok" ? "info" : "warn"),
  now: () => Date.now(),
  // 타이머는 워커의 유휴 종료를 막지 않는다. 워커가 내려가면 함께 사라지고, 다시 연결한 화면이 표식을 다시 읽게 하면서 새로 건다.
  later: (ms, fn) => {
    const t = setTimeout(fn, ms);
    return () => clearTimeout(t);
  },
  hold: beginKeepalive,
  release: endKeepalive,
});

// 연결·해제·토큰 바꾸기·보내다 알게 된 로그인 끝남은 두 저장 키에 남는다. 값은 보지 않고 다시 읽기만 한다.
// 저장소가 바뀌지 않는 만료(카카오 로그인 기한 지남)는 forwarder가 시각에 맞춰 다시 읽는다.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && (changes.telegram || changes.kakao)) void forwarder.refresh();
});
