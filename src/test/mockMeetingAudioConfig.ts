import type { MeetingAudioConfig, MeetingAudioConfigMutation } from "../lib/types";

/** Stand-in for the native command in frontend tests and the browser harness. */
export function mockMeetingAudioConfigMutation(
  store: Map<string, unknown>,
  args: unknown,
  write: (key: string, value: unknown) => void,
): MeetingAudioConfig | null {
  const { mutation } = JSON.parse(JSON.stringify(args)) as { mutation: MeetingAudioConfigMutation };
  const current = store.get("meetingAudioConfig") as MeetingAudioConfig | undefined;
  if (mutation.type === "recording") {
    const config = current ? { ...current, recording_enabled: mutation.enabled } : null;
    if (config) write("meetingAudioConfig", config);
    write("recordingEnabled", mutation.enabled);
    return config;
  }
  if (mutation.migration) {
    const audioSettings = (config: MeetingAudioConfig | null | undefined) =>
      config ? { ...config, recording_enabled: undefined } : null;
    if (JSON.stringify(audioSettings(mutation.previous)) !== JSON.stringify(audioSettings(current))) {
      return current ?? null;
    }
  }
  const legacy = store.get("recordingEnabled") as boolean | undefined;
  const config = { ...mutation.config, recording_enabled: current?.recording_enabled ?? legacy ?? mutation.config.recording_enabled };
  write("meetingAudioConfig", config);
  write("micDeviceId", config.you.device_id || null);
  write("systemDeviceId", config.them.device_id || null);
  write("recordingEnabled", config.recording_enabled);
  return config;
}
