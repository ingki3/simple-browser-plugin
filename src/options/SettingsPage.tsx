import { McpField } from "./fields/McpField";
import { TelegramField } from "./fields/TelegramField";
import { KakaoField } from "./fields/KakaoField";
import { RepeatTasksField } from "./fields/RepeatTasksField";
import { useEffect, useRef, useState } from "react";
import { SETTINGS_SECTIONS, SETTINGS_SECTION_LABELS, settingsSectionOf, type SettingsSection } from "@/lib/settingsSections";
import { useLatestGate, useStorageKeys, useSyncedDraft } from "../sidepanel/hooks/syncHelpers";
import { GOOGLE_AUTH_VERSION_KEY } from "@/lib/googleAuthKey";
import { ActionLogField } from "./fields/ActionLogField";
import { RunModeField } from "./fields/RunModeField";
import { RememberPagesField } from "./fields/RememberPagesField";
import { PageSuggestionsField } from "./fields/PageSuggestionsField";
import { TrustedInputField } from "./fields/TrustedInputField";
import { ToolbarOpensField } from "./fields/ToolbarOpensField";
import { ManualSitesField } from "./fields/ManualSitesField";
import { LoginSitesField } from "./fields/LoginSitesField";
import { ShowThinkingField } from "./fields/ShowThinkingField";
import { QuickThinkingField } from "./fields/QuickThinkingField";
import { CsvMaxCharsField } from "./fields/CsvMaxCharsField";
import { MODEL_IDS, MODEL_LABELS } from "@/lib/models";
import { PROVIDER_LINKS } from "@/lib/providerLinks";
import { OPENAI_DEFAULT_MODEL, OPENAI_MODEL_SUGGESTIONS } from "@/lib/providers/openai";
import { GEMINI_DEFAULT_MODEL, GEMINI_MODEL_SUGGESTIONS } from "@/lib/providers/gemini";
import { ANTHROPIC_DEFAULT_MODEL, ANTHROPIC_MODEL_SUGGESTIONS } from "@/lib/providers/anthropic";
import { localEndpoint } from "@/lib/providers/local";
import { LOCAL_LLM_DOC_URL } from "@/lib/projectLinks";

// OpenRouter 밖에서 직접 연결하는 제공자의 설정 칸(#97).
const DIRECT_PROVIDERS = {
  openai: {
    id: "openai",
    label: "OpenAI",
    keyPlaceholder: "sk-...",
    keyHelp: "platform.openai.com의 API 키.",
    defaultModel: OPENAI_DEFAULT_MODEL,
    suggestions: OPENAI_MODEL_SUGGESTIONS as readonly string[],
  },
  gemini: {
    id: "gemini",
    label: "Gemini",
    keyPlaceholder: "AIza...",
    keyHelp: "Google AI Studio(aistudio.google.com)의 API 키.",
    defaultModel: GEMINI_DEFAULT_MODEL,
    suggestions: GEMINI_MODEL_SUGGESTIONS as readonly string[],
  },
  anthropic: {
    id: "anthropic",
    label: "Claude",
    keyPlaceholder: "sk-ant-...",
    keyHelp: "Anthropic Console(console.anthropic.com)의 API 키.",
    defaultModel: ANTHROPIC_DEFAULT_MODEL,
    suggestions: ANTHROPIC_MODEL_SUGGESTIONS as readonly string[],
  },
} as const;
import {
  DEFAULT_MAX_TOOL_HOPS,
  MAX_MAX_TOOL_HOPS,
  MAX_SYSTEM_PROMPT_LENGTH,
  MIN_MAX_TOOL_HOPS,
  type Settings,
  type SettingsPatch,
} from "@/lib/messages";
import { useSettings } from "../sidepanel/hooks/useSettings";
import { FieldHelp } from "./fields/FieldHelp";
import { activeModel, mergeSettingsPatch } from "@/lib/settings";
import { mergeVoicePatch } from "@/lib/voice";
import { isTranslationStyle, TRANSLATION_STYLES, type TranslationStyle } from "@/lib/translationProtocol";
import { VoiceInputField } from "./fields/VoiceInputField";

const SAVE_DELAY_MS = 600;
const CUSTOM_MODEL = "__custom__";
const CUSTOM_LANG = "__custom__";
// 번역할 언어 목록(#130). 값은 BCP-47 코드.
// 번역 문체 표시 이름(#302). 일본어 대상일 때는 plain=だ·である체, 나머지=です·ます체.
const TRANSLATION_STYLE_NAMES: Record<TranslationStyle, string> = {
  plain: "해라체(~다)",
  polite: "해요체(~요)",
  formal: "합쇼체(~습니다)",
};
function translationStyleName(style: TranslationStyle, targetLang: string): string {
  const ja = targetLang.trim().toLowerCase().split(/[-_]/)[0] === "ja";
  if (!ja) return TRANSLATION_STYLE_NAMES[style];
  return `${TRANSLATION_STYLE_NAMES[style]} — 일본어는 ${style === "plain" ? "だ·である체" : "です·ます체"}`;
}

const TRANSLATION_LANGS: ReadonlyArray<readonly [string, string]> = [
  ["ko", "한국어"],
  ["en", "영어"],
  ["ja", "일본어"],
  ["zh-CN", "중국어(간체)"],
  ["zh-TW", "중국어(번체)"],
  ["es", "스페인어"],
  ["fr", "프랑스어"],
  ["de", "독일어"],
  ["vi", "베트남어"],
  ["th", "태국어"],
  ["id", "인도네시아어"],
  ["ru", "러시아어"],
  ["pt", "포르투갈어"],
];

