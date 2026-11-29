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

fn apply_audio_changes(
    saved: &mut Map<String, Value>,
    previous: &Map<String, Value>,
    config: &Map<String, Value>,
    migration: bool,
) {
    for (key, value) in config {
        if previous.get(key) == Some(value) {
            continue;
        }
        if matches!(key.as_str(), "you" | "them") {
            if let (Some(Value::Object(saved)), Some(Value::Object(previous)), Value::Object(config)) =
                (saved.get_mut(key), previous.get(key), value)
            {
                let saved_engine = saved.get("stt_provider").cloned();
                let saved_model = saved.get("local_model_id").cloned();
                apply_audio_changes(saved, previous, config, migration);
                let engine = saved.get("stt_provider");
                // Model IDs apply only to their engine. A stale model edit must
                // not attach the model of an old engine to the current one.
                let model = if engine != config.get("stt_provider") {
                    saved_model
                } else if engine != saved_engine.as_ref() {
                    config.get("local_model_id").cloned()
                } else {
                    continue;
                };
                if let Some(model) = model {
                    saved.insert("local_model_id".to_string(), model);
                } else {
                    saved.remove("local_model_id");
                }
                continue;
            }
        }
        if !migration || saved.get(key) == previous.get(key) {
            saved.insert(key.clone(), value.clone());
        }
    }
    for (key, value) in previous {
        if !config.contains_key(key) && (!migration || saved.get(key) == Some(value)) {
            saved.remove(key);
        }
    }
}

fn edit_meeting_audio_config(
    saved: Option<Map<String, Value>>,
    previous: Option<Map<String, Value>>,
    config: Map<String, Value>,
    legacy_recording: Option<bool>,
    migration: bool,
) -> Map<String, Value> {
    let recording = saved
        .as_ref()
        .and_then(|config| config.get("recording_enabled"))
        .and_then(Value::as_bool)
        .or(legacy_recording);
    let mut result = match (saved, previous) {
        (Some(mut saved), Some(previous)) => {
            apply_audio_changes(&mut saved, &previous, &config, migration);
            saved
        }
        (Some(saved), None) if migration => saved,
        _ => config,
    };
    if let Some(enabled) = recording {
        result.insert("recording_enabled".to_string(), Value::Bool(enabled));
    }
    result
}

/// Apply the window's edits to the latest saved audio config. A recording toggle
/// owns only its field, and other audio edits keep the current recording value.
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
            let config = Value::Object(edit_meeting_audio_config(
                saved, previous, config, legacy_recording, migration,
            ));
            store.set(MEETING_AUDIO_KEY, config.clone());
            // Mirror compatibility fields from the merged value, not the editing window's snapshot.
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
    fn audio_edit_changes_only_edited_fields_and_keeps_recording() {
        let previous = object(json!({
            "you": { "language": "en-US", "local_model_id": "base", "stt_provider": "whisper_cpp" },
            "them": { "language": "en-US", "device_id": "old" },
            "recording_enabled": false,
        }));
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

        let result = edit_meeting_audio_config(Some(saved), Some(previous), edit, Some(false), false);

        assert_eq!(Value::Object(result), json!({
            "you": { "language": "en-US", "stt_provider": "web_speech" },
            "them": { "language": "zh-CN", "device_id": "usb" },
            "recording_enabled": true,
        }));
    }

    #[test]
    fn audio_edit_discards_a_model_change_for_a_replaced_engine() {
        let previous = object(json!({ "them": { "stt_provider": "whisper_cpp", "local_model_id": "base" } }));
        let saved = object(json!({ "them": { "stt_provider": "parakeet_tdt", "local_model_id": "parakeet-v3" } }));
        let edit = object(json!({ "them": { "stt_provider": "whisper_cpp", "local_model_id": "small" } }));

        assert_eq!(edit_meeting_audio_config(Some(saved.clone()), Some(previous), edit, None, false), saved);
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

        let result = edit_meeting_audio_config(Some(saved), Some(previous), migration, None, true);

        assert_eq!(Value::Object(result), json!({
            "them": { "stt_provider": "whisper_cpp", "language": "zh-CN", "local_model_id": "base" },
            "recording_enabled": true,
        }));
    }
}
