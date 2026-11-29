import type { MeetingAudioConfig, MeetingAudioConfigMutation } from "../lib/types";

type Fields = Record<string, unknown>;

function isObject(value: unknown): value is Fields {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function mergeFields<T extends object>(saved: T, previous: T, config: T, migration: boolean): T {
  const result = { ...saved } as Fields;
  const before = { ...previous } as Fields;
  const after = { ...config } as Fields;
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (JSON.stringify(before[key]) === JSON.stringify(after[key])) continue;
    const original = before[key];
    const proposed = after[key];
    const current = result[key];
    if ((key === "you" || key === "them") && isObject(original) && isObject(proposed) && isObject(current)) {
      const merged = mergeFields(current, original, proposed, migration);
      const modelSource = merged.stt_provider !== proposed.stt_provider ? current
        : merged.stt_provider !== current.stt_provider ? proposed : merged;
      if ("local_model_id" in modelSource) merged.local_model_id = modelSource.local_model_id;
      else delete merged.local_model_id;
      result[key] = merged;
    } else if (!migration || JSON.stringify(current) === JSON.stringify(original)) {
      if (key in after) result[key] = proposed;
      else delete result[key];
    }
  }
  return result as T;
}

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
  let config = mutation.config;
  if (current && mutation.previous) {
    config = mergeFields(current, mutation.previous, config, Boolean(mutation.migration));
  } else if (current && mutation.migration) {
    config = current;
  }
  const legacy = store.get("recordingEnabled") as boolean | undefined;
  config = { ...config, recording_enabled: current?.recording_enabled ?? legacy ?? config.recording_enabled };
  write("meetingAudioConfig", config);
  write("micDeviceId", config.you.device_id || null);
  write("systemDeviceId", config.them.device_id || null);
  write("recordingEnabled", config.recording_enabled);
  return config;
}
