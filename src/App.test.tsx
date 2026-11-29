import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Windows talk over Tauri events, and there is no other window here: keep the
// handlers so a test can deliver what the launcher sends.
const listeners = vi.hoisted(() => new Map<string, (event: { payload: unknown }) => unknown>());
const emitted = vi.hoisted(() => vi.fn(async (_name: string, _payload?: unknown) => {}));
vi.mock("@tauri-apps/api/event", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/event")>()),
  listen: (name: string, handler: (event: { payload: unknown }) => unknown) => {
    listeners.set(name, handler);
    return Promise.resolve(() => {});
  },
  emit: emitted,
}));

import App from "./App";
import { useMeetingStore } from "./stores/meetingStore";
import { useScenarioStore } from "./stores/scenarioStore";
import { useAIActionsStore } from "./stores/aiActionsStore";
import { useToastStore } from "./stores/toastStore";
import { useTranscriptStore } from "./stores/transcriptStore";
import { resetSavedSegments } from "./lib/transcriptPersistence";
import type { AIScenario, AudioCaptureStatus } from "./lib/types";

/** config.json, which both windows read and the launcher writes. */
let savedConfig: Record<string, unknown> = {};
let backendMeetingId: string | null = null;
let backendWindowLabels: string[] | Error = [];
let rejectTranscriptWrites = false;
const backendCalls = vi.fn((_command: string, _args?: unknown) => {});
const trackedCommands = new Set(["get_active_meeting_id", "stop_capture", "end_meeting", "append_transcript_segment", "rebuild_tray_menu"]);

const defaultAIConfigs = useAIActionsStore.getState().configs;

async function launchOverlayOn(activeScenarioId: AIScenario) {
  savedConfig = { firstRunCompleted: true, activeScenarioId };
  render(<App />);
  await vi.waitFor(() => {
    expect(useScenarioStore.getState().activeScenarioId).toBe(activeScenarioId);
    expect(listeners.has("nexq:meeting_started")).toBe(true);
  });
}

async function launcherStartsMeeting(aiScenario: AIScenario) {
  await act(async () => {
    await listeners.get("nexq:meeting_started")?.({
      payload: { meeting: { id: "meeting-1", title: "Standup" }, audioMode: "online", aiScenario },
    });
  });
}

beforeAll(() => {
  mockIPC((cmd, args) => {
    if (trackedCommands.has(cmd)) backendCalls(cmd, args);
    if (cmd === "plugin:window|get_all_windows") {
      if (backendWindowLabels instanceof Error) throw backendWindowLabels;
      return backendWindowLabels;
    }
    if (cmd === "plugin:store|load") return 1;
    if (cmd === "plugin:store|get") {
      const { key } = args as { key: string };
      return key in savedConfig ? [savedConfig[key], true] : [null, false];
    }
    if (cmd === "list_meetings") return "[]"; // Sent as a JSON string, like the two below
    if (cmd === "get_rag_status" || cmd === "get_token_budget") return "null";
    if (cmd === "get_active_meeting_id") return backendMeetingId;
    if (cmd === "end_meeting") backendMeetingId = null;
    if (cmd === "append_transcript_segment" && rejectTranscriptWrites) throw new Error("transcript write failed");
    return [];
  }, { shouldMockEvents: true });
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  Element.prototype.scrollTo = () => {};
});

beforeEach(() => {
  mockWindows("overlay");
  emitted.mockReset();
  backendCalls.mockClear();
  backendMeetingId = null;
  backendWindowLabels = ["launcher", "overlay"];
  rejectTranscriptWrites = false;
  resetSavedSegments();
});

afterEach(() => {
  cleanup();
  listeners.clear();
  useMeetingStore.getState().stopTimer();
  useMeetingStore.setState({ activeMeeting: null, currentView: "launcher", isRecording: false, isEndingMeeting: false });
  useScenarioStore.setState({ activeScenarioId: "team_meeting", customScenarios: [], scenarioOverrides: {} });
  useAIActionsStore.setState({ configs: defaultAIConfigs });
  useToastStore.setState({ toasts: [] });
  useTranscriptStore.getState().clearSegments();
});

