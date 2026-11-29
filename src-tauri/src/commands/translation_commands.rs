// src-tauri/src/commands/translation_commands.rs
use tauri::{command, AppHandle, Emitter};
use crate::state::AppState;
use crate::llm::api::{resolve_for_task, LlmTask};
use crate::translation::{
    TranslationProviderType, TranslationResult, ConnectionStatus, Language,
    DetectedLanguage, TranslationKeys,
};
use crate::translation::llm_provider::translate_with_llm;
use crate::translation::options::TranslationOptionsPatch;
use serde::{Deserialize, Serialize};
use std::time::{Duration, Instant};
use tauri::Manager;

/// One live segment or a selection.
const LIVE_LLM_TIMEOUT: Duration = Duration::from_secs(30);
/// One segment of a post-meeting batch.
const BATCH_LLM_TIMEOUT: Duration = Duration::from_secs(60);
/// The settings page's "Test" button.
const TEST_LLM_TIMEOUT: Duration = Duration::from_secs(15);
/// After this many failures in a row, the remaining lines of a request fail
/// with the same error without being sent (a dead address would otherwise
/// cost a timeout per line).
const MAX_FAILURES_IN_A_ROW: usize = 3;

/// `translation_backend_status`: the outcome of the last
/// `set_translation_provider`, for every window (the frontend shows the error).
#[derive(Debug, Clone, Serialize)]
struct BackendStatus {
    provider: String,
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

fn parse_provider(provider: &str) -> Result<TranslationProviderType, String> {
    match provider {
        "microsoft" => Ok(TranslationProviderType::Microsoft),
        "google" => Ok(TranslationProviderType::Google),
        "deepl" => Ok(TranslationProviderType::Deepl),
        "opus-mt" => Ok(TranslationProviderType::OpusMt),
        "llm" => Ok(TranslationProviderType::Llm),
        other => Err(format!("Unknown translation provider: {}", other)),
    }
}

/// Every translation key in the keychain. A non-empty `region` (sent by the
/// settings page) wins over the stored Microsoft region; otherwise the stored
/// one is used, so restoring the provider at startup keeps the user's region.
fn read_keys(state: &AppState, region: Option<String>) -> TranslationKeys {
    let mut keys = TranslationKeys {
        microsoft_region: region.filter(|r| !r.trim().is_empty()),
        ..TranslationKeys::default()
    };
    if let Some(ref cred_arc) = state.credentials {
        if let Ok(cred) = cred_arc.lock() {
            let read = |slot: &str| cred.get_key(slot).ok().flatten().filter(|v| !v.trim().is_empty());
            keys.microsoft = read("translation_microsoft");
            keys.google = read("translation_google");
            keys.deepl = read("translation_deepl");
            if keys.microsoft_region.is_none() {
                keys.microsoft_region = read("translation_microsoft_region");
            }
        }
    }
    keys
}

/// Saves the Microsoft Translator key and region under one credential lock.
#[command]
pub async fn store_microsoft_translation_credentials(
    app: AppHandle,
    key: String,
    region: String,
) -> Result<(), String> {
    let state = app.state::<AppState>();
    let credentials = state.credentials.as_ref().ok_or("Credential manager not initialized")?;
    let credentials = credentials.lock().map_err(|_| "Credential manager lock poisoned")?;
    credentials.store_key_with_region("translation_microsoft", &key, "translation_microsoft_region", &region)
}

/// "Connection · model" of the LLM routed to `task`, for the result's provider field.
async fn llm_provider_label(app: &AppHandle, task: &LlmTask) -> String {
    match resolve_for_task(app, task).await {
        Ok(resolved) => format!("{} · {}", resolved.display_name, resolved.model),
        Err(_) => "LLM Translation".to_string(),
    }
}

/// `options` (service addresses, LLM prompts) is optional: missing parts keep
/// what the backend has, so older callers that send only the provider still work.
#[command]
pub async fn set_translation_provider(
    app: AppHandle,
    provider: String,
    region: Option<String>,
    options: Option<TranslationOptionsPatch>,
) -> Result<(), String> {
    let state = app.state::<AppState>();
    let result = match parse_provider(&provider) {
        Ok(provider_type) => {
            // Keychain reads happen before the router lock is taken.
            let keys = read_keys(&state, region);
            let trans_arc = state.translation.as_ref()
                .ok_or("Translation router not initialized")?;
            let mut router = trans_arc.lock()
                .map_err(|_| "Translation lock poisoned".to_string())?;
            router.set_keys(keys);
            if let Some(patch) = options {
                router.apply_options(patch);
            }
            router.set_provider(provider_type).map_err(|e| e.to_string())
        }
        Err(e) => Err(e),
    };

    let _ = app.emit("translation_backend_status", BackendStatus {
        provider,
        ok: result.is_ok(),
        error: result.as_ref().err().cloned(),
    });
    result
}

/// Update the backend's default target/source language for translation.
/// Called by the frontend whenever the user changes language settings.
#[command]
pub async fn set_translation_languages(
    app: AppHandle,
    target_lang: String,
    source_lang: Option<String>,
) -> Result<(), String> {
    let state = app.state::<AppState>();
    let trans_arc = state.translation.as_ref()
        .ok_or("Translation router not initialized")?;
    let mut router = trans_arc.lock()
        .map_err(|_| "Translation lock poisoned".to_string())?;

    router.set_default_target_lang(target_lang.clone());
    router.set_default_source_lang(source_lang.clone());
    log::info!("Translation languages updated: target={}, source={:?}", target_lang, source_lang);
    Ok(())
}

#[command]
pub async fn translate_text(
    app: AppHandle,
    text: String,
    target_lang: String,
    source_lang: Option<String>,
) -> Result<TranslationResult, String> {
    let state = app.state::<AppState>();
    let trans_arc = state.translation.as_ref()
        .ok_or("Translation router not initialized")?;

    let target = target_lang;
    let source = source_lang.filter(|s| !s.is_empty() && s != "auto");

    // Clone Arc<dyn Provider> and what its answers depend on BEFORE dropping lock
    let (provider, llm_settings, fingerprint) = {
        let router = trans_arc.lock().map_err(|_| "Lock poisoned")?;
        let p = router.get_provider().map_err(|e| e.to_string())?;
        // LLM translation goes through the LLM settings' task routing
        let llm = (router.active_type() == Some(&TranslationProviderType::Llm))
            .then(|| router.options().llm.clone());
        (p, llm, router.options_fingerprint())
        // Lock dropped here — safe to .await below
    };
    let provider_name = match &llm_settings {
        Some(_) => llm_provider_label(&app, &LlmTask::Translation).await,
        None => provider.provider_name().to_string(),
    };

    // Check the cache: same text, target, source, provider (and model), settings
    let scope = crate::translation::cache_scope(&target, source.as_deref(), &provider_name, fingerprint);
    let cached = {
        let router = trans_arc.lock().map_err(|_| "Lock poisoned")?;
        router.cache().get(&text, &scope).map(str::to_string)
    };
    if let Some(cached) = cached {
        return Ok(TranslationResult {
            meeting_id: None,
            segment_id: None,
            original_text: text,
            translated_text: cached,
            source_lang: source.as_deref().unwrap_or("auto").to_string(),
            target_lang: target,
            provider: provider_name,
        });
    }

    // Translate — no lock held, using Arc clone
    let translated = if let Some(settings) = llm_settings {
        translate_with_llm(&app, &LlmTask::Translation, &settings, &text, source.as_deref(), &target, LIVE_LLM_TIMEOUT).await?
    } else {
        // Split long text if needed (>5000 chars for cloud providers)
        let chunks = crate::translation::TranslationRouter::split_long_text(&text, 5000);
        let mut parts = Vec::new();
        for chunk in &chunks {
            // Retry once on failure
            match provider.translate(chunk, source.as_deref(), &target).await {
                Ok(t) => parts.push(t),
                Err(_first_err) => {
                    tokio::time::sleep(std::time::Duration::from_secs(1)).await;
                    match provider.translate(chunk, source.as_deref(), &target).await {
                        Ok(t) => parts.push(t),
                        Err(e) => {
                            // Track consecutive failures
                            let mut router = trans_arc.lock().map_err(|_| "Lock poisoned")?;
                            let count = router.record_failure();
                            if count >= 3 {
                                let _ = app.emit("translation_error", serde_json::json!({
                                    "error": "Translation paused — connection issue",
                                    "consecutive_failures": count,
                                }));
                            }
                            return Err(e.to_string());
                        }
                    }
                }
            }
        }
        // Reset failure counter on success
        {
            let mut router = trans_arc.lock().map_err(|_| "Lock poisoned")?;
            router.reset_failures();
        }
        parts.join("")
    };

    // Cache the result
    {
        let mut router = trans_arc.lock().map_err(|_| "Lock poisoned")?;
        router.cache_mut().insert(&text, &scope, translated.clone());
    }

    Ok(TranslationResult {
        meeting_id: None,
        segment_id: None,
        original_text: text,
        translated_text: translated,
        source_lang: source.as_deref().unwrap_or("auto").to_string(),
        target_lang: target,
        provider: provider_name,
    })
}

#[command]
pub async fn translate_segments(
    app: AppHandle,
    segment_ids: Vec<String>,
    texts: Vec<String>,
    meeting_id: String,
    target_lang: Option<String>,
    source_lang: Option<String>,
) -> Result<(), String> {
    let state = app.state::<AppState>();
    let target = target_lang.ok_or("target_lang is required")?;
    let source = source_lang.filter(|s| !s.is_empty() && s != "auto");
    let source = source.as_deref();

    let trans_arc = state.translation.as_ref()
        .ok_or("Translation router not initialized")?;

    // Clone provider Arc out of lock scope — safe to .await
    let provider = {
        let router = trans_arc.lock().map_err(|_| "Lock poisoned")?;
        router.get_provider().map(|p| {
            let name = p.provider_name().to_string();
            let llm = (router.active_type() == Some(&TranslationProviderType::Llm))
                .then(|| router.options().llm.clone());
            (p, name, llm)
        })
    };
    let (provider_arc, mut provider_name, llm_settings) = match provider {
        Ok(found) => found,
        Err(e) => {
            // Every requested line learns why it stays untranslated.
            let error = e.to_string();
            for (seg_id, text) in segment_ids.iter().zip(texts.iter()) {
                emit_segment_error(&app, &meeting_id, &target, seg_id, text, &error);
            }
            return Err(error);
        }
    };
    if llm_settings.is_some() {
        provider_name = llm_provider_label(&app, &LlmTask::Translation).await;
    }
    // Ids only (no text): one line per request shows a line is translated once.
    log::info!(
        "Translating segment(s) {} into {} via {}",
        segment_ids.join(", "), target, provider_name
    );

    // A failed line doesn't stop the others; the call fails with the first error.
    let mut first_error: Option<String> = None;
    let mut failures_in_a_row = 0usize;
    for (seg_id, text) in segment_ids.iter().zip(texts.iter()) {
        let translated = if failures_in_a_row >= MAX_FAILURES_IN_A_ROW {
            Err(first_error.clone().unwrap_or_default())
        } else {
            match &llm_settings {
                Some(settings) => {
                    translate_with_llm(&app, &LlmTask::Translation, settings, text, source, &target, LIVE_LLM_TIMEOUT).await
                }
                None => provider_arc.translate(text, source, &target).await.map_err(|e| e.to_string()),
            }
        };
        let translated = match translated {
            Ok(translated) => {
                failures_in_a_row = 0;
                translated
            }
            Err(error) => {
                emit_segment_error(&app, &meeting_id, &target, seg_id, text, &error);
                failures_in_a_row += 1;
                first_error.get_or_insert(error);
                continue;
            }
        };

        // Save to DB
        if let Some(ref db_arc) = state.database {
            if let Ok(db) = db_arc.lock() {
                let _ = crate::db::translation::save_translation(
                    db.connection(),
                    seg_id,
                    &meeting_id,
                    source.unwrap_or("auto"),
                    &target,
                    text,
                    &translated,
                    &provider_name,
                );
            }
        }

        // Emit result event
        let result = TranslationResult {
            meeting_id: Some(meeting_id.clone()),
            segment_id: Some(seg_id.clone()),
            original_text: text.clone(),
            translated_text: translated,
            source_lang: source.unwrap_or("auto").to_string(),
            target_lang: target.clone(),
            provider: provider_name.clone(),
        };
        let _ = app.emit("translation_result", &result);
    }

    match first_error {
        Some(error) => Err(error),
        None => Ok(()),
    }
}

/// `translation_error` for one line; `original_text` lets the frontend ignore
/// the failure of a request it already replaced with a newer text, and
/// `meeting_id` and `target_lang` identify the transcript view it belongs to.
fn emit_segment_error(
    app: &AppHandle, meeting_id: &str, target_lang: &str, segment_id: &str, original_text: &str, error: &str,
) {
    let _ = app.emit("translation_error", serde_json::json!({
        "segment_id": segment_id,
        "meeting_id": meeting_id,
        "target_lang": target_lang,
        "original_text": original_text,
        "error": error,
    }));
}

/// `parties` limits the batch to "you" (the user's lines) and/or "them"
/// (everyone else); `None` translates every line.
#[command]
pub async fn translate_batch(
    app: AppHandle,
    meeting_id: String,
    target_lang: Option<String>,
    parties: Option<Vec<String>>,
) -> Result<serde_json::Value, String> {
    let state = app.state::<AppState>();
    let target = target_lang.ok_or("target_lang is required")?;

    // Count total segments and load only untranslated ones (skip already-translated to save API calls)
    let (total, already_done, untranslated): (usize, usize, Vec<(String, String)>) = match speaker_filter(parties.as_deref()) {
        None => (0, 0, Vec::new()),
        Some(filter) => {
            let db_arc = state.database.as_ref().ok_or("DB not initialized")?;
            let db = db_arc.lock().map_err(|_| "DB lock poisoned")?;

            let total = db.connection().query_row(
                &format!("SELECT COUNT(*) FROM transcript_segments ts WHERE ts.meeting_id = ?1 AND ts.is_final = 1{filter}"),
                [&meeting_id],
                |row| row.get::<_, i64>(0),
            ).map_err(|e| e.to_string())? as usize;

            // A translation counts only for the text the line has now: one
            // made while the line was still growing is done again.
            let mut stmt = db.connection().prepare(&format!(
                "SELECT ts.id, ts.text FROM transcript_segments ts
                 WHERE ts.meeting_id = ?1 AND ts.is_final = 1{filter}
                   AND NOT EXISTS (
                     SELECT 1 FROM transcript_translations tt
                     WHERE tt.segment_id = ts.id AND tt.meeting_id = ?1
                       AND tt.target_lang = ?2 AND tt.original_text = ts.text
                   )
                 ORDER BY ts.timestamp_ms"
            )).map_err(|e| e.to_string())?;
            let rows = stmt.query_map([&meeting_id, &target], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            }).map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;

            // Final lines of these parties that already have a translation.
            (total, total.saturating_sub(rows.len()), rows)
        }
    };

