// Two windows (launcher + overlay) each have their own configStore. They meet
// in the plugin-store: a write in one window emits `store://change` to every
// window, and `onKeyChange` applies it. This models that with one shared map
// and a broadcast to every window's listeners.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultMeetingAudioConfig } from "../lib/stt/migrations";
import type { MeetingAudioConfig, MeetingAudioConfigMutation } from "../lib/types";
import { applyPreset, BUILT_IN_PRESETS } from "../settings/presets";
import { mockMeetingAudioConfigMutation } from "../test/mockMeetingAudioConfig";

const saved = vi.hoisted(() => new Map<string, unknown>());
const keyListeners = vi.hoisted(() => [] as Array<{ key: string; cb: (v: unknown) => void }>);
const delayedAudioEvents = vi.hoisted(() => ({ paused: false, values: [] as unknown[] }));
const invoke = vi.hoisted(() => vi.fn(async (_cmd: string, _args?: unknown): Promise<unknown> => null));
let beforeAudioMigration: (() => Promise<void>) | undefined;
/** Runs, then fails, the next meeting audio write (the native command errors). */
let failingAudioWrite: (() => Promise<void>) | undefined;

function writeSetting(key: string, value: unknown) {
  saved.set(key, structuredClone(value));
  // Like the Rust side: every window (the writer included) hears the change.
  if (key === "meetingAudioConfig" && delayedAudioEvents.paused) {
    delayedAudioEvents.values.push(structuredClone(value));
    return;
  }
  for (const l of keyListeners) if (l.key === key) l.cb(structuredClone(value));
}

vi.mock("@tauri-apps/plugin-store", () => ({
  load: async () => ({
    get: async (key: string) => saved.get(key),
    set: async (key: string, value: unknown) => writeSetting(key, value),
    onKeyChange: async (key: string, cb: (v: unknown) => void) => {
      keyListeners.push({ key, cb });
      return () => {};
    },
  }),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (cmd: string, args?: unknown) => {
    if (cmd !== "mutate_meeting_audio_config") return invoke(cmd, args);
    const { mutation } = args as { mutation: MeetingAudioConfigMutation };
    if (failingAudioWrite) {
      const before = failingAudioWrite;
      failingAudioWrite = undefined;
      await before();
      throw new Error("The settings store is unavailable");
    }
    if (mutation.type === "edit" && mutation.migration && beforeAudioMigration) {
      const before = beforeAudioMigration;
      beforeAudioMigration = undefined;
      await before();
    }
    return mockMeetingAudioConfigMutation(saved, args, writeSetting);
  },
}));

/** A window: a fresh module graph (own Zustand store) that has loaded its config. */
async function openWindow() {
  vi.resetModules();
  const { useConfigStore } = await import("./configStore");
  await useConfigStore.getState().loadConfig();
  return useConfigStore;
}

