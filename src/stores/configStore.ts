import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { load, Store } from "@tauri-apps/plugin-store";
import type {
  ThemeMode,
  LLMProviderType,
  CustomLlmAuthType,
  MeetingDetectionConfig,
  STTProviderType,
  HotkeyConfig,
  MeetingAudioConfig,
  MeetingAudioConfigMutation,
  ContextStrategy,
  WhisperDualPassConfig,
  DeepgramConfig,
  GroqConfig,
  AudioMode,
  AIScenario,
  ClaudeCliConfig,
  ClaudeModelInfo,
  ContextScopeSetting,
  ThinkingSetting,
} from "../lib/types";
import {
  normalizeExtraJsonMap,
  normalizeThinkingMap,
  requestOptionFields,
} from "../lib/llmRequestOptions";
import { clampMinutes, DEFAULT_CONTEXT_SCOPE, SCOPE_KINDS } from "../lib/contextScope";
import {
  DEFAULT_CAPTIONS_SETTINGS,
  type CaptionsBounds,
  type CaptionsParties,
  type CaptionsSettings,
  type CaptionsShow,
} from "../lib/captions/types";
import {
  DEFAULT_OPENAI_COMPAT_STT_CONFIG,
  DEFAULT_SONIOX_CONFIG,
  normalizeSonioxConfig,
  type OpenAICompatSttConfig,
  type SonioxConfig,
} from "../lib/stt/types";
import { migrateSttConfig } from "../lib/stt/migrations";
import { LOCAL_MODEL_ENGINES, localModelIdOnSwitch } from "../lib/stt/providerMeta";
import { currentPlatform } from "../lib/platform";

const DEFAULT_DEEPGRAM_CONFIG: DeepgramConfig = {
  model: "nova-3",
  smart_format: false,
  interim_results: true,
  endpointing: 300,
  punctuate: true,
  diarize: true,
  profanity_filter: false,
  numerals: false,
  dictation: false,
  vad_events: true,
  keyterms: [],
};

const DEFAULT_GROQ_CONFIG: GroqConfig = {
  model: "whisper-large-v3-turbo",
  language: "en",
  temperature: 0,
  response_format: "json",
  timestamp_granularities: [],
  prompt: "",
  segment_duration_secs: 5.0,
};

const STORE_FILE = "config.json";

/** Claude CLI defaults (mirror Rust `ClaudeCliConfig::default`). */
export const DEFAULT_CLAUDE_CLI_CONFIG: ClaudeCliConfig = {
  fast_model: "haiku",
  fast_effort: "low",
  deep_model: "sonnet",
  deep_effort: "medium",
  fast_thinking: false,
  deep_thinking: true,
  fallback_provider: null,
  fallback_model: null,
};

/**
 * Providers that can stand in for Claude CLI. "custom" is left out: the
 * fallback is built from the provider type alone and custom needs its URL.
 */
export const CLAUDE_FALLBACK_PROVIDERS: LLMProviderType[] = [
  "ollama", "lm_studio", "openai", "anthropic", "groq", "gemini", "openrouter",
];

function isFallbackCandidate(provider: string): boolean {
  return (CLAUDE_FALLBACK_PROVIDERS as string[]).includes(provider);
}

/** Push the Claude CLI config to the backend, which holds it in memory only. */
function pushClaudeCliConfig(config: ClaudeCliConfig): void {
  import("../lib/ipc").then(({ setClaudeCliConfig }) =>
    setClaudeCliConfig(config).catch((e) => {
      console.warn("[configStore] Failed to push Claude CLI config:", e);
      Promise.all([import("./toastStore"), import("../i18n")]).then(([{ showToast }, { t }]) =>
        showToast(t("stt:configStore.claudeSettingsNotApplied", { detail: e instanceof Error ? e.message : String(e) }), "error")
      );
    })
  );
}

const DEFAULT_HOTKEYS: HotkeyConfig = {
  toggle_assist: "Space",
  start_end_meeting: "Ctrl+M",
  show_hide: "Ctrl+B",
  open_settings: "Ctrl+,",
  escape: "Escape",
  mode_assist: "Space",
  mode_say: "1",
  mode_shorten: "2",
  mode_followup: "3",
  mode_recap: "4",
  mode_ask: "5",
};

// Singleton store instance, lazily initialized
let storeInstance: Store | null = null;

async function getStore(): Promise<Store> {
  if (!storeInstance) {
    storeInstance = await load(STORE_FILE, { autoSave: true, defaults: {} });
  }
  return storeInstance;
}

/**
 * Persist a key-value pair to the Tauri plugin-store.
 * Fire-and-forget: errors are logged but do not block the UI.
 */
/** A saved/synced scope with a known kind and minutes in range (else the default). */
function normalizeContextScope(value: Partial<ContextScopeSetting> | null | undefined): ContextScopeSetting {
  if (!value || !SCOPE_KINDS.includes(value.kind as ContextScopeSetting["kind"])) return DEFAULT_CONTEXT_SCOPE;
  return { kind: value.kind as ContextScopeSetting["kind"], minutes: clampMinutes(value.minutes ?? DEFAULT_CONTEXT_SCOPE.minutes) };
}

/**
 * Backend config JSON for `provider` from what is stored: its API key, or for
 * the custom provider the persisted base URL, auth type and token (saved in
 * the credential manager under "custom").
 */
async function storedProviderConfig(provider: LLMProviderType): Promise<string> {
  const { getApiKey } = await import("../lib/ipc");
  const config: Record<string, unknown> = { provider_type: provider };
  const { llmThinking, llmExtraRequestJson } = useConfigStore.getState();
  Object.assign(config, requestOptionFields(provider, llmThinking[provider], llmExtraRequestJson[provider]));
  if (provider === "custom") {
    const { customLlmBaseUrl, customLlmAuthType } = useConfigStore.getState();
    if (customLlmBaseUrl) config.base_url = customLlmBaseUrl;
    if (customLlmAuthType !== "none") {
      config.auth_type = customLlmAuthType;
      const token = await getApiKey("custom").catch(() => null);
      if (token) config.auth_value = token;
    }
  } else if (provider !== "claude_cli") {
    const key = await getApiKey(provider).catch(() => null);
    if (key) config.api_key = key;
  }
  return JSON.stringify(config);
}

/**
 * Changes of the backend's provider run one after another, in the order they
 * were asked for: both activating a provider and re-applying its options load
 * credentials first, so a slow one must not land after a later switch and put
 * the old provider back.
 */
let providerChanges: Promise<unknown> = Promise.resolve();
function enqueueProviderChange<T>(task: () => Promise<T>): Promise<T> {
  const run = providerChanges.then(task, task);
  providerChanges = run.catch(() => {});
  return run;
}

/**
 * A request option of the provider in use changed: the backend gets the whole
 * config again (it keeps the model). A provider not in use gets it on activation.
 * The check of which provider is in use runs when its turn comes, after any
 * switch asked for earlier, so a stale update is dropped.
 */
function reapplyIfActive(provider: LLMProviderType): void {
  if (provider === "claude_cli") return;
  enqueueProviderChange(async () => {
    if (useConfigStore.getState().llmProvider !== provider) return;
    const config = await storedProviderConfig(provider);
    if (useConfigStore.getState().llmProvider !== provider) return;
    const ipc = await import("../lib/ipc");
    await ipc.setLLMProvider(config);
  })
    .catch((e) => {
      console.warn("[configStore] Failed to apply the request options:", e);
      Promise.all([import("./toastStore"), import("../i18n")]).then(([{ showToast }, { t }]) =>
        showToast(t("misc:configStore.aiSettingNotApplied", { detail: e instanceof Error ? e.message : String(e) }), "error"),
      );
    });
}

/** Meeting detection defaults: on for the main meeting apps. */
export const DEFAULT_MEETING_DETECTION: MeetingDetectionConfig = {
  enabled: true,
  zoom: true,
  teams: true,
  google_meet: true,
  webex: true,
  slack: false,
  discord: false,
  auto_dismiss_secs: 60,
  default_scenario: "team_meeting",
  check_interval_secs: 3,
};

/** Saved fields over the defaults (tolerates fields added later). */
function withDefaults<T extends object>(defaults: T, saved: Partial<T> | null | undefined): T {
  return { ...defaults, ...(saved ?? {}) };
}

function pushOpenAICompatSttConfig(config: OpenAICompatSttConfig): void {
  import("../lib/stt/ipc").then(({ updateOpenAICompatSttConfig }) =>
    updateOpenAICompatSttConfig(config).catch((e) =>
      console.warn("[configStore] Failed to update remote STT config:", e),
    ),
  );
}

function pushWhisperUseGpu(enabled: boolean): void {
  import("../lib/stt/ipc").then(({ setWhisperUseGpu }) =>
    setWhisperUseGpu(enabled).catch((e) => console.warn("[configStore] Failed to set the whisper.cpp GPU switch:", e)),
  );
}

function pushSonioxConfig(config: SonioxConfig): void {
  import("../lib/stt/ipc").then(({ updateSonioxConfig }) =>
    updateSonioxConfig(config).catch((e) => console.warn("[configStore] Failed to update Soniox config:", e)),
  );
}

function pushMeetingDetection(config: MeetingDetectionConfig): void {
  import("../lib/ipc").then(({ setMeetingDetectionConfig }) =>
    setMeetingDetectionConfig(config).catch((e) =>
      console.warn("[configStore] Failed to apply meeting detection settings:", e),
    ),
  );
}

/** Default global shortcut for stealth mode (Cmd on macOS, Ctrl elsewhere). */
export const DEFAULT_STEALTH_SHORTCUT = "CmdOrCtrl+Shift+H";
/** Assist from any app during a meeting (Space only works in the overlay). */
export const DEFAULT_ASSIST_SHORTCUT = "CmdOrCtrl+Shift+Space";
/** Capture the screen under the mouse into the Ask box (Claude subscription, during a meeting). */
export const DEFAULT_CAPTURE_SHORTCUT = "CmdOrCtrl+Shift+S";