    // Nothing to translate — emit completed and return
    if untranslated.is_empty() {
        let _ = app.emit("batch_translation_progress", serde_json::json!({
            "meetingId": meeting_id,
            "completed": total,
            "total": total,
            "targetLang": target,
        }));
        return Ok(serde_json::json!({
            "total": total,
            "alreadyDone": already_done,
            "newlyTranslated": 0,
        }));
    }

    // The provider first: failing after the first progress event would leave
    // the UI's batch progress (and its Translate all button) stuck.
    let (provider_arc, mut provider_name, llm_settings) = {
        let trans_arc = state.translation.as_ref()
            .ok_or("Translation router not initialized")?;
        let router = trans_arc.lock().map_err(|_| "Lock poisoned")?;
        let p = router.get_provider().map_err(|e| e.to_string())?;
        let llm = (router.active_type() == Some(&TranslationProviderType::Llm))
            .then(|| router.options().llm.clone());
        (p, router.active_provider_name(), llm)
    };
    if llm_settings.is_some() {
        provider_name = llm_provider_label(&app, &LlmTask::TranslationBatch).await;
    }

    // Emit initial progress so UI shows the starting point (e.g. 10/24)
    if already_done > 0 {
        let _ = app.emit("batch_translation_progress", serde_json::json!({
            "meetingId": meeting_id,
            "completed": already_done,
            "total": total,
            "targetLang": target,
        }));
    }