describe("configStore: active LLM across windows", () => {
  beforeEach(() => {
    saved.clear();
    keyListeners.length = 0;
    invoke.mockClear();
    saved.set("llmProvider", "ollama");
    saved.set("llmModel", "llama3.2");
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("a provider set in one window reaches the other", async () => {
    const launcher = await openWindow();
    const overlay = await openWindow();
    expect(overlay.getState().llmProvider).toBe("ollama");

    launcher.getState().setLLMProvider("claude_cli");
    launcher.getState().setLLMModel("haiku", "claude_cli");

    await vi.waitFor(() => expect(overlay.getState().llmProvider).toBe("claude_cli"));
    expect(overlay.getState().llmModel).toBe("haiku");
  });

  it("preserves provider verifications made independently in two windows", async () => {
    invoke.mockImplementation(async (command, args) => {
      if (command === "mutate_config_list") {
        const { key, mutation } = args as { key: string; mutation: { item: string } };
        const values = Array.from(new Set([...(saved.get(key) as string[] | undefined ?? []), mutation.item]));
        saved.set(key, values);
        for (const { key: changedKey, cb } of keyListeners) if (key === changedKey) cb([...values]);
      }
      return null;
    });
    try {
      const launcher = await openWindow();
      const overlay = await openWindow();
      await Promise.all([
        launcher.getState().setCloudProviderVerified("deepgram", true),
        overlay.getState().setCloudProviderVerified("openrouter", true),
      ]);
      const expected = ["deepgram", "openrouter"];
      expect(saved.get("verifiedCloudProviders")).toEqual(expected);
      await vi.waitFor(() => expect(launcher.getState().verifiedCloudProviders).toEqual(expected));
      await vi.waitFor(() => expect(overlay.getState().verifiedCloudProviders).toEqual(expected));
    } finally {
      invoke.mockResolvedValue(null);
    }
  });

  it("the Claude model catalog fetched by the launcher reaches the overlay and the next start", async () => {
    const launcher = await openWindow();
    const overlay = await openWindow();
    expect(overlay.getState().claudeModels).toBeNull();
    const catalog = [
      {
        value: "haiku",
        resolved_model: "claude-haiku-4-5-20251001",
        display_name: "Haiku 4.5",
        description: "",
        supports_effort: false,
        effort_levels: [],
      },
    ];
    launcher.getState().setClaudeModels(catalog);
    await vi.waitFor(() => expect(overlay.getState().claudeModels).toEqual(catalog));
    const nextStart = await openWindow();
    expect(nextStart.getState().claudeModels).toEqual(catalog);
  });

  it("the transcript scope picked in the overlay reaches the launcher and the next start", async () => {
    const launcher = await openWindow();
    const overlay = await openWindow();
    expect(overlay.getState().contextScope).toEqual({ kind: "default", minutes: 5 });
    expect(overlay.getState().contextScopeSticky).toBe(true);

    overlay.getState().setContextScope({ kind: "minutes", minutes: 10 });
    overlay.getState().setContextScopeSticky(false);
    await vi.waitFor(() => expect(launcher.getState().contextScope).toEqual({ kind: "minutes", minutes: 10 }));
    expect(launcher.getState().contextScopeSticky).toBe(false);

    const nextStart = await openWindow();
    expect(nextStart.getState().contextScope).toEqual({ kind: "minutes", minutes: 10 });
    expect(nextStart.getState().contextScopeSticky).toBe(false);
  });

  it("a malformed saved scope falls back to the default", async () => {
    saved.set("contextScope", { kind: "bogus", minutes: 3 });
    const w = await openWindow();
    expect(w.getState().contextScope).toEqual({ kind: "default", minutes: 5 });
  });

  it("activating in either window updates the backend and both windows", async () => {
    const launcher = await openWindow();
    const overlay = await openWindow();

    // Settings (launcher) → Claude.
    await launcher.getState().activateLLMProvider("claude_cli");
    expect(invoke).toHaveBeenCalledWith("set_llm_provider", { provider: JSON.stringify({ provider_type: "claude_cli" }) });
    expect(invoke).toHaveBeenCalledWith("set_active_model", { provider: "claude_cli", modelId: "haiku" });
    await vi.waitFor(() => expect(overlay.getState().llmProvider).toBe("claude_cli"));
    expect(launcher.getState().verifiedCloudProviders).toContain("claude_cli");

    // Footer (overlay) → back to Ollama with its last model.
    await overlay.getState().activateLLMProvider("ollama");
    await vi.waitFor(() => expect(launcher.getState().llmProvider).toBe("ollama"));
    expect(launcher.getState().llmModel).toBe("llama3.2");
    expect(invoke).toHaveBeenLastCalledWith("set_active_model", { provider: "ollama", modelId: "llama3.2" });
  });
});

describe("configStore: Deepgram and local model picks across windows", () => {
  beforeEach(() => {
    saved.clear();
    keyListeners.length = 0;
    invoke.mockClear();
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("a Deepgram model changed in one window reaches the other", async () => {
    const launcher = await openWindow();
    const overlay = await openWindow();
    const next = { ...launcher.getState().deepgramConfig, model: "nova-2" };
    launcher.getState().setDeepgramConfig(next);
    await vi.waitFor(() => expect(overlay.getState().deepgramConfig.model).toBe("nova-2"));
  });

  it("the active model of an engine reaches the other window", async () => {
    const launcher = await openWindow();
    const overlay = await openWindow();
    launcher.getState().setActiveModelForEngine("parakeet_tdt", "parakeet-v3");
    await vi.waitFor(() => expect(overlay.getState().activeModelPerEngine.parakeet_tdt).toBe("parakeet-v3"));
  });
});

describe("configStore: meeting recording across windows", () => {
  beforeEach(() => {
    saved.clear();
    keyListeners.length = 0;
    invoke.mockClear();
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    beforeAudioMigration = undefined;
    failingAudioWrite = undefined;
    delayedAudioEvents.paused = false;
    delayedAudioEvents.values.length = 0;
    vi.restoreAllMocks();
  });

  it.each([true, false])("keeps recording set to %s when config is reloaded", async (enabled) => {
    saved.set("meetingAudioConfig", { ...defaultMeetingAudioConfig("macos", "en-US"), recording_enabled: !enabled });
    const launcher = await openWindow();

    launcher.getState().setRecordingEnabled(enabled);
    await vi.waitFor(() => expect(saved.get("recordingEnabled")).toBe(enabled));
    await launcher.getState().loadConfig();
    expect(launcher.getState().recordingEnabled).toBe(enabled);

    const restarted = await openWindow();
    expect(restarted.getState().meetingAudioConfig?.recording_enabled).toBe(enabled);
  });

  it("keeps recording when another window saves a language change", async () => {
    const launcher = await openWindow();
    const overlay = await openWindow();
    launcher.getState().setRecordingEnabled(true);
    await vi.waitFor(() => expect(overlay.getState().recordingEnabled).toBe(true));

    const config = overlay.getState().meetingAudioConfig as MeetingAudioConfig;
    overlay.getState().setMeetingAudioConfig({ ...config, them: { ...config.them, language: "zh-CN" } });
    await vi.waitFor(() => expect(launcher.getState().meetingAudioConfig?.them.language).toBe("zh-CN"));

    expect(launcher.getState().recordingEnabled).toBe(true);
    expect(overlay.getState().meetingAudioConfig?.recording_enabled).toBe(true);
  });

  it("rereads the saved config after a failed write, with the other window's change", async () => {
    saved.set("meetingAudioConfig", { ...defaultMeetingAudioConfig("macos", "en-US"), recording_enabled: false });
    const launcher = await openWindow();
    const overlay = await openWindow();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const config = overlay.getState().meetingAudioConfig as MeetingAudioConfig;
    failingAudioWrite = async () => {
      // The overlay's change lands while the launcher's write is queued.
      overlay.getState().setMeetingAudioConfig({ ...config, them: { ...config.them, language: "zh-CN" } });
      await vi.waitFor(() => expect((saved.get("meetingAudioConfig") as MeetingAudioConfig).them.language).toBe("zh-CN"));
    };

    launcher.getState().setMeetingAudioConfig({ ...config, you: { ...config.you, language: "de-DE" } });

    await vi.waitFor(() => expect(launcher.getState().meetingAudioConfig?.them.language).toBe("zh-CN"));
    expect(launcher.getState().meetingAudioConfig?.you.language).toBe(config.you.language);
  });

  it("gives the per-party config precedence over a legacy recording key change", async () => {
    saved.set("meetingAudioConfig", { ...defaultMeetingAudioConfig("macos", "en-US"), recording_enabled: true });
    const launcher = await openWindow();

    saved.set("recordingEnabled", false);
    for (const { key, cb } of keyListeners) if (key === "recordingEnabled") cb(false);

    expect(launcher.getState().recordingEnabled).toBe(true);
  });

  it("fills in a missing party language if another window only toggles recording during load", async () => {
    const overlay = await openWindow();
    const oldConfig = defaultMeetingAudioConfig("macos", "en-US");
    delete oldConfig.them.language;
    saved.set("meetingAudioConfig", oldConfig);
    const stored = () => saved.get("meetingAudioConfig") as MeetingAudioConfig;
    beforeAudioMigration = async () => {
      expect(stored().them.language).toBeUndefined();
      overlay.getState().setRecordingEnabled(true);
      await vi.waitFor(() => expect(stored().recording_enabled).toBe(true));
    };

    const launcher = await openWindow();

    const migrated = { recording_enabled: true, them: { language: "en-US" } };
    expect(stored()).toMatchObject(migrated);
    expect(launcher.getState().meetingAudioConfig).toMatchObject(migrated);
    await vi.waitFor(() => expect(overlay.getState().meetingAudioConfig).toMatchObject(migrated));
  });

  it.each(["language", "recording"])("keeps both changes when %s is saved before the other window hears about it", async (first) => {
    saved.set("meetingAudioConfig", defaultMeetingAudioConfig("macos", "en-US"));
    const launcher = await openWindow();
    const overlay = await openWindow();
    delayedAudioEvents.paused = true;
    const stored = () => saved.get("meetingAudioConfig") as MeetingAudioConfig;
    const changeLanguage = () => {
      const config = overlay.getState().meetingAudioConfig as MeetingAudioConfig;
      overlay.getState().setMeetingAudioConfig({ ...config, them: { ...config.them, language: "zh-CN" } });
    };
    const enableRecording = () => launcher.getState().setRecordingEnabled(true);
    if (first === "language") {
      changeLanguage();
      await vi.waitFor(() => expect(stored().them.language).toBe("zh-CN"));
      expect(launcher.getState().meetingAudioConfig?.them.language).toBe("en-US");
      enableRecording();
      await vi.waitFor(() => expect(stored().recording_enabled).toBe(true));
    } else {
      enableRecording();
      await vi.waitFor(() => expect(stored().recording_enabled).toBe(true));
      expect(overlay.getState().recordingEnabled).toBe(false);
      changeLanguage();
      await vi.waitFor(() => expect(stored().them.language).toBe("zh-CN"));
    }

    expect(stored()).toMatchObject({ recording_enabled: true, them: { language: "zh-CN" } });
    for (const value of delayedAudioEvents.values.slice().reverse()) {
      for (const { key, cb } of keyListeners) if (key === "meetingAudioConfig") cb(structuredClone(value));
    }
    for (const window of [launcher, overlay]) {
      await vi.waitFor(() => expect(window.getState().meetingAudioConfig).toEqual(stored()));
    }
  });

  it.each(["you", "them"] as const)("gives the later window the exclusive engine when %s selected it first", async (first) => {
    const base = defaultMeetingAudioConfig("macos", "en-US");
    base.you.stt_provider = "whisper_cpp";
    base.them.is_input_device = true;
    saved.set("meetingAudioConfig", base);
    const launcher = await openWindow();
    const overlay = await openWindow();
    delayedAudioEvents.paused = true;

    const stored = () => saved.get("meetingAudioConfig") as MeetingAudioConfig;
    const chooseWebSpeech = (window: typeof launcher, party: "you" | "them") => {
      const previous = window.getState().meetingAudioConfig!;
      window.getState().setMeetingAudioConfig({
        ...previous,
        [party]: { ...previous[party], stt_provider: "web_speech", local_model_id: undefined },
        preset_name: null,
      });
    };
    const last = first === "you" ? "them" : "you";
    chooseWebSpeech(launcher, first);
    await vi.waitFor(() => expect(stored()[first].stt_provider).toBe("web_speech"));
    expect(overlay.getState().meetingAudioConfig?.[first].stt_provider).toBe("whisper_cpp");
    chooseWebSpeech(overlay, last);

    await vi.waitFor(() => expect(stored()[last].stt_provider).toBe("web_speech"));
    expect(stored()[first].stt_provider).toBe("whisper_cpp");
  });

  it("reapplies all preset engines after another window changed one and enabled recording", async () => {
    const free = BUILT_IN_PRESETS.find(({ id }) => id === "free")!;
    const base = defaultMeetingAudioConfig("macos", "zh-CN");
    base.them.native_translation = { mode: "off", target_language: "fr-FR" };
    base.audio_mode = "online";
    saved.set("meetingAudioConfig", { ...applyPreset(free, [], base), preset_name: null });
    const launcher = await openWindow();
    const overlay = await openWindow();
    delayedAudioEvents.paused = true;

    const initial = overlay.getState().meetingAudioConfig!;
    overlay.getState().setMeetingAudioConfig({ ...initial, them: { ...initial.them, stt_provider: "soniox" } });
    overlay.getState().setRecordingEnabled(true);
    const stored = () => saved.get("meetingAudioConfig") as MeetingAudioConfig;
    await vi.waitFor(() => expect(stored()).toMatchObject({ recording_enabled: true, them: { stt_provider: "soniox" } }));

    const stale = launcher.getState().meetingAudioConfig!;
    expect(stale.them.stt_provider).toBe("parakeet_tdt");
    launcher.getState().setMeetingAudioConfig(applyPreset(free, [], stale));

    await vi.waitFor(() => expect(stored().preset_name).toBe("Free"));
    expect(stored()).toMatchObject({
      recording_enabled: true,
      audio_mode: "online",
      you: { stt_provider: "web_speech", language: "zh-CN" },
      them: { stt_provider: "parakeet_tdt", language: "zh-CN", native_translation: { target_language: "fr-FR" } },
    });
  });
});

describe("configStore: stealth mode and the custom endpoint across windows", () => {
  beforeEach(() => {
    saved.clear();
    keyListeners.length = 0;
    invoke.mockReset();
    invoke.mockImplementation(async () => null);
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("stealth mode applies to the backend, reaches the other window and is restored on the next start", async () => {
    const launcher = await openWindow();
    const overlay = await openWindow();
    await launcher.getState().setStealthMode(true);
    expect(invoke).toHaveBeenCalledWith("set_stealth_mode", { enabled: true });
    await vi.waitFor(() => expect(overlay.getState().stealthMode).toBe(true));

    invoke.mockClear();
    await openWindow();
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("set_stealth_mode", { enabled: true }));
  });

  it("a refused stealth change leaves the setting as it was", async () => {
    const launcher = await openWindow();
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "set_stealth_mode") throw new Error("not supported");
      return null;
    });
    await expect(launcher.getState().setStealthMode(true)).rejects.toThrow("not supported");
    expect(launcher.getState().stealthMode).toBe(false);
    expect(saved.has("stealthMode")).toBe(false);
  });

  it("activating the custom provider sends the saved endpoint and token", async () => {
    const launcher = await openWindow();
    launcher.getState().setCustomLlmConfig("http://localhost:8000/v1", "bearer");
    invoke.mockImplementation(async (cmd: string) => (cmd === "get_api_key" ? "tok" : null));
    await launcher.getState().activateLLMProvider("custom", { model: "m" });
    expect(invoke).toHaveBeenCalledWith("set_llm_provider", {
      provider: JSON.stringify({ provider_type: "custom", base_url: "http://localhost:8000/v1", auth_type: "bearer", auth_value: "tok" }),
    });
  });
});
