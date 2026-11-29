import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { LLMProviderType, Meeting } from "../lib/types";

const shortcuts = vi.hoisted(() => new Map<string, (event: { state: string }) => void>());
const shortcutCalls = vi.hoisted(() => [] as Array<["register" | "unregister", string]>);
const registrationControl = vi.hoisted(() => ({
  failKey: "", pendingKey: "", duplicateError: "", release: null as (() => void) | null,
}));
const captureFailure = vi.hoisted(() => ({ message: "" }));
const registerFailure = vi.hoisted(() => ({ key: "" }));
const emitted = vi.hoisted(() => [] as Array<[string, unknown]>);
const overlayWindow = vi.hoisted(() => ({ visible: false }));
const invoked = vi.hoisted(() => [] as Array<[string, Record<string, unknown> | undefined]>);
const backendMeeting = vi.hoisted(() => ({ id: null as string | null }));
vi.mock("@tauri-apps/plugin-global-shortcut", () => ({
  register: async (key: string, handler: (event: { state: string }) => void) => {
    shortcutCalls.push(["register", key]);
    if (key === registrationControl.failKey) throw new Error("shortcut is occupied");
    if (key === registerFailure.key) throw new Error("already registered");
    if (registrationControl.duplicateError && shortcuts.has(key)) throw registrationControl.duplicateError;
    if (key === registrationControl.pendingKey) await new Promise<void>((resolve) => { registrationControl.release = resolve; });
    shortcuts.set(key, handler);
  },
  unregister: async (key: string) => {
    shortcutCalls.push(["unregister", key]);
    shortcuts.delete(key);
  },
  isRegistered: async (key: string) => shortcuts.has(key),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async () => () => {},
  emit: async (event: string, payload?: unknown) => { emitted.push([event, payload]); },
}));
vi.mock("@tauri-apps/plugin-store", () => ({
  load: async () => ({ set: async () => {}, get: async () => undefined }),
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (command: string, args?: Record<string, unknown>) => {
    invoked.push([command, args]);
    if (command === "start_capture" && captureFailure.message) throw captureFailure.message;
    if (command === "get_active_meeting_id") return backendMeeting.id;
    if (command === "list_meetings") return "[]";
    if (command === "start_meeting") {
      if (backendMeeting.id) throw new Error("A meeting is already underway");
      const meeting: Meeting = {
        id: "shortcut-meeting", title: "Shortcut meeting", start_time: "2026-10-24T00:00:00Z",
        end_time: null, duration_seconds: null, transcript: [], ai_interactions: [],
        summary: null, config_snapshot: null,
      };
      return JSON.stringify(meeting);
    }
    return null;
  },
}));

const stores: Array<{ getState: () => { stopTimer: () => void } }> = [];

async function mountWindow(
  label: "launcher" | "overlay",
  { configLoaded = true, stealthShortcut = "" } = {},
) {
  // Static imports would share Zustand stores across the simulated webviews.
  vi.resetModules();
  vi.doMock("@tauri-apps/api/webviewWindow", () => ({
    getCurrentWebviewWindow: () => ({ label }),
    WebviewWindow: { getByLabel: async (label: string) => label === "overlay" ? {
      isVisible: async () => overlayWindow.visible,
      isMinimized: async () => false,
      hide: async () => { overlayWindow.visible = false; },
    } : null },
  }));
  const { useGlobalShortcut } = await import("./useGlobalShortcut");
  const { useMeetingStore } = await import("../stores/meetingStore");
  const { useConfigStore } = await import("../stores/configStore");
  useConfigStore.setState({ _loaded: configLoaded, stealthShortcut, meetingAudioConfig: null });
  stores.push(useMeetingStore);
  renderHook(() => useGlobalShortcut());
  if (label === "launcher") await waitFor(() => expect(shortcuts.has("CmdOrCtrl+,")).toBe(true));
  return useMeetingStore;
}