    // Translate only untranslated segments in chunks of 10. A failure is
    // reported on its lines and the batch goes on with the next ones.
    let mut completed = already_done;
    let mut newly_translated = 0usize;
    let mut failed = 0usize;
    let mut failures_in_a_row = 0usize;
    let mut first_error: Option<String> = None;
    // Every line this batch dealt with (translated or failed), so the
    // frontend doesn't send them again as "not saved yet".
    let mut handled_ids: Vec<String> = Vec::with_capacity(untranslated.len());
    for chunk in untranslated.chunks(10) {
        let texts: Vec<String> = chunk.iter().map(|(_, t)| t.clone()).collect();
        handled_ids.extend(chunk.iter().map(|(id, _)| id.clone()));

        // One result per line of the chunk.
        let translations: Vec<Result<String, String>> = if failures_in_a_row >= MAX_FAILURES_IN_A_ROW {
            vec![Err(first_error.clone().unwrap_or_default()); texts.len()]
        } else if let Some(settings) = &llm_settings {
            let mut results = Vec::with_capacity(texts.len());
            for text in &texts {
                results.push(
                    translate_with_llm(&app, &LlmTask::TranslationBatch, settings, text, None, &target, BATCH_LLM_TIMEOUT)
                        .await,
                );
            }
            results
        } else {
            match provider_arc.translate_batch(&texts, None, &target).await {
                Ok(results) if results.len() == texts.len() => results.into_iter().map(Ok).collect(),
                Ok(results) => {
                    let error = format!("{provider_name} returned {} translations for {} lines", results.len(), texts.len());
                    vec![Err(error); texts.len()]
                }
                Err(e) => vec![Err(e.to_string()); texts.len()],
            }
        };

        // Save each translation
        for ((seg_id, orig_text), translated) in chunk.iter().zip(translations.iter()) {
            let translated = match translated {
                Ok(translated) => {
                    failures_in_a_row = 0;
                    translated
                }
                Err(error) => {
                    emit_segment_error(&app, &meeting_id, &target, seg_id, orig_text, error);
                    failed += 1;
                    failures_in_a_row += 1;
                    first_error.get_or_insert_with(|| error.clone());
                    continue;
                }
            };
            newly_translated += 1;
            if let Some(ref db_arc) = state.database {
                if let Ok(db) = db_arc.lock() {
                    let _ = crate::db::translation::save_translation(
                        db.connection(), seg_id, &meeting_id,
                        "auto", &target, orig_text, translated, &provider_name,
                    );
                }
            }

            let result = TranslationResult {
                meeting_id: Some(meeting_id.clone()),
                segment_id: Some(seg_id.clone()),
                original_text: orig_text.clone(),
                translated_text: translated.clone(),
                source_lang: "auto".to_string(),
                target_lang: target.clone(),
                provider: provider_name.clone(),
            };
            let _ = app.emit("translation_result", &result);
        }

        // Emit progress
        completed += chunk.len();
        let _ = app.emit("batch_translation_progress", serde_json::json!({
            "meetingId": meeting_id,
            "completed": completed.min(total),
            "total": total,
            "targetLang": target,
        }));
    }

