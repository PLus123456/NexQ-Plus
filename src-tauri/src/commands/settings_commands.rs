use serde::Deserialize;
use serde_json::{Map, Value};
use std::sync::Mutex;
use tauri::{command, AppHandle};
use tauri_plugin_store::StoreExt;

const STORE_FILE: &str = "config.json";
static CONFIG_LIST_WRITES: Mutex<()> = Mutex::new(());
static MEETING_AUDIO_WRITES: Mutex<()> = Mutex::new(());

const MEETING_AUDIO_KEY: &str = "meetingAudioConfig";
const RECORDING_KEY: &str = "recordingEnabled";

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum MeetingAudioConfigMutation {
    Recording {
        enabled: bool,
    },
    Edit {
        previous: Option<Map<String, Value>>,
        config: Map<String, Value>,
        #[serde(default)]
        migration: bool,
    },
}

fn edit_meeting_audio_config(
    saved: Option<&Map<String, Value>>,
    previous: Option<&Map<String, Value>>,
    mut config: Map<String, Value>,
    legacy_recording: Option<bool>,
    migration: bool,
) -> Option<Map<String, Value>> {
    // Reject a stale migration after an audio edit. Recording is independent
    // and is carried over from the latest saved value below.
    if migration {
        let audio_settings = |snapshot: Option<&Map<String, Value>>| {
            snapshot.cloned().map(|mut config| {
                config.remove("recording_enabled");
                config
            })
        };
        if audio_settings(saved) != audio_settings(previous) {
            return None;
        }
    }
    let recording = saved
        .and_then(|config| config.get("recording_enabled"))
        .and_then(Value::as_bool)
        .or(legacy_recording);
    if let Some(enabled) = recording {
        config.insert("recording_enabled".to_string(), Value::Bool(enabled));
    }
    Some(config)
}