describe("scenarios saved by another window", () => {
  it("show up in this window", async () => {
    await launchOverlayOn("lecture");
    const { emit } = await vi.importActual<typeof import("@tauri-apps/api/event")>("@tauri-apps/api/event");
    await vi.waitFor(async () => {
      await emit("store://change", {
        resourceId: 1,
        key: "customScenarios",
        value: [{ id: "custom_1", name: "Board review", is_custom: true }],
        exists: true,
      });
      expect(useScenarioStore.getState().resolveScenario("custom_1")).toBe("custom_1");
    });
  });
});

describe("AI settings saved by another window", () => {
  it("Auto-Answer switched on in the launcher's Settings reaches the overlay", async () => {
    await launchOverlayOn("team_meeting");
    expect(useAIActionsStore.getState().configs.globalDefaults.autoTrigger).toBe(false);
    const { emit } = await vi.importActual<typeof import("@tauri-apps/api/event")>("@tauri-apps/api/event");
    await vi.waitFor(async () => {
      await emit("store://change", {
        resourceId: 1,
        key: "ai_action_configs",
        value: { actions: {}, globalDefaults: { autoTrigger: true } },
        exists: true,
      });
      expect(useAIActionsStore.getState().configs.globalDefaults.autoTrigger).toBe(true);
    });
    // Settings saved before a newer one existed still get its default.
    expect(useAIActionsStore.getState().configs.actions.Assist).toBeTruthy();
    expect(useAIActionsStore.getState().configs.globalDefaults.questionDetection).toBe(true);
  });
});

describe("the overlay's scenario chip", () => {
  it("shows the meeting's scenario, not the one loaded at launch", async () => {
    await launchOverlayOn("lecture");
    await launcherStartsMeeting("interview");
    fireEvent.click(await screen.findByRole("button", { name: "More options" }));
    expect(await screen.findByText("Interview")).toBeTruthy();
    expect(screen.queryByText("Lecture")).toBeNull();
  });

  it("shows a custom scenario the launcher saved after launch", async () => {
    await launchOverlayOn("lecture");
    savedConfig.customScenarios = [{ id: "custom_1", name: "Board review", is_custom: true }];
    await launcherStartsMeeting("custom_1");
    fireEvent.click(await screen.findByRole("button", { name: "More options" }));
    expect(await screen.findByText("Board review")).toBeTruthy();
  });
});

it("clears the overlay's timer only when its own meeting finishes", async () => {
  await launchOverlayOn("team_meeting");
  await launcherStartsMeeting("team_meeting");
  await vi.waitFor(() => expect(useMeetingStore.getState()._timerInterval).not.toBeNull());
  const end = (meetingId: string) => act(async () => {
    await listeners.get("nexq:meeting_ended")?.({ payload: { meetingId, window: "launcher" } });
  });

  await end("a-previous-meeting");
  expect(useMeetingStore.getState().activeMeeting?.id).toBe("meeting-1");
  expect(useMeetingStore.getState()._timerInterval).not.toBeNull();
  await end("meeting-1");
  expect(useMeetingStore.getState()).toMatchObject({ activeMeeting: null, _timerInterval: null, elapsedMs: 0 });
});

it("does not handle the launcher's tray start or Settings actions in the overlay", async () => {
  await launchOverlayOn("team_meeting");
  expect(listeners.has("tray_start_meeting")).toBe(false);
  expect(listeners.has("tray_open_settings")).toBe(false);
});

it("acknowledges a save request after the overlay has reloaded without the meeting", async () => {
  await launchOverlayOn("team_meeting");
  const payload = { meetingId: "meeting-1", requestId: "save-1" };
  await act(async () => {
    await listeners.get("nexq:save_overlay_meeting")?.({ payload });
  });
  expect(emitted).toHaveBeenCalledWith("nexq:overlay_meeting_saved", { ...payload, notFound: true });
});