    if newly_translated == 0 {
        if let Some(error) = first_error {
            return Err(error);
        }
    }
    Ok(serde_json::json!({
        "total": total,
        "alreadyDone": already_done,
        "newlyTranslated": newly_translated,
        "failed": failed,
        "firstError": first_error,
        "handledIds": handled_ids,
    }))
}

/// SQL condition (on `ts.speaker`) for the parties a batch covers: `""` for
/// everyone, `None` when no party is selected.
fn speaker_filter(parties: Option<&[String]>) -> Option<&'static str> {
    let Some(parties) = parties else { return Some("") };
    let you = parties.iter().any(|p| p == "you");
    let them = parties.iter().any(|p| p == "them");
    match (you, them) {
        (true, true) => Some(""),
        (true, false) => Some(" AND ts.speaker = 'User'"),
        (false, true) => Some(" AND ts.speaker <> 'User'"),
        (false, false) => None,
    }
}

#[command]
pub async fn detect_language(
    app: AppHandle,
    text: String,
) -> Result<DetectedLanguage, String> {
    let state = app.state::<AppState>();
    let trans_arc = state.translation.as_ref()
        .ok_or("Translation router not initialized")?;
    let provider_arc = {
        let router = trans_arc.lock().map_err(|_| "Lock poisoned")?;
        router.get_provider().map_err(|e| e.to_string())?
        // lock dropped here
    };
    provider_arc.detect_language(&text).await.map_err(|e| e.to_string())
}