export async function persistValue(key: string, value: unknown): Promise<void> {
  try {
    const store = await getStore();
    await store.set(key, value);
  } catch (err) {
    console.error(`[configStore] Failed to persist "${key}":`, err);
  }
}

const CONFIG_LIST_KEYS = ["customPresets", "verifiedCloudProviders", "openrouterFavorites", "openrouterRecentlyUsed"] as const;
type ConfigListKey = (typeof CONFIG_LIST_KEYS)[number];
type ConfigListMutation =
  | { type: "upsert"; item: string | MeetingAudioConfig }
  | { type: "remove"; id: string }
  | { type: "clear" };

const listWrites = new Map<ConfigListKey, Promise<void>>();
const listChanges = new Map<ConfigListKey, number>();
let meetingAudioWrite: Promise<MeetingAudioConfig | null | undefined> | undefined;
let meetingAudioRead = 0;
let watchingConfig = false;

const SYNCED_CONFIG_KEYS = [
  "theme", "sttProvider", "sttLanguage", "llmProvider", "llmModel", "lastModelByProvider",
  "claudeCliFallbackPinned", "customLlmBaseUrl", "customLlmAuthType", "activeModelPerEngine",
  "contextStrategy", "whisperDualPass", "whisperUseGpu", "firstRunCompleted", "contextScopeSticky",
  "autoTrigger", "autoSummary", "contextWindowSeconds", "startOnLogin", "dataDirectory", "hotkeys",
  "diarizationEnabled", "echoCancellation", "pauseThresholdMs", "confidenceThreshold", "confidenceHighlightEnabled",
  "showPostMeetingTranslation", "transcriptFontSize", "translationFontSize", "transcriptTextColor",
  "translationTextColor", "aiResponseTextColor", "aiResponseFontSize", "aiResponseLineHeight", "aiResponseHPad",
  "aiResponseAlign", "overlayOpacity", "trayNotifications", "trayAutoStart", "trayStartMinimized",
  "trayAutoDetectMeeting", "trayStealthEnabled", "stealthMode", "stealthShortcut", "assistShortcut", "captureShortcut",
  "captionsEnabled", "captionsParties", "captionsShow", "captionsFontSize", "captionsTranslationFontSize",
  "captionsTextColor", "captionsTranslationColor", "captionsBgOpacity", "captionsCueCount", "captionsFadeSeconds", "captionsLocked",
] as const satisfies readonly (keyof ConfigState)[];

const NULLABLE_SYNCED_CONFIG_KEYS = [
  "micDeviceId", "systemDeviceId", "noisePreset", "rememberedMeetingSetup", "captionsBounds", "activeWhisperModel",
] as const satisfies readonly (keyof ConfigState)[];

function applySavedList(key: ConfigListKey, value: unknown): void {
  if (Array.isArray(value)) useConfigStore.setState({ [key]: value });
}

async function refreshSavedList(key: ConfigListKey): Promise<void> {
  const revision = listChanges.get(key);
  const saved = await (await getStore()).get(key);
  if (!listWrites.has(key) && listChanges.get(key) === revision) applySavedList(key, saved);
}

function persistListEdit(key: ConfigListKey, mutation: ConfigListMutation): Promise<void> {
  const write = (listWrites.get(key) ?? Promise.resolve()).then(async () => {
    await invoke("mutate_config_list", { key, mutation });
  }).catch((error) => console.error(`[configStore] Failed to update "${key}":`, error));
  listWrites.set(key, write);
  // Keep the optimistic state while this window has more edits to send. Once
  // they reach the shared store, pick up edits made by every window.
  void write.then(async () => {
    if (listWrites.get(key) !== write) return;
    listWrites.delete(key);
    await refreshSavedList(key);
  }).catch((error) => console.error(`[configStore] Failed to read "${key}":`, error));
  return write;
}

function meetingAudioState(config: MeetingAudioConfig) {
  return {
    meetingAudioConfig: config,
    micDeviceId: config.you.device_id || null,
    systemDeviceId: config.them.device_id || null,
    recordingEnabled: config.recording_enabled,
  };
}

async function refreshSavedMeetingAudioConfig(): Promise<void> {
  if (meetingAudioWrite) return;
  const read = ++meetingAudioRead;
  const store = await getStore();
  const config = await store.get<MeetingAudioConfig>("meetingAudioConfig");
  const legacy = config ? undefined : await store.get<boolean>("recordingEnabled");
  if (meetingAudioWrite || meetingAudioRead !== read) return;
  if (config) useConfigStore.setState(meetingAudioState(config));
  else if (legacy != null) useConfigStore.setState({ recordingEnabled: legacy });
}

function persistMeetingAudioEdit(mutation: MeetingAudioConfigMutation): Promise<MeetingAudioConfig | null | undefined> {
  const write = (meetingAudioWrite ?? Promise.resolve()).then(() =>
    invoke<MeetingAudioConfig | null>("mutate_meeting_audio_config", { mutation }),
  ).catch((error) => {
    console.error("[configStore] Failed to update meeting audio settings:", error);
    return undefined;
  });
  meetingAudioWrite = write;
  // Keep this window's optimistic state until its queued edits reach the store.
  // Then reread it, even after a failed write: changes other windows made
  // meanwhile were skipped, and a failed edit must not stay on screen.
  void write.then(async () => {
    if (meetingAudioWrite !== write) return;
    meetingAudioWrite = undefined;
    await refreshSavedMeetingAudioConfig();
  }).catch((error) => console.error("[configStore] Failed to refresh meeting audio settings:", error));
  return write;
}

interface ConfigState extends CaptionsSettings {
  // Appearance
  theme: ThemeMode;

  // Providers
  sttProvider: STTProviderType;
  sttLanguage: string;
  llmProvider: LLMProviderType;
  llmModel: string;
  /** Last model used with each provider (default model of the Claude fallback). */
  lastModelByProvider: Record<string, string>;
  /** How much each provider's model thinks; a provider not listed is "auto". */
  llmThinking: Record<string, ThinkingSetting>;
  /** Advanced: extra JSON merged into each provider's request (only valid JSON is kept). */
  llmExtraRequestJson: Record<string, string>;

  // Claude CLI (subscription) settings; the backend gets a copy on load and on change.
  claudeCliConfig: ClaudeCliConfig;
  /**
   * The user picked the fallback themselves. Until then the fallback follows
   * the last active non-CLI provider and its model.
   */
  claudeCliFallbackPinned: boolean;
  /**
   * Last model catalog the Claude CLI reported (refreshed by the launcher on
   * every start and on Check connection). Null until fetched once; the
   * pickers then offer the static aliases.
   */
  claudeModels: ClaudeModelInfo[] | null;
  // Custom LLM provider (persisted so a custom endpoint survives restarts).
  // The auth token itself is stored via the credential manager under "custom".
  customLlmBaseUrl: string;
  customLlmAuthType: CustomLlmAuthType;

  // Audio (legacy — kept for backward compat, new code uses meetingAudioConfig)
  micDeviceId: string | null;
  systemDeviceId: string | null;
  recordingEnabled: boolean;

  // Two-Party Audio Config (new)
  meetingAudioConfig: MeetingAudioConfig | null;

  // User-saved custom presets (persisted)
  customPresets: MeetingAudioConfig[];

  // Local STT — globally active whisper model (e.g., "base", "small")
  activeWhisperModel: string | null;

  // Per-engine active models — each engine independently selects its own model
  // Keys are engine IDs (e.g., "sherpa_onnx", "ort_streaming", "whisper_cpp")
  activeModelPerEngine: Record<string, string>;

  // Cloud providers that have been tested and verified (persisted)
  verifiedCloudProviders: string[];

  // Whisper dual-pass config
  whisperDualPass: WhisperDualPassConfig;
  /** whisper.cpp on the GPU (Metal on macOS); off = CPU. Applies when a party starts. */
  whisperUseGpu: boolean;

  // Deepgram model/feature config
  deepgramConfig: DeepgramConfig;

  // Groq Whisper config
  groqConfig: GroqConfig;

  // NexQ Plus: remote Whisper (OpenAI-compatible) and Soniox settings; the
  // backend gets a copy on load and on every change. Keys live in the keychain.
  openaiCompatSttConfig: OpenAICompatSttConfig;
  sonioxConfig: SonioxConfig;

  // Universal pause threshold for transcript line-breaking (ms)
  pauseThresholdMs: number;

  // Intelligence
  autoTrigger: boolean;
  autoSummary: boolean;
  contextWindowSeconds: number;

  // System
  startOnLogin: boolean;
  dataDirectory: string;
  firstRunCompleted: boolean;

  // Hotkeys
  hotkeys: HotkeyConfig;

  // Context Strategy
  contextStrategy: ContextStrategy;

  // In-person meeting mode settings
  rememberedMeetingSetup: { audioMode: AudioMode; scenario: AIScenario } | null;
  diarizationEnabled: boolean;
  /** Remove the other side's voice that "You" picks up from the speakers. */
  echoCancellation: boolean;
  noisePreset: string | null;
  confidenceThreshold: number;
  confidenceHighlightEnabled: boolean;

  // Typeset settings
  transcriptFontSize: number;
  translationFontSize: number;
  transcriptTextColor: string;
  translationTextColor: string;
  aiResponseTextColor: string;
  aiResponseFontSize: number;
  aiResponseLineHeight: number;
  aiResponseHPad: number;
  aiResponseAlign: "left" | "center" | "right";

  // Overlay appearance
  overlayOpacity: number;

  // Transcript scope of user actions (overlay picker)
  contextScope: ContextScopeSetting;
  /** Keep the picked scope for the next actions; off = back to the default after one action. */
  contextScopeSticky: boolean;