beforeEach(() => {
  invoked.length = 0;
  emitted.length = 0;
  overlayWindow.visible = false;
  backendMeeting.id = null;
  shortcuts.clear();
  shortcutCalls.length = 0;
  captureFailure.message = "";
  registrationControl.failKey = "";
  registrationControl.pendingKey = "";
  registrationControl.duplicateError = "";
  registrationControl.release = null;
  registerFailure.key = "";
});
afterEach(() => {
  cleanup();
  for (const store of stores.splice(0)) store.getState().stopTimer();
  vi.restoreAllMocks();
});

it("starts recording in the launcher that owns Web Speech when the overlay loads last", async () => {
  const launcher = await mountWindow("launcher");
  const installed = new Map(shortcuts);
  const overlay = await mountWindow("overlay");
  expect(shortcuts).toEqual(installed);

  await act(async () => { shortcuts.get("CmdOrCtrl+M")!({ state: "Pressed" }); });
  await waitFor(() => expect(launcher.getState().isRecording || overlay.getState().isRecording).toBe(true));
  await waitFor(() => expect(launcher.getState().isRecording).toBe(true));
  expect(launcher.getState().activeMeeting?.id).toBe("shortcut-meeting");
  expect(overlay.getState().isRecording).toBe(false);
});

it("ends the backend meeting with Cmd+M after the launcher reloads", async () => {
  const meetingId = "meeting-before-reload";
  backendMeeting.id = meetingId;
  const launcher = await mountWindow("launcher");
  expect(launcher.getState().activeMeeting).toBeNull();

  await act(async () => { shortcuts.get("CmdOrCtrl+M")!({ state: "Pressed" }); });
  await waitFor(() => expect(invoked).toContainEqual(["end_meeting", { meetingId }]));
  expect(invoked).toContainEqual(["stop_capture", { keepRecording: false, expectedMeetingId: meetingId }]);
  expect(invoked.some(([command]) => command === "start_meeting")).toBe(false);
  expect(emitted).toContainEqual(["nexq:meeting_ended", { meetingId, window: "launcher" }]);
});

it("opens Settings in whichever meeting window is visible", async () => {
  const launcher = await mountWindow("launcher");
  await mountWindow("overlay");
  overlayWindow.visible = true;
  await act(async () => { shortcuts.get("CmdOrCtrl+,")!({ state: "Pressed" }); });
  expect(emitted).toContainEqual(["nexq:toggle_overlay_settings", undefined]);
  expect(launcher.getState().currentView).toBe("launcher");

  overlayWindow.visible = false;
  await act(async () => { shortcuts.get("CmdOrCtrl+,")!({ state: "Pressed" }); });
  expect(launcher.getState().currentView).toBe("settings");
});

it("keeps Space on a focused button available for normal activation", async () => {
  const launcher = await mountWindow("launcher");
  act(() => launcher.setState({ activeMeeting: { id: "m" } as Meeting }));
  const button = document.createElement("button");
  document.body.append(button);
  try {
    const key = new KeyboardEvent("keydown", { code: "Space", bubbles: true, cancelable: true });
    await act(async () => { button.dispatchEvent(key); });
    expect(key.defaultPrevented).toBe(false);
    expect(invoked.some(([command]) => command === "generate_assist")).toBe(false);
  } finally {
    button.remove();
  }
});

it("reports denied audio capture while retaining the created meeting", async () => {
  captureFailure.message = "System audio recording permission denied";
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const launcher = await mountWindow("launcher");
  await act(async () => { shortcuts.get("CmdOrCtrl+M")!({ state: "Pressed" }); });
  await waitFor(() => expect(launcher.getState().isRecording).toBe(true));
  // Every window is told (the overlay is the one on screen).
  await waitFor(() => expect(emitted).toEqual(expect.arrayContaining([
    ["capture_warning", expect.stringContaining("System audio recording permission denied")],
  ])));
  expect(launcher.getState().activeMeeting?.id).toBe("shortcut-meeting");
});