/// Tests `provider` with the given draft key (or stored key), region and
/// options, without changing credentials or the active provider. LLM translation
/// translates a real sentence with the model routed to translation.
#[command]
pub async fn test_translation_connection(
    app: AppHandle,
    provider: String,
    region: Option<String>,
    options: Option<TranslationOptionsPatch>,
    api_key: Option<String>,
) -> Result<ConnectionStatus, String> {
    let state = app.state::<AppState>();
    let provider_type = parse_provider(&provider)?;
    let trans_arc = state.translation.as_ref()
        .ok_or("Translation router not initialized")?;

    if provider_type == TranslationProviderType::Llm {
        let (settings, target) = {
            let router = trans_arc.lock().map_err(|_| "Lock poisoned")?;
            (router.options().with(options).llm, router.default_target_lang().to_string())
        };
        let (sample, source) = test_sentence(&target);
        let start = Instant::now();
        let result = translate_with_llm(
            &app, &LlmTask::Translation, &settings, sample, Some(source), &target, TEST_LLM_TIMEOUT,
        ).await;
        let response_ms = start.elapsed().as_millis() as u64;
        return Ok(match result {
            Ok(translated) => ConnectionStatus {
                connected: true, language_count: 0, response_ms, error: None, sample: Some(translated),
            },
            Err(error) => ConnectionStatus {
                connected: false, language_count: 0, response_ms, error: Some(error), sample: None,
            },
        });
    }

    let mut keys = read_keys(&state, region);
    if let Some(api_key) = api_key {
        let key = Some(api_key.trim().to_string()).filter(|key| !key.is_empty());
        match provider_type {
            TranslationProviderType::Microsoft => keys.microsoft = key,
            TranslationProviderType::Google => keys.google = key,
            TranslationProviderType::Deepl => keys.deepl = key,
            _ => {}
        }
    }
    let built = {
        let router = trans_arc.lock().map_err(|_| "Lock poisoned")?;
        let options = router.options().with(options);
        router.build_provider(&provider_type, &keys, &options)
        // lock dropped here
    };
    match built {
        Ok(provider) => provider.test_connection().await.map_err(|e| e.to_string()),
        Err(e) => Ok(ConnectionStatus {
            connected: false, language_count: 0, response_ms: 0, error: Some(e.to_string()), sample: None,
        }),
    }
}