  // Post-meeting translation
  showPostMeetingTranslation: boolean;

  // OpenRouter catalog
  openrouterFavorites: string[];
  openrouterRecentlyUsed: string[];

  // Tray settings
  trayNotifications: boolean;
  trayAutoStart: boolean;
  trayStartMinimized: boolean;
  trayAutoDetectMeeting: boolean;
  trayStealthEnabled: boolean;
  /**
   * Stealth mode ("Hide from screen share"): NexQ's windows stay visible to
   * the user but are left out of screen sharing, recordings and screenshots.
   */
  stealthMode: boolean;
  /** Global shortcut that toggles stealth mode. */
  stealthShortcut: string;
  assistShortcut: string;
  /** Global shortcut that captures the screen under the pointer into Ask. */
  captureShortcut: string;
  /** Offer to start NexQ when Zoom, Teams, Meet… start a call. */
  meetingDetection: MeetingDetectionConfig;

  // Loading state
  _loaded: boolean;

  // Mute state (non-persisted, session-only — resets on app restart)
  mutedYou: boolean;
  mutedThem: boolean;
  toggleMuteYou: () => void;
  toggleMuteThem: () => void;

  // Actions
  setTheme: (theme: ThemeMode) => void;
  setContextStrategy: (strategy: ContextStrategy) => void;
  setSTTProvider: (provider: STTProviderType) => void;
  setSTTLanguage: (language: string) => void;
  setLLMProvider: (provider: LLMProviderType) => void;
  /**
   * Set the active model. `provider` names the model's provider (defaults to
   * the active one); the model is remembered for that provider.
   */
  setLLMModel: (model: string, provider?: string) => void;
  /**
   * Make `provider` the active LLM: backend first, then this store (persisted,
   * so every window follows) and mark it verified. The single activation
   * path: Settings, the Claude panel, the footer and the first-run wizard. `model` defaults to the model last used with the provider; Claude
   * always takes its Fast model. `providerConfig` is the backend config JSON
   * (defaults to the provider type plus its stored API key). Throws when the
   * backend refuses the provider (nothing changes) or the model (the
   * provider is switched, the model is not recorded).
   */
  activateLLMProvider: (
    provider: LLMProviderType,
    options?: { model?: string; providerConfig?: string },
  ) => Promise<void>;
  /** Remember `model` as the last one used with `provider` (no activation). */
  rememberModel: (provider: string, model: string) => void;
  /** Set how much `provider`'s model thinks (persisted, synced, applied at once when it is active). */
  setLlmThinking: (provider: LLMProviderType, value: ThinkingSetting) => void;
  /** Set `provider`'s extra request JSON; the caller passes valid JSON or "". */
  setLlmExtraRequestJson: (provider: LLMProviderType, json: string) => void;
  /** Replace the Claude CLI config (persisted + pushed to the backend). */
  setClaudeCliConfig: (config: ClaudeCliConfig) => void;
  /** The user's fallback choice: pins it so it no longer follows the active provider. */
  setClaudeCliFallback: (provider: string | null, model: string | null) => void;
  /** Keep the latest Claude model catalog (persisted, shared with every window). */
  setClaudeModels: (models: ClaudeModelInfo[]) => void;
  setCustomLlmConfig: (baseUrl: string, authType: CustomLlmAuthType) => void;
  setMicDeviceId: (id: string | null) => void;
  setSystemDeviceId: (id: string | null) => void;
  setRecordingEnabled: (enabled: boolean) => void;
  setMeetingAudioConfig: (config: MeetingAudioConfig) => void;
  saveCustomPreset: (name: string) => void;
  deleteCustomPreset: (name: string) => void;
  setActiveWhisperModel: (modelId: string | null) => void;
  setActiveModelForEngine: (engineId: string, modelId: string | null) => void;
  getActiveModelForEngine: (engineId: string) => string | null;
  setWhisperDualPass: (config: WhisperDualPassConfig) => void;
  setWhisperUseGpu: (enabled: boolean) => void;
  setDeepgramConfig: (config: DeepgramConfig) => void;
  setGroqConfig: (config: GroqConfig) => void;
  setOpenAICompatSttConfig: (config: OpenAICompatSttConfig) => void;
  setSonioxConfig: (config: SonioxConfig) => void;
  setPauseThresholdMs: (ms: number) => void;
  setAutoTrigger: (enabled: boolean) => void;
  setAutoSummary: (enabled: boolean) => void;
  setContextWindowSeconds: (seconds: number) => void;
  setStartOnLogin: (enabled: boolean) => void;
  setDataDirectory: (dir: string) => void;
  setFirstRunCompleted: (completed: boolean) => void;
  setHotkeys: (hotkeys: HotkeyConfig) => void;
  setCloudProviderVerified: (provider: string, verified: boolean) => Promise<void>;
  setRememberedMeetingSetup: (setup: { audioMode: AudioMode; scenario: AIScenario } | null) => void;
  setDiarizationEnabled: (enabled: boolean) => void;
  setEchoCancellation: (enabled: boolean) => void;
  setNoisePreset: (preset: string | null) => void;
  setConfidenceThreshold: (threshold: number) => void;
  setConfidenceHighlightEnabled: (enabled: boolean) => void;
  setTranscriptFontSize: (size: number) => void;
  setTranslationFontSize: (size: number) => void;
  setTranscriptTextColor: (color: string) => void;
  setTranslationTextColor: (color: string) => void;
  setAiResponseTextColor: (color: string) => void;
  setAiResponseFontSize: (size: number) => void;
  setAiResponseLineHeight: (v: number) => void;
  setAiResponseHPad: (v: number) => void;
  setAiResponseAlign: (align: "left" | "center" | "right") => void;
  setOverlayOpacity: (opacity: number) => void;
  // Caption strip (the `captions` window); the fields are in CaptionsSettings.
  setCaptionsEnabled: (enabled: boolean) => void;
  setCaptionsParties: (parties: CaptionsParties) => void;
  setCaptionsShow: (show: CaptionsShow) => void;
  setCaptionsFontSize: (size: number) => void;
  setCaptionsTranslationFontSize: (size: number) => void;
  setCaptionsTextColor: (color: string) => void;
  setCaptionsTranslationColor: (color: string) => void;
  setCaptionsBgOpacity: (opacity: number) => void;
  setCaptionsCueCount: (count: number) => void;
  setCaptionsFadeSeconds: (seconds: number) => void;
  /** Records the lock only; `setCaptionsLocked` in lib/captions/window.ts also applies it to the window. */
  setCaptionsLocked: (locked: boolean) => void;
  /** Null puts the strip back at the bottom centre of the screen. */
  setCaptionsBounds: (bounds: CaptionsBounds | null) => void;
  setContextScope: (scope: ContextScopeSetting) => void;
  setContextScopeSticky: (sticky: boolean) => void;
  setShowPostMeetingTranslation: (enabled: boolean) => void;
  toggleOpenRouterFavorite: (id: string) => void;
  addOpenRouterRecentlyUsed: (id: string) => void;
  removeOpenRouterRecentlyUsed: (id: string) => void;
  clearOpenRouterRecentlyUsed: () => void;
  setTrayNotifications: (enabled: boolean) => void;
  setTrayAutoStart: (enabled: boolean) => void;
  setTrayStartMinimized: (enabled: boolean) => void;
  setTrayAutoDetectMeeting: (enabled: boolean) => void;
  setTrayStealthEnabled: (enabled: boolean) => void;
  /** Turn stealth mode on/off (backend first; throws if it refuses, nothing changes). */
  setStealthMode: (enabled: boolean) => Promise<void>;
  /** Record a stealth change the backend already applied (tray toggle). */
  stealthModeApplied: (enabled: boolean) => void;
  setStealthShortcut: (shortcut: string) => void;
  setAssistShortcut: (shortcut: string) => void;
  setCaptureShortcut: (shortcut: string) => void;
  /** Replace the meeting detection settings (persisted + pushed to the backend). */
  setMeetingDetection: (config: MeetingDetectionConfig) => void;
  loadConfig: () => Promise<void>;
}

/**
 * While the fallback is not pinned, point it at `provider` (a non-CLI
 * provider just made active) with the last model used there.
 */
function followFallback(provider: string): void {
  const state = useConfigStore.getState();
  if (state.claudeCliFallbackPinned || !isFallbackCandidate(provider)) return;
  const model = state.lastModelByProvider[provider] ?? null;
  const cfg = state.claudeCliConfig;
  if (cfg.fallback_provider === provider && cfg.fallback_model === model) return;
  state.setClaudeCliConfig({ ...cfg, fallback_provider: provider, fallback_model: model });
}

async function toggleMeetingMute(source: "you" | "them"): Promise<void> {
  try {
    const [{ useMeetingStore }, { toggleSourceMuted }] = await Promise.all([
      import("./meetingStore"), import("../lib/ipc"),
    ]);
    const { activeMeeting, isEndingMeeting } = useMeetingStore.getState();
    if (activeMeeting && !isEndingMeeting) await toggleSourceMuted(source, activeMeeting.id);
  } catch (error) {
    console.warn(`[configStore] Could not toggle ${source} mute:`, error);
  }
}

export function selectRecordingEnabled(state: Pick<ConfigState, "meetingAudioConfig" | "recordingEnabled">): boolean {
  return state.meetingAudioConfig?.recording_enabled ?? state.recordingEnabled;
}