it("a number key stops a running automatic answer and runs what you asked for", async () => {
  const useMeetingStore = await mountWindow("overlay");
  useMeetingStore.setState({ activeMeeting: { id: "m" } as Meeting });
  const { useStreamStore } = await import("../stores/streamStore");
  const { useQuestionStore } = await import("../stores/questionStore");
  useStreamStore.getState().startStream("Assist", "m", "p", { requestId: "auto-1" });
  useQuestionStore.getState().setAutoAnswer({
    requestId: "auto-1", segmentId: "line", question: "Why?", early: false, done: Promise.resolve(),
  });

  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { code: "Digit1" }));
  });
  await waitFor(() => expect(invoked.map(([command]) => command)).toContain("generate_assist"));
  expect(invoked.find(([command]) => command === "cancel_generation")?.[1]).toEqual({ requestId: "auto-1" });
});

it("holds the Assist shortcut in the overlay only while a meeting runs", async () => {
  const overlay = await mountWindow("overlay");
  const { DEFAULT_ASSIST_SHORTCUT } = await import("../stores/configStore");
  expect(shortcuts.has(DEFAULT_ASSIST_SHORTCUT)).toBe(false);

  act(() => overlay.setState({ activeMeeting: { id: "m1" } as Meeting }));
  await waitFor(() => expect(shortcuts.has(DEFAULT_ASSIST_SHORTCUT)).toBe(true));

  act(() => overlay.setState({ activeMeeting: null }));
  await waitFor(() => expect(shortcuts.has(DEFAULT_ASSIST_SHORTCUT)).toBe(false));
});

it("leaves the Assist shortcut to the overlay", async () => {
  const launcher = await mountWindow("launcher");
  const { DEFAULT_ASSIST_SHORTCUT } = await import("../stores/configStore");
  act(() => launcher.setState({ activeMeeting: { id: "m1" } as Meeting }));
  await new Promise((r) => setTimeout(r, 20));
  expect(shortcuts.has(DEFAULT_ASSIST_SHORTCUT)).toBe(false);
});

it.each([
  "HotKey already registered: HotKey { key: KeyM }",
  "Unable to register hotkey: RegisterEventHotKey failed for KeyM",
])("replaces the previous webview's binding after a reload (%s)", async (duplicateError) => {
  const key = "CmdOrCtrl+M";
  const staleHandler = vi.fn();
  shortcuts.set(key, staleHandler);
  registrationControl.duplicateError = duplicateError;
  vi.spyOn(console, "warn").mockImplementation(() => {});

  const launcher = await mountWindow("launcher");
  const { useToastStore } = await import("../stores/toastStore");
  await waitFor(() => expect(shortcutCalls.filter(([, attemptedKey]) => attemptedKey === key)).toEqual([
    ["register", key], ["unregister", key], ["register", key],
  ]));
  expect(useToastStore.getState().toasts).toEqual([]);

  await act(async () => { shortcuts.get(key)!({ state: "Pressed" }); });
  await waitFor(() => expect(launcher.getState().activeMeeting?.id).toBe("shortcut-meeting"));
  expect(staleHandler).not.toHaveBeenCalled();
});

it("waits for saved shortcuts before replacing a binding in the launcher", async () => {
  const key = "CmdOrCtrl+Shift+H";
  const alternate = "CmdOrCtrl+Shift+J";
  // The overlay is using the launcher's default key for Assist in a live meeting.
  const assistHandler = vi.fn();
  shortcuts.set(key, assistHandler);
  registrationControl.duplicateError = "HotKey already registered";

  await mountWindow("launcher", { configLoaded: false, stealthShortcut: key });
  expect(shortcutCalls.some(([, attemptedKey]) => attemptedKey === key)).toBe(false);
  expect(shortcuts.get(key)).toBe(assistHandler);

  const { useConfigStore } = await import("../stores/configStore");
  act(() => useConfigStore.setState({ _loaded: true, stealthShortcut: alternate }));
  await waitFor(() => expect(shortcuts.has(alternate)).toBe(true));
  expect(shortcuts.get(key)).toBe(assistHandler);
});