/// A sentence to test translation into `target`, and its language.
fn test_sentence(target: &str) -> (&'static str, &'static str) {
    if crate::translation::lang_map::english_source_name(target) == "English" {
        ("Buenos días a todos, empecemos la reunión.", "es")
    } else {
        ("Good morning, everyone. Let's get started.", "en")
    }
}

#[command]
pub async fn get_translation_languages(
    app: AppHandle,
) -> Result<Vec<Language>, String> {
    let state = app.state::<AppState>();
    let trans_arc = state.translation.as_ref()
        .ok_or("Translation router not initialized")?;
    let provider_arc = {
        let router = trans_arc.lock().map_err(|_| "Lock poisoned")?;
        router.get_provider().map_err(|e| e.to_string())?
        // lock dropped here
    };
    provider_arc.supported_languages().await.map_err(|e| e.to_string())
}

#[command]
pub async fn get_meeting_translations(
    app: AppHandle,
    meeting_id: String,
    target_lang: String,
) -> Result<Vec<TranslationResult>, String> {
    let state = app.state::<AppState>();
    let db_arc = state.database.as_ref().ok_or("DB not initialized")?;
    let db = db_arc.lock().map_err(|_| "DB lock poisoned")?;

    let rows = crate::db::translation::get_meeting_translations(
        db.connection(), &meeting_id, &target_lang
    ).map_err(|e| e.to_string())?;

    Ok(rows.into_iter().map(|r| TranslationResult {
        meeting_id: Some(r.meeting_id),
        segment_id: Some(r.segment_id),
        original_text: r.original_text,
        translated_text: r.translated_text,
        source_lang: r.source_lang,
        target_lang: r.target_lang,
        provider: r.provider,
    }).collect())
}