export const useConfigStore = create<ConfigState>((set, get) => ({
  theme: "dark",
  sttProvider: "windows_native",
  sttLanguage: "en-US",
  llmProvider: "ollama",
  llmModel: "",
  lastModelByProvider: {},
  llmThinking: {},
  llmExtraRequestJson: {},
  claudeCliConfig: DEFAULT_CLAUDE_CLI_CONFIG,
  claudeCliFallbackPinned: false,
  claudeModels: null,
  customLlmBaseUrl: "",
  customLlmAuthType: "none",
  micDeviceId: null,
  systemDeviceId: null,
  recordingEnabled: false,
  meetingAudioConfig: null,
  customPresets: [],
  activeWhisperModel: null,
  activeModelPerEngine: {},
  verifiedCloudProviders: [],
  whisperDualPass: { shortChunkSecs: 1.0, longChunkSecs: 3.0, pauseSecs: 1.5 },
  whisperUseGpu: true,
  deepgramConfig: DEFAULT_DEEPGRAM_CONFIG,
  groqConfig: DEFAULT_GROQ_CONFIG,
  openaiCompatSttConfig: DEFAULT_OPENAI_COMPAT_STT_CONFIG,
  sonioxConfig: DEFAULT_SONIOX_CONFIG,
  pauseThresholdMs: 3000,
  autoTrigger: true,
  autoSummary: true,
  contextWindowSeconds: 120,
  startOnLogin: false,
  dataDirectory: "",
  firstRunCompleted: false,
  contextStrategy: "stuffing",
  hotkeys: DEFAULT_HOTKEYS,
  rememberedMeetingSetup: null,
  diarizationEnabled: true,
  echoCancellation: true,
  noisePreset: null,
  confidenceThreshold: 0.7,
  confidenceHighlightEnabled: true,
  transcriptFontSize: 13,
  translationFontSize: 12,
  transcriptTextColor: "#e4e4e7",
  translationTextColor: "#fbbf24",
  aiResponseTextColor: "#d4d4d8",
  aiResponseFontSize: 12,
  aiResponseLineHeight: 1.6,
  aiResponseHPad: 0,
  aiResponseAlign: "left" as const,
  overlayOpacity: 0.65,
  ...DEFAULT_CAPTIONS_SETTINGS,
  contextScope: DEFAULT_CONTEXT_SCOPE,
  contextScopeSticky: true,
  showPostMeetingTranslation: true,
  openrouterFavorites: [],
  openrouterRecentlyUsed: [],
  trayNotifications: true,
  trayAutoStart: false,
  trayStartMinimized: true,
  trayAutoDetectMeeting: false,
  trayStealthEnabled: true,
  stealthMode: false,
  stealthShortcut: DEFAULT_STEALTH_SHORTCUT,
  assistShortcut: DEFAULT_ASSIST_SHORTCUT,
  captureShortcut: DEFAULT_CAPTURE_SHORTCUT,
  meetingDetection: DEFAULT_MEETING_DETECTION,
  _loaded: false,
  mutedYou: false,
  mutedThem: false,
  toggleMuteYou: () => { void toggleMeetingMute("you"); },
  toggleMuteThem: () => { void toggleMeetingMute("them"); },

  setContextStrategy: (strategy) => {
    set({ contextStrategy: strategy });
    persistValue("contextStrategy", strategy);
  },
  setTheme: (theme) => {
    set({ theme });
    persistValue("theme", theme);
  },
  setSTTProvider: (provider) => {
    set({ sttProvider: provider });
    persistValue("sttProvider", provider);
  },
  setSTTLanguage: (language) => {
    set({ sttLanguage: language });
    persistValue("sttLanguage", language);
    // Apply immediately to Rust backend
    import("../lib/ipc").then(({ setSTTLanguage: setBackendSTTLanguage }) =>
      setBackendSTTLanguage(language)
        .catch((e) => console.warn("[configStore] Failed to update STT language:", e))
    );
  },
  setLLMProvider: (provider) => {
    set({ llmProvider: provider });
    persistValue("llmProvider", provider);
    followFallback(provider);
  },
  setLLMModel: (model, provider) => {
    set({ llmModel: model });
    persistValue("llmModel", model);
    useConfigStore.getState().rememberModel(provider ?? useConfigStore.getState().llmProvider, model);
  },
  activateLLMProvider: (provider, options = {}) => enqueueProviderChange(async () => {
    const ipc = await import("../lib/ipc");
    const before = useConfigStore.getState();
    let providerConfig = options.providerConfig;
    if (providerConfig == null) providerConfig = await storedProviderConfig(provider);
    await ipc.setLLMProvider(providerConfig);
    before.setLLMProvider(provider);
    // An activated provider counts as verified (the "Ready" badge in Settings).
    await useConfigStore.getState().setCloudProviderVerified(provider, true);
    // Claude ignores the model (Fast / Deep come from its settings) but the
    // backend needs one: its Fast model fills the slot.
    const model =
      provider === "claude_cli"
        ? useConfigStore.getState().claudeCliConfig.fast_model
        : options.model || before.lastModelByProvider[provider] || "";
    // Without a model, Claude's Fast model must not carry over to the new provider.
    if (model || before.llmProvider === "claude_cli") {
      try {
        await ipc.setActiveModel(provider, model);
      } catch (e) {
        // The backend kept its previous model: don't record one it refused.
        throw new Error(`model ${model || "(none)"} not applied: ${e instanceof Error ? e.message : String(e)}`);
      }
      useConfigStore.getState().setLLMModel(model, provider);
    }
  }),
  rememberModel: (provider, model) => {
    if (!model || provider === "claude_cli") return;
    const { lastModelByProvider } = useConfigStore.getState();
    if (lastModelByProvider[provider] !== model) {
      const next = { ...lastModelByProvider, [provider]: model };
      set({ lastModelByProvider: next });
      persistValue("lastModelByProvider", next);
    }
    // An unpinned fallback on this provider tracks its latest model.
    const { claudeCliFallbackPinned, claudeCliConfig: cfg } = useConfigStore.getState();
    if (!claudeCliFallbackPinned && cfg.fallback_provider === provider && cfg.fallback_model !== model) {
      useConfigStore.getState().setClaudeCliConfig({ ...cfg, fallback_model: model });
    }
  },
  setLlmThinking: (provider, value) => {
    const { [provider]: _previous, ...others } = useConfigStore.getState().llmThinking;
    const next = value === "auto" ? others : { ...others, [provider]: value };
    set({ llmThinking: next });
    persistValue("llmThinking", next);
    reapplyIfActive(provider);
  },
  setLlmExtraRequestJson: (provider, json) => {
    const { [provider]: _previous, ...others } = useConfigStore.getState().llmExtraRequestJson;
    const next = json.trim() ? { ...others, [provider]: json } : others;
    set({ llmExtraRequestJson: next });
    persistValue("llmExtraRequestJson", next);
    reapplyIfActive(provider);
  },
  setClaudeCliConfig: (config) => {
    const { llmProvider, llmModel } = useConfigStore.getState();
    set({ claudeCliConfig: config });
    persistValue("claudeCliConfig", config);
    pushClaudeCliConfig(config);
    // While Claude is active the generic model slot mirrors the Fast model:
    // the provider ignores it, but the backend needs one and the footer shows it.
    if (llmProvider === "claude_cli" && llmModel !== config.fast_model) {
      set({ llmModel: config.fast_model });
      persistValue("llmModel", config.fast_model);
      import("../lib/ipc").then(({ setActiveModel }) =>
        setActiveModel("claude_cli", config.fast_model)
          .catch((e) => console.warn("[configStore] Failed to set Claude model:", e))
      );
    }
  },
  setClaudeModels: (models) => {
    set({ claudeModels: models });
    persistValue("claudeModels", models);
  },
  setClaudeCliFallback: (provider, model) => {
    set({ claudeCliFallbackPinned: true });
    persistValue("claudeCliFallbackPinned", true);
    const cfg = useConfigStore.getState().claudeCliConfig;
    useConfigStore.getState().setClaudeCliConfig({
      ...cfg,
      fallback_provider: provider,
      fallback_model: provider ? model : null,
    });
  },
  setCustomLlmConfig: (baseUrl, authType) => {
    set({ customLlmBaseUrl: baseUrl, customLlmAuthType: authType });
    persistValue("customLlmBaseUrl", baseUrl);
    persistValue("customLlmAuthType", authType);
  },
  setMicDeviceId: (id) => {
    set({ micDeviceId: id });
    persistValue("micDeviceId", id);
  },
  setSystemDeviceId: (id) => {
    set({ systemDeviceId: id });
    persistValue("systemDeviceId", id);
  },
  setRecordingEnabled: (enabled) => {
    const current = get().meetingAudioConfig;
    if (current) {
      set({ meetingAudioConfig: { ...current, recording_enabled: enabled }, recordingEnabled: enabled });
    } else {
      set({ recordingEnabled: enabled });
    }
    void persistMeetingAudioEdit({ type: "recording", enabled });
  },
  setMeetingAudioConfig: (config) => {
    const current = get().meetingAudioConfig;
    const next = current ? { ...config, recording_enabled: current.recording_enabled } : config;
    set(meetingAudioState(next));
    void persistMeetingAudioEdit({ type: "edit", config: next });
  },
  saveCustomPreset: (name) => {
    const state = useConfigStore.getState();
    if (!state.meetingAudioConfig) return;
    const preset: MeetingAudioConfig = {
      ...state.meetingAudioConfig,
      preset_name: name,
    };
    // Replace if exists, else append
    const existing = state.customPresets.filter((p) => p.preset_name !== name);
    const updated = [...existing, preset];
    set({ customPresets: updated });
    persistListEdit("customPresets", { type: "upsert", item: preset });
  },
  deleteCustomPreset: (name) => {
    const state = useConfigStore.getState();
    const updated = state.customPresets.filter((p) => p.preset_name !== name);
    set({ customPresets: updated });
    persistListEdit("customPresets", { type: "remove", id: name });
  },
  setActiveWhisperModel: (modelId) => {
    set({ activeWhisperModel: modelId });
    persistValue("activeWhisperModel", modelId);
    // Also update local_model_id on any party using whisper_cpp
    const state = useConfigStore.getState();
    if (state.meetingAudioConfig && modelId) {
      const cfg = { ...state.meetingAudioConfig };
      let changed = false;
      if (cfg.you.stt_provider === "whisper_cpp") {
        cfg.you = { ...cfg.you, local_model_id: modelId };
        changed = true;
      }
      if (cfg.them.stt_provider === "whisper_cpp") {
        cfg.them = { ...cfg.them, local_model_id: modelId };
        changed = true;
      }
      if (changed) {
        get().setMeetingAudioConfig(cfg);
      }
    }
  },
  setActiveModelForEngine: (engineId, modelId) => {
    const state = useConfigStore.getState();
    const updated = { ...state.activeModelPerEngine };
    if (modelId) {
      updated[engineId] = modelId;
    } else {
      delete updated[engineId];
    }
    set({ activeModelPerEngine: updated });
    persistValue("activeModelPerEngine", updated);
    // Dev log: model activation
    import("../stores/devLogStore").then(({ useDevLogStore }) => {
      useDevLogStore.getState().addEntry(
        "info", "config",
        `Model activated: ${engineId} → ${modelId ?? "none"}`
      );
    });
    // Also update local_model_id on any party using this engine
    if (state.meetingAudioConfig && modelId) {
      const cfg = { ...state.meetingAudioConfig };
      let changed = false;
      if (cfg.you.stt_provider === engineId) {
        cfg.you = { ...cfg.you, local_model_id: modelId };
        changed = true;
      }
      if (cfg.them.stt_provider === engineId) {
        cfg.them = { ...cfg.them, local_model_id: modelId };
        changed = true;
      }
      if (changed) {
        get().setMeetingAudioConfig(cfg);
        import("../stores/devLogStore").then(({ useDevLogStore }) => {
          useDevLogStore.getState().addEntry(
            "info", "config",
            `Model change propagated to audio config` +
            (cfg.you.stt_provider === engineId ? ` (You → ${modelId})` : "") +
            (cfg.them.stt_provider === engineId ? ` (Them → ${modelId})` : "")
          );
        });
      }
    }
  },
  getActiveModelForEngine: (engineId: string): string | null => {
    const state = useConfigStore.getState();
    return state.activeModelPerEngine[engineId] ?? null;
  },
  setWhisperDualPass: (config) => {
    set({ whisperDualPass: config });
    persistValue("whisperDualPass", config);
    // Apply immediately to Rust backend
    import("../lib/ipc").then(({ updateWhisperDualPassConfig }) =>
      updateWhisperDualPassConfig(config.shortChunkSecs, config.longChunkSecs, config.pauseSecs)
        .catch((e) => console.warn("[configStore] Failed to update whisper dual-pass config:", e))
    );
  },
  setWhisperUseGpu: (enabled) => {
    set({ whisperUseGpu: enabled });
    persistValue("whisperUseGpu", enabled);
    pushWhisperUseGpu(enabled);
  },
  setDeepgramConfig: (config) => {
    set({ deepgramConfig: config });
    persistValue("deepgramConfig", config);
    // Apply immediately to Rust backend
    import("../lib/ipc").then(({ updateDeepgramConfig }) =>
      updateDeepgramConfig(config)
        .catch((e) => console.warn("[configStore] Failed to update Deepgram config:", e))
    );
  },
  setGroqConfig: (config) => {
    set({ groqConfig: config });
    persistValue("groqConfig", config);
    // Apply immediately to Rust backend
    import("../lib/ipc").then(({ updateGroqConfig }) =>
      updateGroqConfig(config)
        .catch((e) => console.warn("[configStore] Failed to update Groq config:", e))
    );
  },
  setOpenAICompatSttConfig: (config) => {
    set({ openaiCompatSttConfig: config });
    persistValue("openaiCompatSttConfig", config);
    pushOpenAICompatSttConfig(config);
  },
  setSonioxConfig: (config) => {
    set({ sonioxConfig: config });
    persistValue("sonioxConfig", config);
    pushSonioxConfig(config);
  },
  setPauseThresholdMs: (ms) => {
    set({ pauseThresholdMs: ms });
    persistValue("pauseThresholdMs", ms);
    // Apply immediately to Rust backend
    import("../lib/ipc").then(({ setPauseThreshold }) =>
      setPauseThreshold(ms)
        .catch((e) => console.warn("[configStore] Failed to update pause threshold:", e))
    );
  },
  setAutoTrigger: (enabled) => {
    set({ autoTrigger: enabled });
    persistValue("autoTrigger", enabled);
  },
  setAutoSummary: (enabled) => {
    set({ autoSummary: enabled });
    persistValue("autoSummary", enabled);
  },
  setContextWindowSeconds: (seconds) => {
    set({ contextWindowSeconds: seconds });
    persistValue("contextWindowSeconds", seconds);
  },
  setStartOnLogin: (enabled) => {
    set({ startOnLogin: enabled });
    persistValue("startOnLogin", enabled);
  },
  setDataDirectory: (dir) => {
    set({ dataDirectory: dir });
    persistValue("dataDirectory", dir);
  },
  setFirstRunCompleted: (completed) => {
    set({ firstRunCompleted: completed });
    persistValue("firstRunCompleted", completed);
  },
  setHotkeys: (hotkeys) => {
    set({ hotkeys });
    persistValue("hotkeys", hotkeys);
  },
  setCloudProviderVerified: (provider, verified): Promise<void> => {
    const { verifiedCloudProviders } = useConfigStore.getState();
    if (verified && !verifiedCloudProviders.includes(provider)) {
      set({ verifiedCloudProviders: [...verifiedCloudProviders, provider] });
    } else if (!verified && verifiedCloudProviders.includes(provider)) {
      set({ verifiedCloudProviders: verifiedCloudProviders.filter((value) => value !== provider) });
    }
    return persistListEdit("verifiedCloudProviders", verified ? { type: "upsert", item: provider } : { type: "remove", id: provider });
  },
  setRememberedMeetingSetup: (setup) => {
    set({ rememberedMeetingSetup: setup });
    persistValue("rememberedMeetingSetup", setup);
  },
  setDiarizationEnabled: (enabled) => {
    set({ diarizationEnabled: enabled });
    persistValue("diarizationEnabled", enabled);
  },
  setEchoCancellation: (enabled) => {
    set({ echoCancellation: enabled });
    persistValue("echoCancellation", enabled);
    // Applies mid-meeting: the capture loop reads it per chunk.
    import("../lib/ipc").then(({ setEchoCancellation }) =>
      setEchoCancellation(enabled)
        .catch((e) => console.warn("[configStore] Failed to update echo cancellation:", e))
    );
  },
  setNoisePreset: (preset) => {
    set({ noisePreset: preset });
    persistValue("noisePreset", preset);
  },
  setConfidenceThreshold: (threshold) => {
    set({ confidenceThreshold: threshold });
    persistValue("confidenceThreshold", threshold);
  },
  setConfidenceHighlightEnabled: (enabled) => {
    set({ confidenceHighlightEnabled: enabled });
    persistValue("confidenceHighlightEnabled", enabled);
  },
  setTranscriptFontSize: (size) => {
    set({ transcriptFontSize: size });
    persistValue("transcriptFontSize", size);
  },
  setTranslationFontSize: (size) => {
    set({ translationFontSize: size });
    persistValue("translationFontSize", size);
  },
  setTranscriptTextColor: (color) => {
    set({ transcriptTextColor: color });
    persistValue("transcriptTextColor", color);
  },
  setTranslationTextColor: (color) => {
    set({ translationTextColor: color });
    persistValue("translationTextColor", color);
  },
  setAiResponseTextColor: (color) => {
    set({ aiResponseTextColor: color });
    persistValue("aiResponseTextColor", color);
  },
  setAiResponseFontSize: (size) => {
    set({ aiResponseFontSize: size });
    persistValue("aiResponseFontSize", size);
  },
  setAiResponseLineHeight: (v) => {
    set({ aiResponseLineHeight: v });
    persistValue("aiResponseLineHeight", v);
  },
  setAiResponseHPad: (v) => {
    set({ aiResponseHPad: v });
    persistValue("aiResponseHPad", v);
  },
  setAiResponseAlign: (align) => {
    set({ aiResponseAlign: align });
    persistValue("aiResponseAlign", align);
  },
  setOverlayOpacity: (opacity) => {
    set({ overlayOpacity: opacity });
    persistValue("overlayOpacity", opacity);
  },
  setCaptionsEnabled: (enabled) => {
    set({ captionsEnabled: enabled });
    persistValue("captionsEnabled", enabled);
  },
  setCaptionsParties: (parties) => {
    set({ captionsParties: parties });
    persistValue("captionsParties", parties);
  },
  setCaptionsShow: (show) => {
    set({ captionsShow: show });
    persistValue("captionsShow", show);
  },
  setCaptionsFontSize: (size) => {
    set({ captionsFontSize: size });
    persistValue("captionsFontSize", size);
  },
  setCaptionsTranslationFontSize: (size) => {
    set({ captionsTranslationFontSize: size });
    persistValue("captionsTranslationFontSize", size);
  },
  setCaptionsTextColor: (color) => {
    set({ captionsTextColor: color });
    persistValue("captionsTextColor", color);
  },
  setCaptionsTranslationColor: (color) => {
    set({ captionsTranslationColor: color });
    persistValue("captionsTranslationColor", color);
  },
  setCaptionsBgOpacity: (opacity) => {
    set({ captionsBgOpacity: opacity });
    persistValue("captionsBgOpacity", opacity);
  },
  setCaptionsCueCount: (count) => {
    set({ captionsCueCount: count });
    persistValue("captionsCueCount", count);
  },
  setCaptionsFadeSeconds: (seconds) => {
    set({ captionsFadeSeconds: seconds });
    persistValue("captionsFadeSeconds", seconds);
  },
  setCaptionsLocked: (locked) => {
    set({ captionsLocked: locked });
    persistValue("captionsLocked", locked);
  },
  setCaptionsBounds: (bounds) => {
    set({ captionsBounds: bounds });
    persistValue("captionsBounds", bounds);
  },
  setContextScope: (scope) => {
    const next = normalizeContextScope(scope);
    set({ contextScope: next });
    persistValue("contextScope", next);
  },
  setContextScopeSticky: (sticky) => {
    set({ contextScopeSticky: sticky });
    persistValue("contextScopeSticky", sticky);
  },
  setShowPostMeetingTranslation: (enabled) => {
    set({ showPostMeetingTranslation: enabled });
    persistValue("showPostMeetingTranslation", enabled);
  },
  toggleOpenRouterFavorite: (id) => {
    const { openrouterFavorites } = useConfigStore.getState();
    const isFavorite = openrouterFavorites.includes(id);
    const next = isFavorite
      ? openrouterFavorites.filter((fav) => fav !== id)
      : [...openrouterFavorites, id];
    set({ openrouterFavorites: next });
    persistListEdit("openrouterFavorites", isFavorite ? { type: "remove", id } : { type: "upsert", item: id });
  },
  addOpenRouterRecentlyUsed: (id) => {
    const { openrouterRecentlyUsed } = useConfigStore.getState();
    const next = [id, ...openrouterRecentlyUsed.filter((r) => r !== id)].slice(0, 5);
    set({ openrouterRecentlyUsed: next });
    persistListEdit("openrouterRecentlyUsed", { type: "upsert", item: id });
  },
  removeOpenRouterRecentlyUsed: (id) => {
    const { openrouterRecentlyUsed } = useConfigStore.getState();
    const next = openrouterRecentlyUsed.filter((r) => r !== id);
    set({ openrouterRecentlyUsed: next });
    persistListEdit("openrouterRecentlyUsed", { type: "remove", id });
  },
  clearOpenRouterRecentlyUsed: () => {
    set({ openrouterRecentlyUsed: [] });
    persistListEdit("openrouterRecentlyUsed", { type: "clear" });
  },
  setTrayNotifications: (enabled) => {
    set({ trayNotifications: enabled });
    persistValue("trayNotifications", enabled);
  },
  setTrayAutoStart: (enabled) => {
    set({ trayAutoStart: enabled });
    persistValue("trayAutoStart", enabled);
  },
  setTrayStartMinimized: (enabled) => {
    set({ trayStartMinimized: enabled });
    persistValue("trayStartMinimized", enabled);
  },
  setTrayAutoDetectMeeting: (enabled) => {
    set({ trayAutoDetectMeeting: enabled });
    persistValue("trayAutoDetectMeeting", enabled);
  },
  setTrayStealthEnabled: (enabled) => {
    set({ trayStealthEnabled: enabled });
    persistValue("trayStealthEnabled", enabled);
  },
  setStealthMode: async (enabled) => {
    const { setStealthMode: applyStealthMode } = await import("../lib/ipc");
    await applyStealthMode(enabled);
    useConfigStore.getState().stealthModeApplied(enabled);
  },
  stealthModeApplied: (enabled) => {
    set({ stealthMode: enabled });
    persistValue("stealthMode", enabled);
  },
  setStealthShortcut: (shortcut) => {
    set({ stealthShortcut: shortcut });
    persistValue("stealthShortcut", shortcut);
  },
  setAssistShortcut: (shortcut) => {
    set({ assistShortcut: shortcut });
    persistValue("assistShortcut", shortcut);
  },
  setCaptureShortcut: (shortcut) => {
    set({ captureShortcut: shortcut });
    persistValue("captureShortcut", shortcut);
  },
  setMeetingDetection: (config) => {
    set({ meetingDetection: config });
    persistValue("meetingDetection", config);
    pushMeetingDetection(config);
  },

  /**
   * Load all persisted config values from the Tauri plugin-store on app start.
   * Any key not found in the store will keep its default value.
   * Auto-migrates old single-provider fields to the new per-party MeetingAudioConfig.
   * IMPORTANT: Migrations only run on first load. Subsequent calls (e.g., navigating
   * to settings mid-meeting) just reload values without applying destructive migrations.
   */
  loadConfig: async () => {
    try {
      const alreadyLoaded = useConfigStore.getState()._loaded;
      const store = await getStore();

      const theme = await store.get<ThemeMode>("theme");
      const sttProvider = await store.get<STTProviderType>("sttProvider");
      const sttLanguage = await store.get<string>("sttLanguage");
      const llmProvider = await store.get<LLMProviderType>("llmProvider");
      const llmModel = await store.get<string>("llmModel");
      const customLlmBaseUrl = await store.get<string>("customLlmBaseUrl");
      const customLlmAuthType = await store.get<CustomLlmAuthType>("customLlmAuthType");
      const micDeviceId = await store.get<string | null>("micDeviceId");
      const systemDeviceId = await store.get<string | null>("systemDeviceId");
      const customPresets = await store.get<MeetingAudioConfig[]>("customPresets");
      const autoTrigger = await store.get<boolean>("autoTrigger");
      const autoSummary = await store.get<boolean>("autoSummary");
      const contextWindowSeconds = await store.get<number>("contextWindowSeconds");
      const startOnLogin = await store.get<boolean>("startOnLogin");
      const dataDirectory = await store.get<string>("dataDirectory");
      const firstRunCompleted = await store.get<boolean>("firstRunCompleted");
      const hotkeys = await store.get<HotkeyConfig>("hotkeys");
      const activeWhisperModel = await store.get<string | null>("activeWhisperModel");
      const whisperDualPass = await store.get<WhisperDualPassConfig>("whisperDualPass");
      const whisperUseGpu = (await store.get<boolean>("whisperUseGpu")) ?? true;
      const contextStrategy = await store.get<ContextStrategy>("contextStrategy");
      const verifiedCloudProviders = await store.get<string[]>("verifiedCloudProviders");
      const deepgramConfig = await store.get<DeepgramConfig>("deepgramConfig");
      const groqConfig = await store.get<GroqConfig>("groqConfig");
      const openaiCompatSttConfig = withDefaults(
        DEFAULT_OPENAI_COMPAT_STT_CONFIG,
        await store.get<Partial<OpenAICompatSttConfig>>("openaiCompatSttConfig"),
      );
      // A config saved before the region settings keeps its one region (fixed).
      const sonioxConfig = normalizeSonioxConfig(await store.get<Partial<SonioxConfig>>("sonioxConfig"));
      const pauseThresholdMs = await store.get<number>("pauseThresholdMs");
      const activeModelPerEngine = await store.get<Record<string, string>>("activeModelPerEngine");
      const rememberedMeetingSetup = await store.get<{ audioMode: AudioMode; scenario: AIScenario } | null>("rememberedMeetingSetup");
      const diarizationEnabled = await store.get<boolean>("diarizationEnabled");
      const echoCancellation = await store.get<boolean>("echoCancellation");
      const noisePreset = await store.get<string | null>("noisePreset");
      const confidenceThreshold = await store.get<number>("confidenceThreshold");
      const confidenceHighlightEnabled = await store.get<boolean>("confidenceHighlightEnabled");
      const openrouterFavorites = await store.get<string[]>("openrouterFavorites");
      const openrouterRecentlyUsed = await store.get<string[]>("openrouterRecentlyUsed");
      const transcriptFontSize = await store.get<number>("transcriptFontSize");
      const translationFontSize = await store.get<number>("translationFontSize");
      const transcriptTextColor = await store.get<string>("transcriptTextColor");
      const translationTextColor = await store.get<string>("translationTextColor");
      const aiResponseTextColor = await store.get<string>("aiResponseTextColor");
      const aiResponseFontSize = await store.get<number>("aiResponseFontSize");
      const aiResponseLineHeight = await store.get<number>("aiResponseLineHeight");
      const aiResponseHPad = await store.get<number>("aiResponseHPad");
      const aiResponseAlign = await store.get<string>("aiResponseAlign");
      const overlayOpacity = await store.get<number>("overlayOpacity");
      const captionsEnabled = await store.get<boolean>("captionsEnabled");
      const captionsParties = await store.get<CaptionsParties>("captionsParties");
      const captionsShow = await store.get<CaptionsShow>("captionsShow");
      const captionsFontSize = await store.get<number>("captionsFontSize");
      const captionsTranslationFontSize = await store.get<number>("captionsTranslationFontSize");
      const captionsTextColor = await store.get<string>("captionsTextColor");
      const captionsTranslationColor = await store.get<string>("captionsTranslationColor");
      const captionsBgOpacity = await store.get<number>("captionsBgOpacity");
      const captionsCueCount = await store.get<number>("captionsCueCount");
      const captionsFadeSeconds = await store.get<number>("captionsFadeSeconds");
      const captionsLocked = await store.get<boolean>("captionsLocked");
      const captionsBounds = await store.get<CaptionsBounds | null>("captionsBounds");
      const contextScope = await store.get<ContextScopeSetting>("contextScope");
      const contextScopeSticky = await store.get<boolean>("contextScopeSticky");
      const showPostMeetingTranslation = await store.get<boolean>("showPostMeetingTranslation");
      const trayNotifications = await store.get<boolean>("trayNotifications");
      const trayAutoStart = await store.get<boolean>("trayAutoStart");
      const trayStartMinimized = await store.get<boolean>("trayStartMinimized");
      const trayAutoDetectMeeting = await store.get<boolean>("trayAutoDetectMeeting");
      const trayStealthEnabled = await store.get<boolean>("trayStealthEnabled");
      const stealthShortcut = await store.get<string>("stealthShortcut");
      const assistShortcut = await store.get<string>("assistShortcut");
      const captureShortcut = await store.get<string>("captureShortcut");
      const stealthMode = await store.get<boolean>("stealthMode");
      const savedMeetingDetection = await store.get<Partial<MeetingDetectionConfig>>("meetingDetection");
      const meetingDetection = { ...DEFAULT_MEETING_DETECTION, ...(savedMeetingDetection ?? {}) };
      const storedLastModels = await store.get<Record<string, string>>("lastModelByProvider");
      const storedClaudeCliConfig = await store.get<Partial<ClaudeCliConfig>>("claudeCliConfig");
      const claudeCliFallbackPinned = (await store.get<boolean>("claudeCliFallbackPinned")) ?? false;
      const claudeModels = await store.get<ClaudeModelInfo[]>("claudeModels");
      // Absent in configs saved before these settings: every provider is Auto, no extra JSON.
      const llmThinking = normalizeThinkingMap(await store.get<unknown>("llmThinking"));
      const llmExtraRequestJson = normalizeExtraJsonMap(await store.get<unknown>("llmExtraRequestJson"));

      // Last model per provider; seeded from the saved active provider on upgrade.
      const lastModelByProvider: Record<string, string> = { ...(storedLastModels ?? {}) };
      if (llmProvider && llmModel && llmProvider !== "claude_cli" && !lastModelByProvider[llmProvider]) {
        lastModelByProvider[llmProvider] = llmModel;
      }
      // Claude CLI config: saved values over the defaults (tolerates fields
      // added later). Without a saved config the fallback starts as the last
      // active non-CLI provider and its model.
      const claudeCliConfig: ClaudeCliConfig = { ...DEFAULT_CLAUDE_CLI_CONFIG, ...(storedClaudeCliConfig ?? {}) };
      if (!storedClaudeCliConfig && !claudeCliFallbackPinned && llmProvider && isFallbackCandidate(llmProvider)) {
        claudeCliConfig.fallback_provider = llmProvider;
        claudeCliConfig.fallback_model = lastModelByProvider[llmProvider] ?? null;
      }

      // STT migrations, first load only (two windows each run them: they are
      // idempotent). Per-party config and languages, Windows Speech only on
      // Windows, one exclusive engine at a time. Whisper.cpp is a live engine
      // and is no longer switched away. See lib/stt/migrations.ts.
      await meetingAudioWrite;
      const recordingEnabled = await store.get<boolean>("recordingEnabled");
      const meetingAudioConfig = await store.get<MeetingAudioConfig>("meetingAudioConfig");
      let resolvedMeetingConfig = meetingAudioConfig ?? null;
      let resolvedSttProvider = sttProvider;
      if (!alreadyLoaded) {
        const migrated = migrateSttConfig({
          meetingAudioConfig,
          sttProvider,
          sttLanguage,
          micDeviceId,
          systemDeviceId,
          recordingEnabled,
          platform: currentPlatform(),
        });
        resolvedMeetingConfig = migrated.meetingAudioConfig;
        resolvedSttProvider = migrated.sttProvider;
        if (migrated.changed.sttProvider) await store.set("sttProvider", resolvedSttProvider);
        if (migrated.notes.length > 0) console.log(`[configStore] STT migration: ${migrated.notes.join("; ")}`);
      }

      if (resolvedMeetingConfig) {
        // Fill in a local engine's active model for configs saved without one.
        const amp = activeModelPerEngine ?? {};
        for (const party of ["you", "them"] as const) {
          const p: MeetingAudioConfig[typeof party] = resolvedMeetingConfig[party];
          const modelId = LOCAL_MODEL_ENGINES.includes(p.stt_provider) && !p.local_model_id
            ? localModelIdOnSwitch(p.stt_provider, amp, activeWhisperModel ?? null)
            : undefined;
          if (modelId) resolvedMeetingConfig = { ...resolvedMeetingConfig, [party]: { ...p, local_model_id: modelId } };
        }
        if (resolvedMeetingConfig !== meetingAudioConfig) {
          resolvedMeetingConfig = await persistMeetingAudioEdit({
            type: "edit", previous: meetingAudioConfig ?? null, config: resolvedMeetingConfig, migration: true,
          }) ?? resolvedMeetingConfig;
        }
      }

      set((state) => ({
        ...state,
        _loaded: true,
        ...(theme != null && { theme }),
        ...(resolvedSttProvider != null && { sttProvider: resolvedSttProvider }),
        ...(sttLanguage != null && { sttLanguage }),
        ...(llmProvider != null && { llmProvider }),
        ...(llmModel != null && { llmModel }),
        lastModelByProvider,
        llmThinking,
        llmExtraRequestJson,
        claudeCliConfig,
        claudeCliFallbackPinned,
        ...(Array.isArray(claudeModels) && claudeModels.length > 0 && { claudeModels }),
        ...(customLlmBaseUrl != null && { customLlmBaseUrl }),
        ...(customLlmAuthType != null && { customLlmAuthType }),
        ...(micDeviceId !== undefined && { micDeviceId }),
        ...(systemDeviceId !== undefined && { systemDeviceId }),
        ...(recordingEnabled != null && { recordingEnabled }),
        ...(resolvedMeetingConfig != null && meetingAudioState(resolvedMeetingConfig)),
        ...(customPresets != null && { customPresets }),
        ...(autoTrigger != null && { autoTrigger }),
        ...(autoSummary != null && { autoSummary }),
        ...(contextWindowSeconds != null && { contextWindowSeconds }),
        ...(startOnLogin != null && { startOnLogin }),
        ...(dataDirectory != null && { dataDirectory }),
        ...(firstRunCompleted != null && { firstRunCompleted }),
        ...(hotkeys != null && { hotkeys }),
        ...(activeWhisperModel !== undefined && { activeWhisperModel }),
        ...(activeModelPerEngine != null && { activeModelPerEngine }),
        ...(whisperDualPass != null && { whisperDualPass }),
        whisperUseGpu,
        ...(contextStrategy != null && { contextStrategy }),
        ...(verifiedCloudProviders != null && { verifiedCloudProviders }),
        ...(deepgramConfig != null && { deepgramConfig }),
        ...(groqConfig != null && { groqConfig }),
        openaiCompatSttConfig,
        sonioxConfig,
        ...(pauseThresholdMs != null && { pauseThresholdMs }),
        ...(rememberedMeetingSetup !== undefined && { rememberedMeetingSetup: rememberedMeetingSetup ?? null }),
        ...(diarizationEnabled != null && { diarizationEnabled }),
        ...(echoCancellation != null && { echoCancellation }),
        ...(noisePreset !== undefined && { noisePreset: noisePreset ?? null }),
        ...(confidenceThreshold != null && { confidenceThreshold }),
        ...(confidenceHighlightEnabled != null && { confidenceHighlightEnabled }),
        ...(openrouterFavorites != null && { openrouterFavorites }),
        ...(openrouterRecentlyUsed != null && { openrouterRecentlyUsed }),
        transcriptFontSize: transcriptFontSize ?? 13,
        translationFontSize: translationFontSize ?? 12,
        transcriptTextColor: transcriptTextColor ?? "#e4e4e7",
        translationTextColor: translationTextColor ?? "#fbbf24",
        aiResponseTextColor: aiResponseTextColor ?? "#d4d4d8",
        aiResponseFontSize: aiResponseFontSize ?? 12,
        aiResponseLineHeight: aiResponseLineHeight ?? 1.6,
        aiResponseHPad: aiResponseHPad ?? 0,
        aiResponseAlign: (aiResponseAlign as "left" | "center" | "right") ?? "left",
        overlayOpacity: overlayOpacity ?? 0.65,
        captionsEnabled: captionsEnabled ?? DEFAULT_CAPTIONS_SETTINGS.captionsEnabled,
        captionsParties: captionsParties ?? DEFAULT_CAPTIONS_SETTINGS.captionsParties,
        captionsShow: captionsShow ?? DEFAULT_CAPTIONS_SETTINGS.captionsShow,
        captionsFontSize: captionsFontSize ?? DEFAULT_CAPTIONS_SETTINGS.captionsFontSize,
        captionsTranslationFontSize: captionsTranslationFontSize ?? DEFAULT_CAPTIONS_SETTINGS.captionsTranslationFontSize,
        captionsTextColor: captionsTextColor ?? DEFAULT_CAPTIONS_SETTINGS.captionsTextColor,
        captionsTranslationColor: captionsTranslationColor ?? DEFAULT_CAPTIONS_SETTINGS.captionsTranslationColor,
        captionsBgOpacity: captionsBgOpacity ?? DEFAULT_CAPTIONS_SETTINGS.captionsBgOpacity,
        captionsCueCount: captionsCueCount ?? DEFAULT_CAPTIONS_SETTINGS.captionsCueCount,
        captionsFadeSeconds: captionsFadeSeconds ?? DEFAULT_CAPTIONS_SETTINGS.captionsFadeSeconds,
        captionsLocked: captionsLocked ?? DEFAULT_CAPTIONS_SETTINGS.captionsLocked,
        captionsBounds: captionsBounds ?? DEFAULT_CAPTIONS_SETTINGS.captionsBounds,
        contextScope: normalizeContextScope(contextScope),
        contextScopeSticky: contextScopeSticky ?? true,
        sttLanguage: sttLanguage ?? "en-US",
        showPostMeetingTranslation: showPostMeetingTranslation ?? true,
        ...(trayNotifications != null && { trayNotifications }),
        ...(trayAutoStart != null && { trayAutoStart }),
        ...(trayStartMinimized != null && { trayStartMinimized }),
        ...(trayAutoDetectMeeting != null && { trayAutoDetectMeeting }),
        ...(trayStealthEnabled != null && { trayStealthEnabled }),
        ...(stealthShortcut != null && { stealthShortcut }),
        ...(assistShortcut != null && { assistShortcut }),
        ...(captureShortcut != null && { captureShortcut }),
        ...(stealthMode != null && { stealthMode }),
        meetingDetection,
      }));

      // Set up cross-window sync: when another window changes the store,
      // update this window's Zustand state automatically.
      if (!watchingConfig) {
        watchingConfig = true;
        for (const key of SYNCED_CONFIG_KEYS) {
          void store.onKeyChange<ConfigState[typeof key]>(key, (val) => {
            if (val != null) set({ [key]: val });
          });
        }
        for (const key of NULLABLE_SYNCED_CONFIG_KEYS) {
          void store.onKeyChange<ConfigState[typeof key]>(key, (val) => {
            if (val !== undefined) set({ [key]: val });
          });
        }
        void store.onKeyChange("recordingEnabled", () => {
          if (!get().meetingAudioConfig) {
            void refreshSavedMeetingAudioConfig().catch((error) =>
              console.error("[configStore] Failed to refresh meeting audio settings:", error),
            );
          }
        });
        for (const key of CONFIG_LIST_KEYS) {
          void store.onKeyChange<ConfigState[typeof key]>(key, (val) => {
            listChanges.set(key, (listChanges.get(key) ?? 0) + 1);
            if (!listWrites.has(key)) applySavedList(key, val);
          }).then(() => refreshSavedList(key)).catch((error) =>
            console.error(`[configStore] Failed to follow "${key}":`, error),
          );
        }
        void store.onKeyChange<Partial<GroqConfig>>("groqConfig", (val) => {
          if (val != null) set({ groqConfig: withDefaults(DEFAULT_GROQ_CONFIG, val) });
        });
        void store.onKeyChange("meetingAudioConfig", () => {
          // A delayed notification can describe an old value. Read the shared store.
          void refreshSavedMeetingAudioConfig().catch((error) =>
            console.error("[configStore] Failed to refresh meeting audio settings:", error),
          );
        }).then(refreshSavedMeetingAudioConfig).catch((error) =>
          console.error("[configStore] Failed to follow meeting audio settings:", error),
        );
        void store.onKeyChange<Partial<DeepgramConfig>>("deepgramConfig", (val) => {
          if (val != null) set({ deepgramConfig: withDefaults(DEFAULT_DEEPGRAM_CONFIG, val) });
        });
        void store.onKeyChange<Partial<ClaudeCliConfig>>("claudeCliConfig", (val) => {
          if (val != null) set({ claudeCliConfig: withDefaults(DEFAULT_CLAUDE_CLI_CONFIG, val) });
        });
        void store.onKeyChange<ClaudeModelInfo[]>("claudeModels", (val) => {
          if (Array.isArray(val) && val.length > 0) set({ claudeModels: val });
        });
        void store.onKeyChange<unknown>("llmThinking", (val) => { set({ llmThinking: normalizeThinkingMap(val) }); });
        void store.onKeyChange<unknown>("llmExtraRequestJson", (val) => {
          set({ llmExtraRequestJson: normalizeExtraJsonMap(val) });
        });
        void store.onKeyChange<ContextScopeSetting>("contextScope", (val) => {
          if (val != null) set({ contextScope: normalizeContextScope(val) });
        });
        void store.onKeyChange<Partial<MeetingDetectionConfig>>("meetingDetection", (val) => {
          if (val != null) set({ meetingDetection: withDefaults(DEFAULT_MEETING_DETECTION, val) });
        });
        // The window that changed these already pushed them to the backend.
        void store.onKeyChange<Partial<OpenAICompatSttConfig>>("openaiCompatSttConfig", (val) => {
          if (val != null) set({ openaiCompatSttConfig: withDefaults(DEFAULT_OPENAI_COMPAT_STT_CONFIG, val) });
        });
        void store.onKeyChange<Partial<SonioxConfig>>("sonioxConfig", (val) => {
          if (val != null) set({ sonioxConfig: normalizeSonioxConfig(val) });
        });
      }

      // The backend detector stays idle until it has the saved settings.
      pushMeetingDetection(meetingDetection);

      // The backend already restored it natively at startup; this re-applies it
      // and, if the windows can't be hidden, shows the setting as off.
      if (stealthMode) {
        import("../lib/ipc").then(({ setStealthMode: applyStealthMode }) =>
          applyStealthMode(true).catch((e) => {
            console.warn("[configStore] Failed to restore stealth mode:", e);
            set({ stealthMode: false });
          }),
        );
      }

      // Sync persisted STT language to Rust backend on startup.
      const loadedSttLanguage = sttLanguage ?? "en-US";
      import("../lib/ipc").then(({ setSTTLanguage: setBackendSTTLanguage }) =>
        setBackendSTTLanguage(loadedSttLanguage)
          .catch((e) => console.warn("[configStore] Failed to sync STT language on load:", e))
      );

      // Sync persisted dual-pass config to Rust backend on startup.
      // The Rust side starts with DualPassConfig::default(); this pushes saved values.
      const loadedDualPass = whisperDualPass ?? { shortChunkSecs: 1.0, longChunkSecs: 3.0, pauseSecs: 1.5 };
      import("../lib/ipc").then(({ updateWhisperDualPassConfig }) =>
        updateWhisperDualPassConfig(
          loadedDualPass.shortChunkSecs,
          loadedDualPass.longChunkSecs,
          loadedDualPass.pauseSecs,
        ).catch((e) => console.warn("[configStore] Failed to sync dual-pass config on load:", e))
      );

      // Sync persisted Deepgram config to Rust backend on startup.
      const loadedDgConfig = deepgramConfig ?? DEFAULT_DEEPGRAM_CONFIG;
      import("../lib/ipc").then(({ updateDeepgramConfig }) =>
        updateDeepgramConfig(loadedDgConfig)
          .catch((e) => console.warn("[configStore] Failed to sync Deepgram config on load:", e))
      );

      // Sync persisted Groq config to Rust backend on startup.
      const loadedGroqConfig = groqConfig ?? DEFAULT_GROQ_CONFIG;
      import("../lib/ipc").then(({ updateGroqConfig }) =>
        updateGroqConfig(loadedGroqConfig)
          .catch((e) => console.warn("[configStore] Failed to sync Groq config on load:", e))
      );

      // Sync the remote STT and Soniox settings (the backend starts with the defaults).
      pushOpenAICompatSttConfig(openaiCompatSttConfig);
      pushSonioxConfig(sonioxConfig);
      if (!whisperUseGpu) pushWhisperUseGpu(false);

      // Sync persisted pause threshold to Rust backend on startup.
      const loadedPauseThreshold = pauseThresholdMs ?? 3000;
      import("../lib/ipc").then(({ setPauseThreshold }) =>
        setPauseThreshold(loadedPauseThreshold)
          .catch((e) => console.warn("[configStore] Failed to sync pause threshold on load:", e))
      );

      // Sync echo cancellation to the backend (it starts on).
      import("../lib/ipc").then(({ setEchoCancellation }) =>
        setEchoCancellation(echoCancellation ?? true)
          .catch((e) => console.warn("[configStore] Failed to sync echo cancellation on load:", e))
      );

      // Sync the Claude CLI config to the backend (it starts with the defaults
      // and keeps the config in memory only).
      pushClaudeCliConfig(claudeCliConfig);
      // ...and the saved model catalog, so effort is clamped even before (or
      // without) this start's probe. A fresher probe answer always wins.
      if (Array.isArray(claudeModels) && claudeModels.length > 0) {
        import("../lib/ipc").then(({ seedClaudeCliModels }) =>
          seedClaudeCliModels(claudeModels).catch((e) =>
            console.warn("[configStore] Failed to seed the Claude model list:", e),
          ),
        );
      }

      // Sync persisted LLM provider + model to Rust backend on startup.
      // The Rust side starts with Ollama as default; this pushes the user's saved provider.
      // Claude CLI ignores the model; its slot carries the Fast model.
      void enqueueProviderChange(async () => {
        const { llmProvider: provider } = useConfigStore.getState();
        const { setLLMProvider: ipcSetLLM, setActiveModel: ipcSetModel } = await import("../lib/ipc");
        const config = await storedProviderConfig(provider);
        if (useConfigStore.getState().llmProvider !== provider) return;
        await ipcSetLLM(config);
        const latest = useConfigStore.getState();
        const model = provider === "claude_cli" ? latest.claudeCliConfig.fast_model : latest.llmModel;
        if (latest.llmProvider === provider && model) await ipcSetModel(provider, model);
      }).catch((e) => console.warn("[configStore] Failed to sync LLM to backend:", e));

      console.log("[configStore] Config loaded from store (with cross-window sync)");
    } catch (err) {
      console.error("[configStore] Failed to load config:", err);
      set({ _loaded: true });
    }
  },
}));