it("shows an actionable warning when a shortcut is occupied", async () => {
  await mountWindow("launcher");
  const { useConfigStore } = await import("../stores/configStore");
  const { useToastStore } = await import("../stores/toastStore");
  useToastStore.setState({ toasts: [] });
  registrationControl.failKey = "CmdOrCtrl+Shift+H";
  vi.spyOn(console, "warn").mockImplementation(() => {});
  act(() => useConfigStore.setState({ stealthShortcut: registrationControl.failKey }));
  await waitFor(() => expect(useToastStore.getState().toasts).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: "warning", message: expect.stringContaining("Settings → Shortcuts") }),
  ])));
  expect(shortcuts.has(registrationControl.failKey)).toBe(false);
  expect(shortcuts.has("CmdOrCtrl+M")).toBe(true);
});

it("unregisters a pending stealth binding that finishes after the key changes", async () => {
  await mountWindow("launcher");
  const { useConfigStore } = await import("../stores/configStore");
  registrationControl.pendingKey = "CmdOrCtrl+Shift+H";
  act(() => useConfigStore.setState({ stealthShortcut: registrationControl.pendingKey }));
  await waitFor(() => expect(registrationControl.release).not.toBeNull());
  act(() => useConfigStore.setState({ stealthShortcut: "CmdOrCtrl+Shift+J" }));
  await waitFor(() => expect(shortcuts.has("CmdOrCtrl+Shift+J")).toBe(true));
  await act(async () => { registrationControl.release!(); });
  expect(shortcuts.has("CmdOrCtrl+Shift+H")).toBe(false);
  expect(shortcuts.has("CmdOrCtrl+Shift+J")).toBe(true);
});