#[command]
pub async fn get_all_meeting_translations(
    app: AppHandle,
    meeting_id: String,
) -> Result<Vec<TranslationResult>, String> {
    let state = app.state::<AppState>();
    let db_arc = state.database.as_ref().ok_or("DB not initialized")?;
    let db = db_arc.lock().map_err(|_| "DB lock poisoned")?;

    let rows = crate::db::translation::get_all_meeting_translations(
        db.connection(), &meeting_id
    ).map_err(|e| e.to_string())?;

    Ok(rows.into_iter().map(|r| TranslationResult {
        meeting_id: Some(r.meeting_id),
        segment_id: Some(r.segment_id),
        original_text: r.original_text,
        translated_text: r.translated_text,
        source_lang: r.source_lang,
        target_lang: r.target_lang,
        provider: r.provider,
    }).collect())
}

#[command]
pub async fn export_translated_transcript(
    app: AppHandle,
    meeting_id: String,
    target_lang: String,
    format: String,
    live_segments: Option<Vec<TranslationExportSegment>>,
) -> Result<String, String> {
    let state = app.state::<AppState>();
    let db_arc = state.database.as_ref().ok_or("DB not initialized")?;
    let db = db_arc.lock().map_err(|_| "DB lock poisoned")?;
    build_translated_transcript_export(
        db.connection(), &meeting_id, &target_lang, &format, live_segments.unwrap_or_default(),
    )
}

#[derive(Deserialize)]
pub struct TranslationExportSegment {
    id: String,
    text: String,
    speaker: String,
    timestamp_ms: i64,
}

