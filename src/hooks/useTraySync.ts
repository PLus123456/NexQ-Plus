import { useEffect, useRef } from "react";
import { useMeetingStore } from "../stores/meetingStore";
import { useConfigStore } from "../stores/configStore";
import { useStreamStore } from "../stores/streamStore";
import { useRagStore } from "../stores/ragStore";
import {
  getActiveMeetingId,
  setTrayState,
  setMeetingStartTime,
  rebuildTrayMenu,
} from "../lib/ipc";
import type { TrayState } from "../lib/types";

/**
 * Priority order: Stealth > Muted > Recording > AiProcessing > Indexing > Idle
 */
function computeTrayState(
  isRecording: boolean,
  mutedYou: boolean,
  overlayHidden: boolean,
  isStreaming: boolean,
  isIndexing: boolean
): TrayState {
  if (isRecording && overlayHidden) return "stealth";
  if (isRecording && mutedYou) return "muted";
  if (isRecording) return "recording";
  if (isStreaming) return "ai_processing";
  if (isIndexing) return "indexing";
  return "idle";
}

export function useTraySync(enabled: boolean) {
  const prevState = useRef<TrayState>("idle");
  const prevRecording = useRef(false);
  const initialized = useRef(false);

  const isRecording = useMeetingStore((s) => !!s.activeMeeting);
  const recentMeetings = useMeetingStore((s) => s.recentMeetings);
  const overlayHidden = useMeetingStore((s) => s.overlayHidden);
  const mutedYou = useConfigStore((s) => s.mutedYou);
  const isStreaming = useStreamStore((s) => s.isStreaming);
  const isIndexing = useRagStore((s) => s.isIndexing);

  // Sync tray state on store changes — skip initial idle (icon already set by Rust setup)
  useEffect(() => {
    if (!enabled) return;
    const newState = computeTrayState(
      isRecording, mutedYou, overlayHidden, isStreaming, isIndexing
    );

    if (newState !== prevState.current) {
      prevState.current = newState;
      // Skip the first "idle" → "idle" non-transition; only call IPC when state truly changes
      if (initialized.current || newState !== "idle") {
        setTrayState(newState).catch((e) =>
          console.warn("[useTraySync] Failed to set tray state:", e)
        );
      }
    }
    initialized.current = true;
  }, [enabled, isRecording, mutedYou, overlayHidden, isStreaming, isIndexing]);

  // Sync meeting start/stop time
  useEffect(() => {
    if (!enabled) return;
    if (isRecording && !prevRecording.current) {
      setMeetingStartTime(true).catch((e) =>
        console.warn("[useTraySync] Failed to set meeting start:", e)
      );
    } else if (!isRecording && prevRecording.current) {
      setMeetingStartTime(false).catch((e) =>
        console.warn("[useTraySync] Failed to clear meeting start:", e)
      );
    }
    prevRecording.current = isRecording;
  }, [enabled, isRecording]);

  // Rebuild tray menu when meeting state changes (idle vs meeting menu)
  // Delay initial rebuild to let WebView2 settle (Rust setup already built the idle menu)
  useEffect(() => {
    if (!enabled) return;
    const delay = initialized.current ? 0 : 1000;
    let cancelled = false;
    const timer = setTimeout(() => {
      // A reloaded launcher can lose its in-memory meeting while capture is still running.
      void (async () => {
        const active = isRecording || !!(await getActiveMeetingId());
        if (!cancelled) await rebuildTrayMenu(active);
      })().catch((e) =>
        console.warn("[useTraySync] Failed to rebuild tray menu:", e)
      );
    }, delay);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [enabled, isRecording, recentMeetings]);
}