describe("capture screen shortcut", () => {
  async function overlayWithProvider(provider: LLMProviderType) {
    const overlay = await mountWindow("overlay");
    const { DEFAULT_CAPTURE_SHORTCUT, useConfigStore } = await import("../stores/configStore");
    useConfigStore.setState({ llmProvider: provider });
    return { overlay, useConfigStore, key: DEFAULT_CAPTURE_SHORTCUT };
  }
  const captured = () => invoked.map(([command]) => command).includes("capture_screen_under_cursor");

  it("is Ctrl+Shift+S by default", async () => {
    const { key } = await overlayWithProvider("claude_cli");
    expect(key).toBe("CmdOrCtrl+Shift+S");
  });

  it("is held in the overlay only during a meeting with a provider that reads images", async () => {
    const { overlay, useConfigStore, key } = await overlayWithProvider("claude_cli");
    expect(shortcuts.has(key)).toBe(false);

    act(() => overlay.setState({ activeMeeting: { id: "m1" } as Meeting }));
    await waitFor(() => expect(shortcuts.has(key)).toBe(true));

    // Another provider can't read images: the key goes back to other apps.
    act(() => useConfigStore.setState({ llmProvider: "openai" }));
    await waitFor(() => expect(shortcuts.has(key)).toBe(false));
    act(() => useConfigStore.setState({ llmProvider: "claude_cli" }));
    await waitFor(() => expect(shortcuts.has(key)).toBe(true));

    act(() => overlay.setState({ activeMeeting: null }));
    await waitFor(() => expect(shortcuts.has(key)).toBe(false));
  });

  it("is not held with another provider even during a meeting", async () => {
    const { overlay, key } = await overlayWithProvider("openai");
    act(() => overlay.setState({ activeMeeting: { id: "m1" } as Meeting }));
    await waitFor(() => expect(shortcuts.has("CmdOrCtrl+Shift+Space")).toBe(true));
    expect(shortcuts.has(key)).toBe(false);
  });

  it("is left to the overlay", async () => {
    const launcher = await mountWindow("launcher");
    const { DEFAULT_CAPTURE_SHORTCUT, useConfigStore } = await import("../stores/configStore");
    useConfigStore.setState({ llmProvider: "claude_cli" });
    act(() => launcher.setState({ activeMeeting: { id: "m1" } as Meeting }));
    await new Promise((r) => setTimeout(r, 20));
    expect(shortcuts.has(DEFAULT_CAPTURE_SHORTCUT)).toBe(false);
  });

  it("captures when pressed, and ignores the key release", async () => {
    const { overlay, key } = await overlayWithProvider("claude_cli");
    act(() => overlay.setState({ activeMeeting: { id: "m1" } as Meeting }));
    await waitFor(() => expect(shortcuts.has(key)).toBe(true));

    await act(async () => { shortcuts.get(key)!({ state: "Released" }); });
    expect(captured()).toBe(false);
    await act(async () => { shortcuts.get(key)!({ state: "Pressed" }); });
    await waitFor(() => expect(captured()).toBe(true));
  });

  it("yields to Assist when bound to the same keys", async () => {
    const { overlay, useConfigStore } = await overlayWithProvider("claude_cli");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    act(() => useConfigStore.setState({ assistShortcut: "Ctrl+Shift+S" }));
    act(() => overlay.setState({ activeMeeting: { id: "m1" } as Meeting }));
    await waitFor(() => expect(shortcuts.has("Ctrl+Shift+S")).toBe(true));
    await new Promise((r) => setTimeout(r, 30));
    // Assist holds it; pressing it does not capture.
    await act(async () => { shortcuts.get("Ctrl+Shift+S")!({ state: "Pressed" }); });
    await new Promise((r) => setTimeout(r, 20));
    expect(captured()).toBe(false);
  });

  it("yields to Hide from screen share when bound to the same keys", async () => {
    await mountWindow("launcher");
    const { useConfigStore: launcherConfig } = await import("../stores/configStore");
    const { overlay, useConfigStore, key } = await overlayWithProvider("claude_cli");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    act(() => {
      launcherConfig.setState({ stealthShortcut: key });
      useConfigStore.setState({ stealthShortcut: key });
    });
    act(() => overlay.setState({ activeMeeting: { id: "m1" } as Meeting }));
    await waitFor(() => expect(shortcuts.has(key)).toBe(true));
    await new Promise((r) => setTimeout(r, 30));
    await act(async () => { shortcuts.get(key)!({ state: "Pressed" }); });
    await new Promise((r) => setTimeout(r, 20));
    expect(captured()).toBe(false);
  });

  it("never takes a built-in shortcut", async () => {
    const { overlay, useConfigStore } = await overlayWithProvider("claude_cli");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    act(() => useConfigStore.setState({ captureShortcut: "CmdOrCtrl+B" }));
    act(() => overlay.setState({ activeMeeting: { id: "m1" } as Meeting }));
    await new Promise((r) => setTimeout(r, 30));
    await act(async () => { shortcuts.get("CmdOrCtrl+B")?.({ state: "Pressed" }); });
    await new Promise((r) => setTimeout(r, 20));
    expect(captured()).toBe(false);
  });

  it("is not registered on macOS (Windows only for now)", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)");
    const { overlay, key } = await overlayWithProvider("claude_cli");
    act(() => overlay.setState({ activeMeeting: { id: "m1" } as Meeting }));
    await new Promise((r) => setTimeout(r, 30));
    expect(shortcuts.has(key)).toBe(false);
  });

  it("tells the user once, pointing to Settings, when the key can't be registered", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    registerFailure.key = "CmdOrCtrl+Shift+S";
    const { overlay, useConfigStore, key } = await overlayWithProvider("claude_cli");
    const { useToastStore } = await import("../stores/toastStore");
    const toasts = () => useToastStore.getState().toasts.filter((t) => t.message.includes("Settings > General"));

    act(() => overlay.setState({ activeMeeting: { id: "m1" } as Meeting }));
    await waitFor(() => expect(toasts()).toHaveLength(1));
    expect(toasts()[0].message).toContain("Ctrl+Shift+S");
    expect(toasts()[0].type).toBe("warning");
    expect(shortcutCalls.filter(([, attemptedKey]) => attemptedKey === key)).toEqual([["register", key]]);

    // A second try (another meeting, the provider switched back) stays quiet.
    useToastStore.setState({ toasts: [] });
    act(() => overlay.setState({ activeMeeting: null }));
    act(() => useConfigStore.setState({ llmProvider: "openai" }));
    act(() => useConfigStore.setState({ llmProvider: "claude_cli" }));
    act(() => overlay.setState({ activeMeeting: { id: "m2" } as Meeting }));
    await new Promise((r) => setTimeout(r, 50));
    expect(toasts()).toHaveLength(0);
  });
});