fn build_translated_transcript_export(
    conn: &rusqlite::Connection,
    meeting_id: &str,
    target_lang: &str,
    format: &str,
    live_segments: Vec<TranslationExportSegment>,
) -> Result<String, String> {
    let start_time: String = conn.query_row(
        "SELECT start_time FROM meetings WHERE id = ?1", [meeting_id], |row| row.get(0),
    ).map_err(|e| e.to_string())?;
    let start_ms = chrono::DateTime::parse_from_rfc3339(&start_time)
        .map(|time| time.timestamp_millis())
        .unwrap_or_default();

    // Load segments
    let mut seg_stmt = conn.prepare(
        "SELECT id, text, speaker, timestamp_ms FROM transcript_segments
         WHERE meeting_id = ?1 AND is_final = 1 ORDER BY timestamp_ms"
    ).map_err(|e| e.to_string())?;

    let mut segments: Vec<TranslationExportSegment> = seg_stmt
        .query_map([meeting_id], |row| {
            Ok(TranslationExportSegment {
                id: row.get(0)?, text: row.get(1)?, speaker: row.get(2)?, timestamp_ms: row.get(3)?,
            })
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    // The overlay has new and revised final segments between periodic database saves.
    let mut positions: std::collections::HashMap<_, _> = segments.iter().enumerate()
        .map(|(index, segment)| (segment.id.clone(), index))
        .collect();
    for segment in live_segments {
        if let Some(index) = positions.get(&segment.id) {
            segments[*index] = segment;
        } else {
            positions.insert(segment.id.clone(), segments.len());
            segments.push(segment);
        }
    }
    for segment in &mut segments {
        segment.timestamp_ms = crate::db::meetings::relative_meeting_time_ms(segment.timestamp_ms, start_ms);
    }
    segments.sort_by_key(|segment| segment.timestamp_ms);

    // Load translations
    let translations = crate::db::translation::get_meeting_translations(
        conn, meeting_id, target_lang,
    ).map_err(|e| e.to_string())?;

    let trans_map: std::collections::HashMap<String, String> = translations
        .into_iter()
        .map(|t| (t.segment_id, t.translated_text))
        .collect();

    let mut output = String::new();

    match format {
        "translated_txt" => {
            for TranslationExportSegment { id, speaker, .. } in &segments {
                let translated = trans_map.get(id).map(String::as_str).unwrap_or("[not translated]");
                output.push_str(&format!("{}: {}\n", speaker, translated));
            }
        }
        "bilingual_txt" => {
            for TranslationExportSegment { id, text, speaker, .. } in &segments {
                let translated = trans_map.get(id).map(String::as_str).unwrap_or("[not translated]");
                output.push_str(&format!("{}: {}\n", speaker, text));
                output.push_str(&format!("  → {}\n\n", translated));
            }
        }
        "bilingual_md" => {
            output.push_str("# Translated Transcript\n\n");
            for TranslationExportSegment { id, text, speaker, timestamp_ms } in &segments {
                let minutes = timestamp_ms / 60000;
                let seconds = (timestamp_ms % 60000) / 1000;
                let translated = trans_map.get(id).map(String::as_str).unwrap_or("[not translated]");
                output.push_str(&format!("**{}** _{:02}:{:02}_\n", speaker, minutes, seconds));
                output.push_str(&format!("> {}\n", text));
                output.push_str(&format!("> _{}_\n\n", translated));
            }
        }
        _ => return Err(format!("Unknown export format: {}", format)),
    }

    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn batch_party_filter() {
        let parties = |list: &[&str]| list.iter().map(|p| p.to_string()).collect::<Vec<_>>();
        assert_eq!(speaker_filter(None), Some(""));
        assert_eq!(speaker_filter(Some(&parties(&["you", "them"]))), Some(""));
        assert_eq!(speaker_filter(Some(&parties(&["you"]))), Some(" AND ts.speaker = 'User'"));
        assert_eq!(speaker_filter(Some(&parties(&["them"]))), Some(" AND ts.speaker <> 'User'"));
        assert_eq!(speaker_filter(Some(&parties(&[]))), None);
        assert_eq!(speaker_filter(Some(&parties(&["nobody"]))), None);
    }

    #[test]
    fn test_sentence_is_not_in_the_target_language() {
        assert_eq!(test_sentence("zh-CN").1, "en");
        assert_eq!(test_sentence("en").1, "es");
        assert_eq!(test_sentence("en-GB").1, "es");
    }

    #[test]
    fn bilingual_markdown_uses_elapsed_time_for_mixed_transcript_timestamps() {
        let db = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::migrations::run(&db).unwrap();
        db.execute_batch(
            "INSERT INTO meetings (id, title, start_time) VALUES ('m', 'Sync', '2023-11-14T22:13:20Z');
             INSERT INTO transcript_segments (id, meeting_id, text, speaker, timestamp_ms, is_final, created_at) VALUES
                ('epoch', 'm', 'Hello', 'Them', 1700000001500, 1, ''),
                ('offset', 'm', 'Goodbye', 'User', 62000, 1, '');",
        ).unwrap();
        crate::db::translation::save_translation(&db, "epoch", "m", "en", "es", "Hello", "Hola", "DeepL").unwrap();

        let markdown = build_translated_transcript_export(&db, "m", "es", "bilingual_md", vec![]).unwrap();
        assert!(markdown.contains("**Them** _00:01_\n> Hello\n> _Hola_"));
        assert!(markdown.find("_00:01_").unwrap() < markdown.find("_01:02_").unwrap());
        let live = vec![
            TranslationExportSegment { id: "offset".into(), text: "Updated".into(), speaker: "User".into(), timestamp_ms: 62_000 },
            TranslationExportSegment { id: "new".into(), text: "New line".into(), speaker: "Them".into(), timestamp_ms: 63_000 },
        ];
        let text = build_translated_transcript_export(&db, "m", "es", "bilingual_txt", live).unwrap();
        assert!(text.starts_with("Them: Hello\n  → Hola\n"));
        assert!(text.contains("User: Updated\n"));
        assert!(!text.contains("User: Goodbye\n"));
        assert!(text.contains("Them: New line\n"));
    }

    #[test]
    fn provider_names() {
        assert_eq!(parse_provider("opus-mt"), Ok(TranslationProviderType::OpusMt));
        assert_eq!(parse_provider("llm"), Ok(TranslationProviderType::Llm));
        assert!(parse_provider("soniox").is_err());
    }
}