/// Save the two-party configuration as a unit, with recording independently
/// updated so a toggle and an audio edit can safely cross between windows.
#[command]
pub fn mutate_meeting_audio_config(
    mutation: MeetingAudioConfigMutation,
    app: AppHandle,
) -> Result<Option<Value>, String> {
    let _write = MEETING_AUDIO_WRITES
        .lock()
        .map_err(|_| "Meeting audio settings are unavailable")?;
    let store = app.store(STORE_FILE)
        .map_err(|e| format!("Failed to open config store: {e}"))?;
    let saved = match store.get(MEETING_AUDIO_KEY) {
        Some(Value::Object(config)) => Some(config),
        _ => None,
    };
    match mutation {
        MeetingAudioConfigMutation::Recording { enabled } => {
            let config = saved.map(|mut config| {
                config.insert("recording_enabled".to_string(), Value::Bool(enabled));
                Value::Object(config)
            });
            if let Some(config) = &config {
                store.set(MEETING_AUDIO_KEY, config.clone());
            }
            store.set(RECORDING_KEY, enabled);
            Ok(config)
        }
        MeetingAudioConfigMutation::Edit { previous, config, migration } => {
            let legacy_recording = store.get(RECORDING_KEY).and_then(|value| value.as_bool());
            let Some(config) = edit_meeting_audio_config(
                saved.as_ref(), previous.as_ref(), config, legacy_recording, migration,
            ) else {
                return Ok(saved.map(Value::Object));
            };
            let config = Value::Object(config);
            store.set(MEETING_AUDIO_KEY, config.clone());
            // Keep the legacy fields synchronized with the canonical config.
            for (party, key) in [("you", "micDeviceId"), ("them", "systemDeviceId")] {
                let device = config[party]["device_id"].as_str().filter(|id| !id.is_empty());
                store.set(key, device.map_or(Value::Null, |id| Value::String(id.to_string())));
            }
            if let Some(enabled) = config["recording_enabled"].as_bool() {
                store.set(RECORDING_KEY, enabled);
            }
            Ok(Some(config))
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ConfigListMutation {
    Upsert { item: Value },
    Remove { id: String },
    Clear,
}

fn list_item_id<'a>(key: &str, item: &'a Value) -> Option<&'a str> {
    if key == "customPresets" {
        item.get("preset_name")?.as_str()
    } else {
        item.as_str()
    }
}

/// Apply the edit to the shared store instead of replacing the list with a
/// webview's last snapshot. Both windows use the same write lock.
#[command]
pub fn mutate_config_list(key: String, mutation: ConfigListMutation, app: AppHandle) -> Result<(), String> {
    if !matches!(key.as_str(), "customPresets" | "verifiedCloudProviders" | "openrouterFavorites" | "openrouterRecentlyUsed") {
        return Err("Unknown settings list".to_string());
    }
    let _write = CONFIG_LIST_WRITES.lock().map_err(|_| "Settings list is unavailable")?;
    let store = app.store(STORE_FILE).map_err(|e| format!("Failed to open config store: {e}"))?;
    let mut list = store.get(&key).and_then(|value| value.as_array().cloned()).unwrap_or_default();
    match mutation {
        ConfigListMutation::Upsert { item } => {
            let id = list_item_id(&key, &item).ok_or("Invalid settings list entry")?;
            let recent = key == "openrouterRecentlyUsed";
            if key != "customPresets" && !recent && list.iter().any(|entry| list_item_id(&key, entry) == Some(id)) {
                return Ok(());
            }
            list.retain(|entry| list_item_id(&key, entry) != Some(id));
            if recent {
                list.insert(0, item);
                list.truncate(5);
            } else {
                list.push(item);
            }
        }
        ConfigListMutation::Remove { id } => list.retain(|entry| list_item_id(&key, entry) != Some(id.as_str())),
        ConfigListMutation::Clear => list.clear(),
    }
    store.set(key, Value::Array(list));
    Ok(())
}

#[command]
pub async fn get_config(key: String, app: AppHandle) -> Result<Option<String>, String> {
    let store = app
        .store(STORE_FILE)
        .map_err(|e| format!("Failed to open config store: {}", e))?;

    let value = store.get(&key);

    match value {
        Some(val) => {
            // Return the JSON value as a string
            let s = serde_json::to_string(&val)
                .map_err(|e| format!("Failed to serialize config value: {}", e))?;
            Ok(Some(s))
        }
        None => Ok(None),
    }
}

#[command]
pub async fn set_config(key: String, value: String, app: AppHandle) -> Result<(), String> {
    let store = app
        .store(STORE_FILE)
        .map_err(|e| format!("Failed to open config store: {}", e))?;

    // Parse the value as a JSON value so it's stored properly
    let json_value: serde_json::Value = serde_json::from_str(&value).unwrap_or_else(|_| {
        // If it's not valid JSON, store as a plain string
        serde_json::Value::String(value.clone())
    });

    store.set(key, json_value);

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn object(value: Value) -> Map<String, Value> {
        value.as_object().unwrap().clone()
    }

    #[test]
    fn audio_edit_saves_the_complete_configuration_and_keeps_recording() {
        let saved = object(json!({
            "you": { "language": "en-US", "local_model_id": "base", "stt_provider": "whisper_cpp" },
            "them": { "language": "en-US", "device_id": "usb" },
            "recording_enabled": true,
        }));
        let edit = object(json!({
            "you": { "language": "en-US", "stt_provider": "web_speech" },
            "them": { "language": "zh-CN", "device_id": "old" },
            "recording_enabled": false,
        }));

        let result = edit_meeting_audio_config(Some(&saved), None, edit, Some(false), false).unwrap();

        assert_eq!(Value::Object(result), json!({
            "you": { "language": "en-US", "stt_provider": "web_speech" },
            "them": { "language": "zh-CN", "device_id": "old" },
            "recording_enabled": true,
        }));
    }

    #[test]
    fn migration_keeps_settings_edited_during_load() {
        let previous = object(json!({ "them": { "stt_provider": "whisper_cpp" }, "recording_enabled": false }));
        let saved = object(json!({
            "them": { "stt_provider": "whisper_cpp", "language": "zh-CN" }, "recording_enabled": true,
        }));
        let migration = object(json!({
            "them": { "stt_provider": "whisper_cpp", "language": "en-US", "local_model_id": "base" },
            "recording_enabled": false,
        }));

        assert_eq!(edit_meeting_audio_config(Some(&saved), Some(&previous), migration, None, true), None);
    }

    #[test]
    fn migration_adds_a_missing_language_after_only_recording_changed() {
        let previous = object(json!({ "them": { "stt_provider": "whisper_cpp" }, "recording_enabled": false }));
        let saved = object(json!({ "them": { "stt_provider": "whisper_cpp" }, "recording_enabled": true }));
        let migration = object(json!({
            "them": { "stt_provider": "whisper_cpp", "language": "en-US" }, "recording_enabled": false,
        }));

        let result = edit_meeting_audio_config(Some(&saved), Some(&previous), migration, Some(false), true).unwrap();

        assert_eq!(Value::Object(result), json!({
            "them": { "stt_provider": "whisper_cpp", "language": "en-US" }, "recording_enabled": true,
        }));
    }

    #[test]
    fn last_audio_edit_keeps_one_exclusive_engine() {
        let saved = object(json!({
            "you": { "stt_provider": "web_speech" }, "them": { "stt_provider": "parakeet_tdt" },
            "recording_enabled": true,
        }));
        let edit = object(json!({
            "you": { "stt_provider": "whisper_cpp" }, "them": { "stt_provider": "windows_native" },
            "recording_enabled": false,
        }));

        let result = edit_meeting_audio_config(Some(&saved), None, edit, None, false).unwrap();

        assert_eq!(Value::Object(result), json!({
            "you": { "stt_provider": "whisper_cpp" }, "them": { "stt_provider": "windows_native" },
            "recording_enabled": true,
        }));
    }

    #[test]
    fn applying_a_preset_restores_its_engines_and_keeps_recording() {
        let previous = object(json!({
            "you": { "stt_provider": "web_speech" }, "them": { "stt_provider": "parakeet_tdt", "language": "en-US" },
            "preset_name": null, "recording_enabled": false,
        }));
        let saved = object(json!({
            "you": { "stt_provider": "web_speech" }, "them": { "stt_provider": "soniox", "language": "en-US" },
            "preset_name": null, "recording_enabled": true,
        }));
        let mut preset = previous;
        preset.insert("preset_name".to_string(), json!("Free"));

        let result = edit_meeting_audio_config(Some(&saved), None, preset, None, false).unwrap();

        assert_eq!(Value::Object(result), json!({
            "you": { "stt_provider": "web_speech" }, "them": { "stt_provider": "parakeet_tdt", "language": "en-US" },
            "preset_name": "Free", "recording_enabled": true,
        }));
    }
}