// 두 patch를 합친다(제공자별 키·모델, 음성 입력의 하위 필드는 한 단계 더).
function mergePatch(a: SettingsPatch, b: SettingsPatch): SettingsPatch {
  return {
    ...a,
    ...b,
    ...(a.apiKeys || b.apiKeys ? { apiKeys: { ...a.apiKeys, ...b.apiKeys } } : {}),
    ...(a.providerModels || b.providerModels ? { providerModels: { ...a.providerModels, ...b.providerModels } } : {}),
    ...(a.localServer || b.localServer ? { localServer: { ...a.localServer, ...b.localServer } } : {}),
    ...(a.voiceInput || b.voiceInput ? { voiceInput: mergeVoicePatch(a.voiceInput, b.voiceInput) } : {}),
  };
}
import { KO } from "../sidepanel/i18n/ko";


const clampHops = (n: number) =>
  Math.min(
    MAX_MAX_TOOL_HOPS,
    Math.max(MIN_MAX_TOOL_HOPS, Number.isFinite(n) ? Math.floor(n) : DEFAULT_MAX_TOOL_HOPS),
  );

interface GoogleStatus {
  configured: boolean;
  connected: boolean;
  clientId: string;
}

// 설정 페이지(#127): 전체 설정은 브라우저 탭의 이 페이지에서 한다(패널에는 실행 방식 선택 등 빠른 설정만). 왼쪽 메뉴의 묶음을
// 주소 해시로 고르고, 다섯 묶음을 모두 마운트한 채 고른 것만 보인다(묶음을 바꿔도 편집 중인 초안이 사라지지 않게).
export function SettingsPage() {
  const [section, setSection] = useState<SettingsSection>(() => settingsSectionOf(location.hash));
  useEffect(() => {
    const onHash = () => setSection(settingsSectionOf(location.hash));
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  const { settings, loaded, savePatch } = useSettings();
  const [draft, setDraft] = useState(settings);
  // 로컬·호환 서버(#193)는 주소·모델을 따로 적고 키는 선택이다.
  const isLocal = draft.provider === "local";
  const direct = draft.provider === "openrouter" || draft.provider === "local" ? null : DIRECT_PROVIDERS[draft.provider];
  const [showKey, setShowKey] = useState(false);
  // 바꾸면 바로 저장(#99): 고르는 항목은 곧바로, 글자 칸은 입력이 멈추면(SAVE_DELAY_MS) 저장한다. 닫을 때 남은 저장을 마친다.
  // API 키만 "저장" 버튼으로 확정한다(keyDraft).
  // 저장 상태: dirty(아직 보내지 않은 변경)와 inflight(저장 중인 변경). 저장은 한 번에 하나씩만 보낸다 — 실패한 옛 변경이
  // 나중 변경을 되돌리거나, 늦게 온 저장 알림이 최신 입력을 덮지 않게.
  const dirty = useRef<SettingsPatch>({});
  const inflight = useRef<SettingsPatch | null>(null);
  const timer = useRef(0);
  const saving = useRef<Promise<boolean> | null>(null);
  // 저장이 끝날 때마다 화면을 저장소의 확정 값(범위로 고친 값 포함)으로 다시 맞춘다.
  const [syncTick, setSyncTick] = useState(0);
  const [savedAt, setSavedAt] = useState(0);
  const [saveError, setSaveError] = useState<string | null>(null);
  const savedKey = isLocal ? (settings.apiKeys.local ?? "") : direct ? (settings.apiKeys[direct.id] ?? "") : settings.openRouterApiKey;
  // 키 칸은 저장 값과 편집 초안을 나눈다(#127): 고치지 않은 칸은 다른 곳에서 저장한 키를 따라가고, 고치는 중이면 초안을 두고 알린다.
  // 제공자를 바꾸면 그 제공자의 저장된 키로 새로 시작한다.
  const keyField = useSyncedDraft(savedKey, draft.provider);
  const keyDraft = keyField.value;
  const [googleStatus, setGoogleStatus] = useState<GoogleStatus | null>(null);
  const [googleBusy, setGoogleBusy] = useState<"connect" | "disconnect" | null>(null);
  const [googleError, setGoogleError] = useState<string | null>(null);
  // 연결 해제가 실패했으면(#335 — 해제 상태 저장 실패 등) 상태가 "연결 필요"여도 연결 해제 버튼을 남겨 다시 누를 수 있게 한다.
  const [googleDisconnectFailed, setGoogleDisconnectFailed] = useState(false);
  const [diag, setDiag] = useState<string | null>(null);
  const [diagBusy, setDiagBusy] = useState(false);
  // OpenRouter 모델·번역할 언어를 목록 밖에서 직접 입력하는지: 사용자가 "직접 입력"을 골랐거나, 화면 값(draft)이 목록 밖이면(저장된 값,
  // 저장 실패로 되돌아온 값 포함 — #132) 입력 칸을 보인다. 목록 값을 고르면 고른 표시를 끈다.
  const [pickedCustomModel, setCustomModel] = useState(false);
  const customModel = pickedCustomModel || (loaded && !(MODEL_IDS as readonly string[]).includes(draft.model));
  const [pickedCustomLang, setCustomLang] = useState(false);
  const customLang = pickedCustomLang || (loaded && !TRANSLATION_LANGS.some(([code]) => code === draft.translationTargetLang));
  // 연결 확인(#129): 저장한 키·모델로 짧은 요청 한 번.
  const [check, setCheck] = useState<{ state: "busy" | "ok" | "error"; text: string; detail?: string } | null>(null);

  // 저장소의 설정(다른 창·패널에서 바꾼 것 포함)을 따라가되, 이 화면의 저장 중인 변경과 아직 보내지 않은 변경을 그 위에 둔다.
  useEffect(() => {
    if (loaded) setDraft(mergeSettingsPatch(mergeSettingsPatch(settings, inflight.current ?? {}), dirty.current));
  }, [loaded, settings, syncTick]);

  // "저장됨"은 잠깐만 보인다.
  useEffect(() => {
    if (!savedAt) return;
    const t = window.setTimeout(() => setSavedAt(0), 1500);
    return () => window.clearTimeout(t);
  }, [savedAt]);

  // 보내지 않은 변경을 하나씩 차례로 저장한다(백그라운드가 바꾼 필드만 최신 설정에 합친다). 저장 중에 생긴 변경은 끝난 뒤 이어서.
  // 실패한 변경은 다시 넣지 않는다(옛 변경이 나중 선택을 되돌리지 않게) — 오류를 보이고 화면을 저장된 값으로 되돌린다.
  // 결과: 이번 저장들이 모두 성공했는지(방문 기록 찾기는 실패면 시작하지 않는다 — 화면과 다른 모델로 보내지 않게).
  const flush = (): Promise<boolean> => {
    window.clearTimeout(timer.current);
    if (saving.current) return saving.current;
    const run = (async () => {
      let ok = true;
      while (Object.keys(dirty.current).length) {
        const patch = dirty.current;
        dirty.current = {};
        inflight.current = patch;
        try {
          await savePatch(patch.maxToolHops !== undefined ? { ...patch, maxToolHops: clampHops(patch.maxToolHops) } : patch);
          setSaveError(null);
          setSavedAt(Date.now());
        } catch (err) {
          ok = false;
          setSaveError(`${err instanceof Error ? err.message : String(err)} — 바뀌지 않은 값이 보입니다. 다시 바꿔 주세요.`);
        } finally {
          inflight.current = null;
          setSyncTick((t) => t + 1);
        }
      }
      return ok;
    })();
    saving.current = run.finally(() => {
      saving.current = null;
    });
    return saving.current;
  };
  // patch를 반영하고 저장한다. delay가 있으면 그동안 다음 변경을 모아 한 번에 저장한다.
  const update = (patch: SettingsPatch, delay = 0) => {
    setDraft((cur) => mergeSettingsPatch(cur, patch));
    dirty.current = mergePatch(dirty.current, patch);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => void flush(), delay);
  };
  // 패널이 닫히거나(Chrome의 패널 닫기) 숨겨지면 남은 변경을 기다리지 않고 바로 보낸다(문서가 사라지면 진행 중인 저장 뒤의
  // 이어 저장이 실행되지 않는다). 백그라운드가 받은 순서대로 합치므로 앞서 보낸 저장 뒤에 처리된다.
  useEffect(() => {
    const now = () => {
      window.clearTimeout(timer.current);
      const patch = dirty.current;
      if (!Object.keys(patch).length) return;
      dirty.current = {};
      // 닫히는 중이라 결과를 보일 수 없다. 실패하면 다음에 열 때 저장된 값이 보인다(옛 변경을 다시 넣지 않는다).
      void savePatch(patch.maxToolHops !== undefined ? { ...patch, maxToolHops: clampHops(patch.maxToolHops) } : patch).catch(() => {});
    };
    // 숨겨지기만 한 화면(탭 전환·패널 숨김)은 살아 있으니 일반 저장으로 보내 저장 중 상태·오류를 그대로 추적한다(#127 — 돌아오면
    // 실패가 보이게). 문서가 사라지는 pagehide만 결과를 볼 수 없는 최선 노력 저장이다.
    const onHide = () => {
      if (document.visibilityState === "hidden") void flush();
    };
    window.addEventListener("pagehide", now);
    document.addEventListener("visibilitychange", onHide);
    return () => {
      window.removeEventListener("pagehide", now);
      document.removeEventListener("visibilitychange", onHide);
    };
  });
  // 확인 중에 제공자·키·모델이 바뀌면 늦게 온 이전 응답은 버린다.
  const checkSeq = useRef(0);
  const checkConnection = async () => {
    const seq = ++checkSeq.current;
    setCheck({ state: "busy", text: "확인 중…" });
    const show = (next: { state: "ok" | "error"; text: string; detail?: string }) => {
      if (seq === checkSeq.current) setCheck(next);
    };
    try {
      // 입력이 멈추기를 기다리는 모델 변경도 먼저 저장해, 화면에 보이는 모델로 확인한다.
      await flush();
      const res = (await chrome.runtime.sendMessage({ kind: "check_connection" })) as
        | { ok: boolean; data?: { model: string }; error?: string; detail?: string }
        | undefined;
      if (res?.ok && res.data) show({ state: "ok", text: `✓ 연결됨 · ${res.data.model}` });
      else show({ state: "error", text: res?.error ?? "응답이 없습니다.", ...(typeof res?.detail === "string" && res.detail ? { detail: res.detail } : {}) });
    } catch (err) {
      show({ state: "error", text: err instanceof Error ? err.message : String(err) });
    }
  };
  const checkedModel =
    draft.provider === "openrouter" ? draft.model : draft.provider === "local" ? draft.localServer.model : (draft.providerModels[draft.provider] ?? "");
  // 대상(제공자·키·모델·로컬 서버 주소)이 바뀌면 늦게 온 확인 결과를 버린다. 모델 목록은 서버(제공자·키·주소)가 바뀔 때만
  // 비운다 — 모델 이름을 입력하며 후보를 좁힐 수 있게(#193).
  useEffect(() => {
    checkSeq.current++;
    setCheck(null);
  }, [draft.provider, savedKey, checkedModel, draft.localServer.baseUrl]);
  useEffect(() => {
    modelsSeq.current++;
    setLocalModels(null);
  }, [draft.provider, savedKey, draft.localServer.baseUrl]);
  // 로컬 서버의 모델 목록(#193): GET {주소}/models. 마지막 요청의 결과만 쓴다.
  const modelsSeq = useRef(0);
  const [localModels, setLocalModels] = useState<{ state: "busy" | "ok" | "error"; ids: string[]; text: string } | null>(null);
  const loadLocalModels = async () => {
    const seq = ++modelsSeq.current;
    setLocalModels({ state: "busy", ids: [], text: "불러오는 중…" });
    // 입력이 멈추기를 기다리는 주소 변경도 먼저 저장해, 화면에 보이는 주소로 묻는다. 저장이 실패하면 묻지 않는다(옛 값으로 묻지 않게).
    const saved = await flush();
    if (seq !== modelsSeq.current) return;
    if (!saved) {
      setLocalModels({ state: "error", ids: [], text: "설정을 저장하지 못해 목록을 불러오지 않았습니다. 다시 시도해 주세요." });
      return;
    }
    try {
      const res = (await chrome.runtime.sendMessage({ kind: "local_models" })) as { ok: boolean; data?: string[]; error?: string } | undefined;
      if (seq !== modelsSeq.current) return;
      if (res?.ok && res.data) setLocalModels({ state: "ok", ids: res.data, text: res.data.length ? `모델 ${res.data.length}개` : "서버가 모델을 알려 주지 않았습니다. 이름을 직접 넣어 주세요." });
      else setLocalModels({ state: "error", ids: [], text: res?.error ?? "응답이 없습니다." });
    } catch (err) {
      if (seq === modelsSeq.current) setLocalModels({ state: "error", ids: [], text: err instanceof Error ? err.message : String(err) });
    }
  };
  const localCheck = isLocal && draft.localServer.baseUrl.trim() ? localEndpoint(draft.localServer.baseUrl) : null;

  const saveKey = () => {
    keyField.commit();
    update(isLocal ? { apiKeys: { local: keyDraft.trim() } } : direct ? { apiKeys: { [direct.id]: keyDraft.trim() } } : { openRouterApiKey: keyDraft.trim() });
  };

  // 연결 상태는 chrome.identity에만 있다: 열 때, 화면이 다시 보일 때, 다른 화면이 연결·해제했을 때 다시 읽고, 늦게 온 옛 응답은 버린다(#127).
  const googleGate = useLatestGate();
  const refreshGoogleStatus = async () => {
    const latest = googleGate();
    try {
      const res = (await chrome.runtime.sendMessage({ kind: "google_status" })) as {
        ok: boolean;
        data?: GoogleStatus;
      };
      if (res?.ok && res.data && latest()) setGoogleStatus(res.data);
    } catch {
      /* ignore */
    }
  };

  useEffect(() => {
    void refreshGoogleStatus();
  }, []);
  useStorageKeys([GOOGLE_AUTH_VERSION_KEY], () => {
    void refreshGoogleStatus();
  });
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") void refreshGoogleStatus();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  });

  const connectGoogle = async () => {
    setGoogleBusy("connect");
    setGoogleError(null);
    try {
      await flush();
      let res: { ok: boolean; error?: string } | undefined;
      try {
        res = (await chrome.runtime.sendMessage({ kind: "google_connect" })) as
          | { ok: boolean; error?: string }
          | undefined;
      } catch (sendErr) {
        throw new Error(
          `BG로 메시지를 보낼 수 없습니다: ${sendErr instanceof Error ? sendErr.message : String(sendErr)}. 확장을 재설치해 보세요.`,
        );
      }
      if (!res) {
        throw new Error(
          "확장이 응답하지 않습니다. chrome://extensions에서 이 확장을 새로고침한 뒤 다시 시도해 주세요.",
        );
      }
      if (!res.ok) throw new Error(res.error ?? "알 수 없는 오류");
      setGoogleDisconnectFailed(false);
      await refreshGoogleStatus();
    } catch (err) {
      setGoogleError(err instanceof Error ? err.message : String(err));
    } finally {
      setGoogleBusy(null);
    }
  };

  const runDiag = async () => {
    setDiagBusy(true);
    setGoogleError(null);
    const panelSide: Record<string, unknown> = {
      pageChromeIdentity: typeof chrome.identity !== "undefined",
      panelRedirectUrl:
        typeof chrome.identity !== "undefined"
          ? (() => {
              try {
                return chrome.identity.getRedirectURL();
              } catch (e) {
                return `error: ${e instanceof Error ? e.message : String(e)}`;
              }
            })()
          : "(설정 페이지에서도 chrome.identity 없음)",
      pageChromeRuntimeId: chrome.runtime?.id ?? "(none)",
    };
    let bg: unknown = "(no response)";
    let bgError: string | null = null;
    try {
      const res = (await chrome.runtime.sendMessage({
        kind: "google_diag",
      })) as { ok: boolean; data?: unknown; error?: string } | undefined;
      if (!res) bgError = "확장 응답 없음 (확장을 새로고침해 보세요)";
      else if (!res.ok) bgError = res.error ?? "알 수 없는 BG 에러";
      else bg = res.data;
    } catch (err) {
      bgError = err instanceof Error ? err.message : String(err);
    }
    const out = JSON.stringify(
      { panel: panelSide, bg, bgError, capturedAt: new Date().toISOString() },
      null,
      2,
    );
    setDiag(out);
    setDiagBusy(false);
  };

  const copyDiag = async () => {
    if (!diag) return;
    try {
      await navigator.clipboard.writeText(diag);
    } catch {
      /* ignore */
    }
  };

  const disconnectGoogle = async () => {
    setGoogleBusy("disconnect");
    setGoogleError(null);
    try {
      const res = (await chrome.runtime.sendMessage({ kind: "google_disconnect" })) as { ok: boolean; error?: string } | undefined;
      await refreshGoogleStatus();
      // 해제 상태를 저장하지 못했으면 알린다(#335 — 다시 눌러야 서비스 워커가 다시 떠도 막힌다).
      // { ok: true }를 받았을 때만 성공으로 본다(응답 없음도 실패 — 해제를 확인하지 못했다).
      const failed = res?.ok !== true;
      setGoogleDisconnectFailed(failed);
      if (failed) setGoogleError(res?.error ?? "확장이 응답하지 않아 연결 해제를 확인하지 못했습니다. '연결 해제'를 다시 눌러 주세요.");
    } catch (err) {
      setGoogleDisconnectFailed(true);
      setGoogleError(err instanceof Error ? err.message : String(err));
    } finally {
      setGoogleBusy(null);
    }
  };

  return (
    <div className="settings-page">
      <header className="settings-header">
        <h1>{KO.settingsTitle}</h1>
        <span className="settings-saved" aria-live="polite">
          {saveError ? `저장하지 못함: ${saveError}` : savedAt ? "저장됨" : ""}
        </span>
      </header>
      {googleError && (
        <div className="drawer-alert">
          <strong>Google 연결 실패</strong>
          <div>{googleError}</div>
        </div>
      )}
      <div className="settings-layout">
        <nav className="settings-nav" aria-label="설정 묶음">
          {SETTINGS_SECTIONS.map((id) => (
            <a key={id} href={`#${id}`} className={id === section ? "active" : ""} aria-current={id === section ? "page" : undefined}>
              {SETTINGS_SECTION_LABELS[id]}
            </a>
          ))}
        </nav>
        <main className="settings-body">
          <p className="settings-note">바꾸면 바로 저장됩니다. API 키만 저장 버튼을 누르세요. 열린 사이드 패널과 진행 중인 대화에도 바로 반영됩니다.</p>
          <section className="settings-section" data-section="model" hidden={section !== "model"}>
            <h2>모델·연결</h2>
            <label className="field">
              <span className="field-label">모델 제공자</span>
              <select value={draft.provider} onChange={(e) => update({ provider: e.target.value as Settings["provider"] })}>
                <option value="openrouter">OpenRouter (여러 회사 모델)</option>
                <option value="openai">OpenAI (ChatGPT API 키)</option>
                <option value="gemini">Google Gemini (AI Studio API 키)</option>
                <option value="anthropic">Anthropic Claude (Claude API 키)</option>
                <option value="local">로컬·호환 서버 (Ollama·LM Studio 등)</option>
              </select>
              <FieldHelp summary="대화·페이지 내용은 고른 제공자로만 보냅니다.">
                제공자나 모델을 바꾸면 대화를 새로 시작하고, 진행 중인 페이지 번역도 멈춥니다.
              </FieldHelp>
            </label>

            {isLocal && (
              <label className="field">
                <span className="field-label">서버 주소</span>
                <input
                  type="text"
                  className="local-base-url"
                  value={draft.localServer.baseUrl}
                  onChange={(e) => update({ localServer: { baseUrl: e.target.value } }, SAVE_DELAY_MS)}
                  placeholder="http://localhost:11434/v1"
                  spellCheck={false}
                  autoComplete="off"
                />
                {localCheck && !localCheck.ok && <span className="field-help error-text">{localCheck.error}</span>}
                <FieldHelp summary="OpenAI 호환 API의 기본 주소(…/v1). 대화·페이지 내용이 이 주소의 서버로 갑니다.">
                  http는 이 컴퓨터나 내부망 주소(localhost·127.x·10.x·172.16~31.x·192.168.x)만 쓸 수 있고, 그 밖은 https로 적습니다. 다른 컴퓨터의 서버면 그 서버가
                  대화·페이지 내용을 받습니다. 다른 주소로 넘기는 응답(리다이렉트)은 따르지 않습니다. Ollama는 확장의 요청을 받으려면 환경 변수
                  OLLAMA_ORIGINS에 chrome-extension://{chrome.runtime.id}를 넣고 다시 시작해야 합니다. 모델은 도구 호출(tools)을 지원해야 합니다.
                </FieldHelp>
              </label>
            )}

            <div className="field">
              <span className="field-label">{isLocal ? "API 키 (선택)" : direct ? `${direct.label} API 키` : KO.apiKeyLabel}</span>
              <div className="key-row">
                <input
                  type={showKey ? "text" : "password"}
                  value={keyDraft}
                  onChange={(e) => keyField.set(e.target.value)}
                  placeholder={isLocal ? "필요한 서버만(비워 두면 보내지 않음)" : direct ? direct.keyPlaceholder : "sk-or-v1-..."}
                  autoComplete="off"
                  spellCheck={false}
                />
                <button type="button" className="ghost-btn" onClick={() => setShowKey((v) => !v)}>
                  {showKey ? KO.apiKeyHide : KO.apiKeyShow}
                </button>
                <button type="button" className="primary" disabled={keyDraft.trim() === savedKey} onClick={saveKey}>
                  저장
                </button>
              </div>
              {keyField.conflict && (
                <span className="field-help error-text key-conflict">
                  다른 곳에서 키가 바뀌었습니다. 저장하면 이 칸의 키로 덮어씁니다.{" "}
                  <button type="button" className="link-btn" onClick={keyField.reset}>
                    저장된 키로 되돌리기
                  </button>
                </span>
              )}
              <FieldHelp summary={keyDraft.trim() !== savedKey ? "바꾼 키는 저장을 눌러야 적용됩니다." : direct ? direct.keyHelp : "openrouter.ai/keys에서 발급합니다."}>
                키는 이 브라우저(chrome.storage.local)에만 평문으로 저장되고, 그 제공자를 부를 때만 씁니다. 요청하면(등록한 반복 작업은
                확인할 때마다) 대화, 지금 탭의 주소·제목, 페이지 내용(보이지 않는 글자가 포함될 수 있음), 필요한 파일을 이 제공자로
                보냅니다(OpenRouter는 고른 모델의 회사로 다시 전달).
              </FieldHelp>
              <div className="provider-links">
                {isLocal ? (
                  <a href={LOCAL_LLM_DOC_URL} target="_blank" rel="noopener noreferrer">로컬 서버 설치 안내</a>
                ) : (
                  <>
                    <a href={PROVIDER_LINKS[draft.provider].keyUrl} target="_blank" rel="noopener noreferrer">키 발급</a>
                    <a href={PROVIDER_LINKS[draft.provider].pricingUrl} target="_blank" rel="noopener noreferrer">요금</a>
                    <a href={PROVIDER_LINKS[draft.provider].usageUrl} target="_blank" rel="noopener noreferrer">사용량</a>
                  </>
                )}
                <button
                  type="button"
                  className="ghost-btn"
                  disabled={(isLocal ? !activeModel(settings).ready : !savedKey) || keyDraft.trim() !== savedKey || check?.state === "busy"}
                  onClick={() => void checkConnection()}
                >
                  연결 확인
                </button>
              </div>
              {check && <span className={`field-help${check.state === "error" ? " error-text" : ""}`}>{check.text}</span>}
              {/* 제공자 원문(#132): 안내 문구로 바꾼 경우만, 접어서. 키는 백그라운드가 이미 가렸다. */}
              {check?.detail && (
                <details className="check-detail">
                  <summary>자세히</summary>
                  <pre>{check.detail}</pre>
                </details>
              )}
              <FieldHelp summary="API는 쓴 만큼 그 서비스에 요금이 나갑니다. 앱 구독과는 따로입니다.">
                요청마다 보낸 글자(대화·페이지 내용)와 받은 답의 양에 따라 요금이 정해집니다. 긴 페이지를 읽거나 단계가 많은 작업일수록
                많이 듭니다. 연결 확인은 아주 짧은 요청을 한 번 보냅니다. 키를 받은 곳에서 사용 한도를 정해 두면 안심하고 쓸 수 있습니다.
              </FieldHelp>
            </div>

            <label className="field">
              <span className="field-label">{KO.modelLabel}</span>
              {isLocal ? (
                <>
                  <div className="key-row">
                    <input
                      type="text"
                      className="local-model"
                      list="local-models"
                      value={draft.localServer.model}
                      onChange={(e) => update({ localServer: { model: e.target.value } }, SAVE_DELAY_MS)}
                      placeholder="예: qwen3:8b, llama3.1"
                      spellCheck={false}
                    />
                    <button
                      type="button"
                      className="ghost-btn local-models-btn"
                      disabled={!localCheck?.ok || localModels?.state === "busy"}
                      onClick={(e) => {
                        e.preventDefault();
                        void loadLocalModels();
                      }}
                    >
                      목록 불러오기
                    </button>
                  </div>
                  <datalist id="local-models">
                    {(localModels?.ids ?? []).map((id) => (
                      <option key={id} value={id} />
                    ))}
                  </datalist>
                  {localModels && localModels.state !== "busy" && (
                    <span className={`field-help${localModels.state === "error" ? " error-text" : ""}`}>{localModels.text}</span>
                  )}
                  <FieldHelp summary="서버에 올린 모델 이름. 목록을 주지 않는 서버는 직접 입력하세요. 도구 호출을 지원해야 합니다." />
                </>
              ) : direct ? (
                <>
                  <input
                    type="text"
                    list={`${direct.id}-models`}
                    value={draft.providerModels[direct.id] ?? ""}
                    onChange={(e) => update({ providerModels: { [direct.id]: e.target.value } }, SAVE_DELAY_MS)}
                    placeholder={direct.defaultModel}
                    spellCheck={false}
                  />
                  <datalist id={`${direct.id}-models`}>
                    {direct.suggestions.map((id) => (
                      <option key={id} value={id} />
                    ))}
                  </datalist>
                  <FieldHelp summary={`비우면 기본(${direct.defaultModel})을 씁니다. 목록에서 고르거나 모델 ID를 입력하세요. 도구 호출을 지원해야 합니다.`} />
                </>
              ) : (
                <>
                  {/* 목록에서 고르고, 목록에 없는 모델만 ID를 직접 입력한다(#129). */}
                  <select
                    value={customModel ? CUSTOM_MODEL : draft.model}
                    onChange={(e) => {
                      if (e.target.value === CUSTOM_MODEL) setCustomModel(true);
                      else {
                        setCustomModel(false);
                        update({ model: e.target.value });
                      }
                    }}
                  >
                    {MODEL_IDS.map((id) => (
                      <option key={id} value={id}>
                        {MODEL_LABELS[id]}
                      </option>
                    ))}
                    <option value={CUSTOM_MODEL}>목록에 없는 모델 직접 입력…</option>
                  </select>
                  {customModel && (
                    <input
                      type="text"
                      value={draft.model}
                      onChange={(e) => {
                        setCustomModel(true);
                        update({ model: e.target.value }, SAVE_DELAY_MS);
                      }}
                      placeholder="provider/model (예: anthropic/claude-sonnet-5.5)"
                      spellCheck={false}
                    />
                  )}
                  <FieldHelp summary="잘 모르면 기본을 쓰세요. 직접 입력하는 모델은 도구 호출을 지원해야 합니다." />
                </>
              )}
            </label>
            <h3 className="settings-sub">텔레그램 연동 (선택)</h3>
            <TelegramField />
            <h3 className="settings-sub">카카오톡 나에게 보내기 (선택)</h3>
            <KakaoField />
            <h3 className="settings-sub">MCP 연동 (선택)</h3>
            <McpField />
            <h3 className="settings-sub">Google 연결 (선택 · 직접 빌드 필요)</h3>
            <div className="field">
              <span className="field-label">Google Workspace (Sheets / Docs / Drive)</span>
              <div className="google-status-row">
                {googleStatus?.connected ? (
                  <span className="tag-ok">● 연결됨</span>
                ) : googleStatus?.configured ? (
                  <span className="tag-warn">● 연결 필요</span>
                ) : (
                  <span className="tag-off">● 직접 빌드 필요</span>
                )}
                <button
                  type="button"
                  className="ghost-btn"
                  disabled={googleBusy !== null || !googleStatus?.configured}
                  onClick={connectGoogle}
                >
                  {googleBusy === "connect" ? "연결 중…" : "Google 연결"}
                </button>
                {(googleStatus?.connected || googleDisconnectFailed) && (
                  <button
                    type="button"
                    className="ghost-btn"
                    disabled={googleBusy !== null}
                    onClick={disconnectGoogle}
                  >
                    {googleBusy === "disconnect" ? "해제 중…" : "연결 해제"}
                  </button>
                )}
                <button
                  type="button"
                  className="ghost-btn"
                  disabled={diagBusy}
                  onClick={runDiag}
                >
                  {diagBusy ? "진단 중…" : "연결 진단"}
                </button>
              </div>
              {!googleStatus?.configured && (
                <div className="setup-card">
                  <strong>선택 기능 · 직접 빌드한 경우만</strong>
                  <p className="setup-note">
                    기본 사용에는 필요 없습니다. 릴리스 ZIP에서는 꺼져 있고, 자기 Google Cloud 프로젝트로 직접 빌드해야 씁니다.{" "}
                    <a href="https://github.com/ingki3/simple-browser-plugin/blob/main/docs/install.md#google-연동선택-직접-빌드-필요" target="_blank" rel="noopener">
                      설치 안내
                    </a>
                  </p>
                  <ol>
                    <li><a href="https://console.cloud.google.com/apis/library" target="_blank" rel="noopener">Google Cloud 콘솔</a>에서 Sheets · Docs · Drive API 활성화</li>
                    <li>"OAuth 동의 화면" 구성 → 본인 이메일을 테스터 등록</li>
                    <li>"사용자 인증 정보" → "OAuth 클라이언트 ID" 생성<br />
                      → 유형 <strong>"Chrome 확장 프로그램"</strong><br />
                      → Application ID: <code className="copy-hint">이 확장의 ID</code> (chrome://extensions에서 복사)</li>
                    <li>발급된 client_id로 <code>GOOGLE_OAUTH_CLIENT_ID=… npm run build</code> → 확장 새로고침</li>
                  </ol>
                  <p className="setup-note">redirect URI 등록은 필요 없습니다 (Chrome이 내부 처리).</p>
                </div>
              )}
              {googleError && <span className="field-error">{googleError}</span>}
              {diag && (
                <div className="diag-box">
                  <div className="diag-header">
                    <span>진단 결과</span>
                    <div className="diag-actions">
                      <button type="button" className="ghost-btn" onClick={copyDiag}>
                        복사
                      </button>
                      <button
                        type="button"
                        className="ghost-btn"
                        onClick={() => setDiag(null)}
                      >
                        닫기
                      </button>
                    </div>
                  </div>
                  <pre className="diag-body">{diag}</pre>
                </div>
              )}
            </div>
          </section>
          <section className="settings-section" data-section="behavior" hidden={section !== "behavior"}>
            <h2>동작</h2>
            <RunModeField mode={draft.runMode} onChange={(runMode) => update({ runMode })} />
            <QuickThinkingField enabled={draft.quickThinking} onToggle={(quickThinking) => update({ quickThinking })} />
            <TrustedInputField enabled={draft.trustedInput} onToggle={(trustedInput) => update({ trustedInput })} />
            <ToolbarOpensField value={draft.toolbarOpens} onChange={(toolbarOpens) => update({ toolbarOpens })} />
            <VoiceInputField settings={draft} stored={settings} onPatch={update} />
            <h3 className="settings-sub">반복 작업</h3>
            <RepeatTasksField />
          </section>
          <section className="settings-section" data-section="sites" hidden={section !== "sites"}>
            <h2>사이트</h2>
            <ManualSitesField sites={settings.manualSites} />
            <ManualSitesField sites={settings.remoteSites} kind="remote" />
            <h3 className="settings-sub">자동 로그인 (선택 · KeePassXC 필요)</h3>
            <LoginSitesField sites={settings.loginSites} />
          </section>
          <section className="settings-section" data-section="records" hidden={section !== "records"}>
            <h2>기록</h2>
            <RememberPagesField enabled={draft.rememberPages} onToggle={(rememberPages) => update({ rememberPages })} />
            {draft.rememberPages && (
              <span className="field-help history-pick-hint">방문 기록에서 기억할 페이지 찾기는 사이드 패널 위쪽의 🕘에서 합니다(추천을 대화의 저장 카드로 띄우기 때문).</span>
            )}
            <PageSuggestionsField enabled={draft.pageSuggestions} onToggle={(pageSuggestions) => update({ pageSuggestions })} />
            <ActionLogField enabled={draft.actionLogEnabled} onToggle={(actionLogEnabled) => update({ actionLogEnabled })} />
          </section>
          <section className="settings-section" data-section="advanced" hidden={section !== "advanced"}>
            <h2>고급</h2>
            <label className="field">
              <span className="field-label">{KO.systemPromptLabel}</span>
              <textarea
                value={draft.systemPrompt}
                onChange={(e) => update({ systemPrompt: e.target.value }, SAVE_DELAY_MS)}
                placeholder="예: 모든 출력은 한글로 작성해줘."
                maxLength={MAX_SYSTEM_PROMPT_LENGTH}
                rows={5}
              />
              <FieldHelp summary={KO.systemPromptHelp} />
            </label>

            <label className="field">
              <span className="field-label">{KO.translationLangLabel}</span>
              {/* 목록에서 고르고, 목록에 없는 언어만 코드(BCP-47)로 직접 입력한다(#130). */}
              <select
                value={customLang ? CUSTOM_LANG : draft.translationTargetLang}
                onChange={(e) => {
                  if (e.target.value === CUSTOM_LANG) setCustomLang(true);
                  else {
                    setCustomLang(false);
                    update({ translationTargetLang: e.target.value });
                  }
                }}
              >
                {TRANSLATION_LANGS.map(([code, name]) => (
                  <option key={code} value={code}>
                    {name}
                  </option>
                ))}
                <option value={CUSTOM_LANG}>다른 언어(코드 직접 입력)…</option>
              </select>
              {customLang && (
                <input
                  type="text"
                  value={draft.translationTargetLang}
                  onChange={(e) => {
                    // 자동으로 열린 칸에서도 고치기 시작하면 직접 입력으로 둔다(중간 값이 목록 값과 같아져도 칸이 닫히지 않게).
                    setCustomLang(true);
                    update({ translationTargetLang: e.target.value }, SAVE_DELAY_MS);
                  }}
                  placeholder="언어 코드(예: nl, pl, ar)"
                />
              )}
            </label>

            <label className="field">
              <span className="field-label">{KO.translationStyleLabel}</span>
              {/* 번역 문체(#302). 일본어 대상이면 일본어 문체 이름을 함께 보인다(번역 언어 코드의 앞부분으로만 판단). */}
              <select
                value={draft.translationStyle}
                onChange={(e) => {
                  if (isTranslationStyle(e.target.value)) update({ translationStyle: e.target.value });
                }}
              >
                {TRANSLATION_STYLES.map((style) => (
                  <option key={style} value={style}>
                    {translationStyleName(style, draft.translationTargetLang)}
                  </option>
                ))}
              </select>
              <FieldHelp summary={KO.translationStyleHelp}>{KO.translationStyleMore}</FieldHelp>
            </label>

            <label className="field">
              <span className="field-label">{KO.downloadFolderLabel}</span>
              <input
                type="text"
                value={draft.downloadFolderPrefix}
                onChange={(e) => update({ downloadFolderPrefix: e.target.value }, SAVE_DELAY_MS)}
                placeholder="simple-browser-plugin"
              />
              <FieldHelp summary={KO.downloadFolderHelp} />
            </label>

            <label className="field">
              <span className="field-label">{KO.maxToolHopsLabel}</span>
              <input
                type="number"
                min={MIN_MAX_TOOL_HOPS}
                max={MAX_MAX_TOOL_HOPS}
                step={1}
                value={draft.maxToolHops}
                onChange={(e) => update({ maxToolHops: clampHops(Number(e.target.value)) }, SAVE_DELAY_MS)}
              />
              <FieldHelp summary={KO.maxToolHopsHelp} />
            </label>

            <CsvMaxCharsField value={draft.csvMaxChars} onChange={(csvMaxChars) => update({ csvMaxChars }, SAVE_DELAY_MS)} />
            <ShowThinkingField enabled={draft.showThinking} onToggle={(showThinking) => update({ showThinking })} />
          </section>
        </main>
      </div>
    </div>
  );
}