const CAPTIONS_KEYS = Object.keys(DEFAULT_CAPTIONS_SETTINGS) as (keyof CaptionsSettings)[];

/**
 * The caption window's own way in: it reads only the caption strip's settings
 * (SPEC 3.2) and follows changes other windows make to them. Unlike
 * `loadConfig` it pushes nothing to the backend and replays nothing (speech
 * recognition, models, meeting detection, stealth): that window does not run
 * the app. Resolves with a function that stops following.
 */
export async function loadCaptionsSettings(): Promise<() => void> {
  const store = await getStore();
  // Followed first, so a change made while the values are read is not missed.
  const stops = await Promise.all(
    CAPTIONS_KEYS.map((key) =>
      store.onKeyChange<unknown>(key, (val) => {
        // Null is a value for the bounds (back to the default place); for the others it means "unset".
        if (key === "captionsBounds" ? val === undefined : val == null) return;
        useConfigStore.setState({ [key]: val } as Partial<ConfigState>);
      }),
    ),
  );
  const values: Partial<CaptionsSettings> = {};
  for (const key of CAPTIONS_KEYS) {
    const saved = await store.get<unknown>(key);
    Object.assign(values, { [key]: saved ?? DEFAULT_CAPTIONS_SETTINGS[key] });
  }
  useConfigStore.setState(values);
  return () => stops.forEach((stop) => stop());
}