it.each([
  { rejects: false, reply: { saveFailed: false } },
  { rejects: true, reply: { message: expect.stringMatching(/transcript/i) } },
])("saves final transcript from the overlay after a launcher reload (write rejects: $rejects)", async ({ rejects, reply }) => {
  await launchOverlayOn("team_meeting");
  await launcherStartsMeeting("team_meeting");
  useTranscriptStore.getState().appendSegment({
    id: "final-tail",
    text: "Spoken after the launcher reloaded",
    speaker: "Them",
    is_final: true,
    timestamp_ms: 1,
    confidence: 1,
  });
  rejectTranscriptWrites = rejects;
  const payload = { meetingId: "meeting-1", requestId: "save-1", saveTranscript: true };
  await act(async () => {
    await listeners.get("nexq:save_overlay_meeting")?.({ payload });
    await vi.waitFor(() => expect(emitted).toHaveBeenCalledWith("nexq:overlay_meeting_saved", expect.objectContaining({
      ...payload,
      ...reply,
    })));
  });

  expect(backendCalls).toHaveBeenCalledWith("append_transcript_segment", {
    meetingId: "meeting-1",
    segment: expect.stringContaining("Spoken after the launcher reloaded"),
  });
});

it("ends the backend meeting after the launcher reloads and ignores stale stop requests", async () => {
  mockWindows("launcher");
  backendMeetingId = "meeting-1";
  savedConfig = { firstRunCompleted: true };
  render(<App />);
  expect(useMeetingStore.getState().activeMeeting).toBeNull();
  const stop = listeners.get("tray_stop_meeting")!;
  emitted.mockImplementation(async (name, payload) => {
    if (name === "nexq:save_overlay_meeting") {
      await listeners.get("nexq:overlay_meeting_saved")?.({ payload: { ...(payload as object), notFound: true } });
    }
  });

  await act(async () => {
    await stop({ payload: { meetingId: "a-previous-meeting" } });
  });
  expect(backendCalls).not.toHaveBeenCalledWith("stop_capture", expect.anything());
  await act(async () => {
    await stop({ payload: { meetingId: "meeting-1" } });
    await vi.waitFor(() => expect(emitted).toHaveBeenCalledWith("nexq:meeting_ended", {
      meetingId: "meeting-1",
      window: "launcher",
    }));
  });

  expect(backendCalls).toHaveBeenCalledWith("get_active_meeting_id", {});
  expect(backendCalls).toHaveBeenCalledWith("stop_capture", { keepRecording: false, expectedMeetingId: "meeting-1" });
  expect(backendCalls).toHaveBeenCalledWith("end_meeting", { meetingId: "meeting-1" });
  expect(emitted).toHaveBeenCalledWith("nexq:save_overlay_meeting", expect.objectContaining({ saveTranscript: true }));
});

it("ends the backend meeting without waiting when the reloaded launcher has no native overlay window", async () => {
  mockWindows("launcher");
  backendMeetingId = "meeting-1";
  backendWindowLabels = ["launcher"];
  savedConfig = { firstRunCompleted: true };
  render(<App />);
  await act(async () => {
    await listeners.get("tray_stop_meeting")?.({ payload: null });
    await vi.waitFor(() => expect(emitted).toHaveBeenCalledWith("nexq:meeting_ended", {
      meetingId: "meeting-1",
      window: "launcher",
    }));
  });
  expect(backendCalls).toHaveBeenCalledWith("stop_capture", { keepRecording: false, expectedMeetingId: "meeting-1" });
  expect(backendCalls).toHaveBeenCalledWith("end_meeting", { meetingId: "meeting-1" });
  expect(emitted).not.toHaveBeenCalledWith("nexq:save_overlay_meeting", expect.anything());
});

it("keeps the backend meeting open for retry if the overlay's final transcript write failed", async () => {
  mockWindows("launcher");
  backendMeetingId = "meeting-1";
  backendWindowLabels = new Error("window lookup failed");
  savedConfig = { firstRunCompleted: true };
  render(<App />);
  let saveReply: { message: string } | { speakerAliases: []; saveFailed: boolean } = { message: "transcript write failed" };
  emitted.mockImplementation(async (name, payload) => {
    if (name === "nexq:save_overlay_meeting") {
      await listeners.get("nexq:overlay_meeting_saved")?.({ payload: { ...(payload as object), ...saveReply } });
    }
  });
  const stop = () => listeners.get("tray_stop_meeting")?.({ payload: { meetingId: "meeting-1" } });
  await act(async () => {
    await stop();
    await vi.waitFor(() => {
      expect(emitted).toHaveBeenCalledWith("nexq:meeting_end_failed", { meetingId: "meeting-1", message: "transcript write failed" });
      expect(useMeetingStore.getState().isEndingMeeting).toBe(false);
    });
  });
  expect(backendCalls).not.toHaveBeenCalledWith("end_meeting", expect.anything());

  saveReply = { speakerAliases: [], saveFailed: false };
  await act(async () => {
    await stop();
    await vi.waitFor(() => expect(backendCalls).toHaveBeenCalledWith("end_meeting", { meetingId: "meeting-1" }));
  });
});

it("keeps the tray's stop action after the launcher reloads during a meeting", async () => {
  mockWindows("launcher");
  backendMeetingId = "meeting-1";
  savedConfig = { firstRunCompleted: true };
  render(<App />);
  await act(async () => {
    await vi.waitFor(() => expect(backendCalls).toHaveBeenCalledWith("rebuild_tray_menu", { meetingActive: true }));
  });
});

it("shows the exit instructions while archiving and replaces them if saving fails", async () => {
  await launchOverlayOn("team_meeting");
  await act(async () => {
    await listeners.get("nexq:quit_saving_recording")?.({ payload: null });
  });
  expect(useToastStore.getState().toasts.find((toast) => !toast.leaving)).toMatchObject({
    message: expect.stringContaining("NexQ Plus will quit automatically"),
    sticky: true,
  });

  await act(async () => {
    await listeners.get("nexq:quit_failed")?.({ payload: null });
  });
  expect(useToastStore.getState().toasts.filter((toast) => !toast.leaving)).toEqual([
    expect.objectContaining({ message: expect.stringContaining("Unsaved content may be lost."), type: "error" }),
  ]);
});

it("tells the user a quit is saving the meeting, and what a second Quit does", async () => {
  await launchOverlayOn("team_meeting");
  await act(async () => {
    await listeners.get("nexq:quit_saving_meeting")?.({ payload: null });
  });
  expect(useToastStore.getState().toasts.find((toast) => !toast.leaving && toast.key === "quit")).toMatchObject({
    message: expect.stringContaining("Saving the meeting."),
    sticky: true,
  });

  await act(async () => {
    await listeners.get("nexq:quit_saving_recording")?.({ payload: null });
  });
  expect(useToastStore.getState().toasts.filter((toast) => !toast.leaving && toast.key === "quit")).toEqual([
    expect.objectContaining({ message: expect.stringContaining("Saving the recording.") }),
  ]);
});

it("dismisses the obsolete quit instructions when the backend clears its failed quit state", async () => {
  await launchOverlayOn("team_meeting");
  await act(async () => {
    await listeners.get("nexq:quit_failed")?.({ payload: null });
    await listeners.get("nexq:quit_reset")?.({ payload: null });
  });
  expect(useToastStore.getState().toasts.filter((toast) => !toast.leaving && toast.key === "quit")).toEqual([]);
});

describe("a capture side reconnecting mid-meeting", () => {
  it("toasts a switch to another device and a lost side, nothing while reconnecting", async () => {
    await launchOverlayOn("team_meeting");
    useToastStore.setState({ toasts: [] });
    const deliver = (payload: AudioCaptureStatus) =>
      act(async () => {
        await listeners.get("audio_capture_status")?.({ payload });
      });

    await deliver({ side: "you", state: "recovering", device: "Headset", message: "" });
    await deliver({ side: "you", state: "recovered", device: "Headset", message: "" });
    expect(useToastStore.getState().toasts).toEqual([]);

    const switched = "Your microphone disconnected. Using Microphone (Realtek) for now.";
    await deliver({ side: "you", state: "recovered", device: "Microphone (Realtek)", message: switched });
    const lost =
      "The speakers or headphones you hear the call on disconnected. NexQ reconnects them when they're back, or pick another device in Audio & Devices.";
    await deliver({ side: "them", state: "lost", device: "Speakers", message: lost });
    expect(useToastStore.getState().toasts.map((t) => [t.message, t.type])).toEqual([
      [switched, "info"],
      [lost, "warning"],
    ]);

    // Capture stopping (End, or a device change restarting it) takes the lost toast down.
    await act(async () => {
      await listeners.get("audio_capture_stopped")?.({ payload: null });
    });
    const leaving = (message: string) => useToastStore.getState().toasts.find((t) => t.message === message)?.leaving;
    expect(leaving(lost)).toBe(true);
    expect(leaving(switched)).toBe(true);
  });
});
