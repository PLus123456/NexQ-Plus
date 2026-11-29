use std::ffi::OsStr;
use std::sync::atomic::{AtomicU8, Ordering};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{command, AppHandle, Emitter, ExitRequestApi, Listener, Manager, State};
use tauri_plugin_store::StoreExt;
use tauri_plugin_updater::{Update, Updater, UpdaterExt};

use crate::state::AppState;

mod download;
use download::{download_with_timeout, with_download_slot};
pub(crate) use download::UpdateDownloadSlot;

/// Plugin-store file and keys for the updater preferences ("Automatic updates",
/// "Skip this version"). Written by the frontend (`useUpdater`); read at quit.
const SETTINGS_STORE: &str = "nexq-settings.json";
const AUTO_UPDATE_KEY: &str = "auto_update";
const SKIPPED_VERSION_KEY: &str = "skipped_version";

const UPDATE_CHECK_LIMIT: Duration = Duration::from_secs(30);
/// How long Restart waits for the last recording to finish saving.
const RECORDING_WAIT_LIMIT: Duration = Duration::from_secs(120);
/// A quit during startup waits for capture to connect and drain before saving.
const MEETING_END_LIMIT: Duration = Duration::from_secs(120);
/// How long quit waits for recording compression or history cleanup.
const QUIT_RECORDING_WAIT_LIMIT: Duration = Duration::from_secs(600);
/// A repeated quit still gives the native recorder and database a chance to finish.
const FORCE_QUIT_LIMIT: Duration = Duration::from_secs(5);
/// A second Quit this soon after the first is a double press, not a request
/// to drop what is still being saved.
const QUIT_REPEAT_GRACE: Duration = Duration::from_secs(2);

/// Passed to the installer for an install on quit. The NSIS installer
/// forwards everything after `/ARGS` to the NexQ it relaunches (`/R`), and
/// a NexQ started with this argument exits at once (`run`), so quitting
/// with an update installs it without reopening the app.
pub const POST_UPDATE_QUIT_ARG: &str = "--nexq-post-update-quit";

/// True when the process was relaunched by an update installed on quit.
pub fn is_post_update_quit<I, S>(args: I) -> bool
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    args.into_iter()
        .any(|a| a.as_ref() == OsStr::new(POST_UPDATE_QUIT_ARG))
}

const QUIT_IDLE: u8 = 0;
const QUIT_SAVING: u8 = 1;
const QUIT_READY: u8 = 2;
const QUIT_FAILED: u8 = 3;
const QUIT_FORCING: u8 = 4;
const QUIT_FINISHING: u8 = 5;
static QUIT_STATE: AtomicU8 = AtomicU8::new(QUIT_IDLE);
static FORCE_QUIT: tokio::sync::Notify = tokio::sync::Notify::const_new();
/// When the current quit started saving (see `QUIT_REPEAT_GRACE`).
static QUIT_SAVING_SINCE: std::sync::Mutex<Option<Instant>> = std::sync::Mutex::new(None);

fn quit_saving_for() -> Duration {
    QUIT_SAVING_SINCE
        .lock()
        .ok()
        .and_then(|since| *since)
        .map_or(Duration::ZERO, |since| since.elapsed())
}

/// Information about an available update.
#[derive(Debug, Clone, Serialize)]
pub struct UpdateInfo {
    pub version: String,
    pub body: Option<String>,
    pub date: Option<String>,
}

impl UpdateInfo {
    fn from_update(update: &Update) -> Self {
        Self {
            version: update.version.clone(),
            body: update.body.clone(),
            date: update.date.map(|d| d.to_string()),
        }
    }
}

/// A downloaded update waiting to be installed (on Restart or on quit).
pub struct PendingUpdate {
    /// Installs and reopens NexQ (Restart).
    pub update: Update,
    /// The same release with [`POST_UPDATE_QUIT_ARG`] for the installer
    /// (installs on quit without reopening). `None` if it couldn't be
    /// fetched; quit then installs with `update`.
    pub quit_update: Option<Update>,
    pub bytes: Vec<u8>,
    pub info: UpdateInfo,
}

/// Check for an available update.
///
/// Returns `Some(UpdateInfo)` if a newer version is available, or `None` if the
/// app is already up-to-date.
#[command]
pub async fn check_for_update(app: AppHandle) -> Result<Option<UpdateInfo>, String> {
    Ok(check_latest(&app)
        .await?
        .as_ref()
        .map(UpdateInfo::from_update))
}

async fn check_latest(app: &AppHandle) -> Result<Option<Update>, String> {
    let updater = app
        .updater()
        .map_err(|e| format!("Failed to get updater: {}", e))?;
    check_with_timeout(&updater).await
}

async fn check_with_timeout(updater: &Updater) -> Result<Option<Update>, String> {
    tokio::time::timeout(UPDATE_CHECK_LIMIT, updater.check())
        .await
        .map_err(|_| "Checking for an update timed out".to_string())?
        .map_err(|e| format!("Failed to check for update: {e}"))
}

/// Download the latest update in the background and keep the bytes in
/// `AppState.pending_update` (nothing is installed yet).
///
/// Broadcasts the start and progress of a download, then its result.
#[command]
pub async fn download_update(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<UpdateInfo, String> {
    with_download_slot(
        &state.update_download,
        download_into_pending(&app, &state),
        |result| match result {
            Ok(info) => {
                let _ = app.emit("update_downloaded", info);
            }
            Err(message) => report_download_failure(&app, message),
        },
        || report_download_failure(&app, "Downloading the update was cancelled"),
    )
    .await
}

fn report_download_failure(app: &AppHandle, message: &str) {
    let _ = app.emit(
        "update_download_failed",
        serde_json::json!({ "message": message }),
    );
}

async fn download_into_pending(app: &AppHandle, state: &AppState) -> Result<UpdateInfo, String> {
    let update = check_latest(app)
        .await?
        .ok_or_else(|| "No update available".to_string())?;
    let info = UpdateInfo::from_update(&update);

    // Already downloaded this version — nothing to do.
    if let Ok(pending) = state.pending_update.lock() {
        if let Some(p) = pending.as_ref() {
            if p.info.version == info.version {
                return Ok(p.info.clone());
            }
        }
    }

    let _ = app.emit("update_download_started", &info);
    let progress_app = app.clone();
    let bytes = download_with_timeout(|progress| async {
        update
            .download(
                move |chunk_length, content_length| {
                    progress.received(chunk_length);
                    let _ = progress_app.emit(
                        "update_download_progress",
                        serde_json::json!({
                            "chunk_length": chunk_length,
                            "content_length": content_length,
                        }),
                    );
                },
                || {},
            )
            .await
            .map_err(|e| format!("Failed to download update: {e}"))
    })
    .await?;

    log::info!(
        "Update v{} downloaded ({} bytes)",
        info.version,
        bytes.len()
    );
    #[cfg(target_os = "windows")]
    let quit_update = quit_variant(app, &info.version).await;
    #[cfg(not(target_os = "windows"))]
    let quit_update = None;

    *state
        .pending_update
        .lock()
        .map_err(|e| format!("Failed to lock pending update: {}", e))? = Some(PendingUpdate {
        update,
        quit_update,
        bytes,
        info: info.clone(),
    });

    Ok(info)
}

/// `version` as an [`Update`] whose installer gets [`POST_UPDATE_QUIT_ARG`]
/// (installer arguments are fixed when the updater is built).
#[cfg(target_os = "windows")]
async fn quit_variant(app: &AppHandle, version: &str) -> Option<Update> {
    let checked = match app
        .updater_builder()
        .installer_arg(POST_UPDATE_QUIT_ARG)
        .build()
    {
        Ok(updater) => check_with_timeout(&updater).await,
        Err(e) => Err(e.to_string()),
    };
    match checked {
        Ok(Some(update)) if update.version == version => Some(update),
        Ok(_) => {
            log::warn!("Install-on-quit variant of v{version} not found; quit will reopen NexQ after installing");
            None
        }
        Err(e) => {
            log::warn!("Install-on-quit variant of v{version} unavailable ({e}); quit will reopen NexQ after installing");
            None
        }
    }
}

/// The downloaded update waiting to be installed, if any.
#[command]
pub async fn get_pending_update(state: State<'_, AppState>) -> Result<Option<UpdateInfo>, String> {
    let pending = state
        .pending_update
        .lock()
        .map_err(|e| format!("Failed to lock pending update: {}", e))?;
    Ok(pending.as_ref().map(|p| p.info.clone()))
}

/// Install the downloaded update now. On Windows the NSIS installer is launched
/// in passive mode (`/P /R`: progress only, relaunches NexQ) and this process
/// exits, so on success this never returns. On macOS the bundle is replaced
/// in place and NexQ restarts itself. (Install on quit passes
/// [`POST_UPDATE_QUIT_ARG`] so the relaunched NexQ exits at once.)
///
/// Waits (up to 2 min) for post-meeting recording pipelines first, so ending a
/// meeting right before the restart doesn't lose its recording.
/// Refuses while a meeting is active, or if the recording is still saving
/// after the wait.
#[command]
pub async fn install_update_now(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let _lifecycle = state
        .meeting_lifecycle
        .try_lock()
        .map_err(|_| "A meeting or update is already in progress".to_string())?;
    if quit_pending() {
        return Err("NexQ is already quitting".to_string());
    }
    if state.meeting_active.load(Ordering::SeqCst) {
        return Err("End the meeting before updating".to_string());
    }
    if !wait_for_recording_work(&state, RECORDING_WAIT_LIMIT).await {
        return Err("Still saving a recording or deleting meeting history — try again in a moment".to_string());
    }
    if quit_pending() {
        return Err("NexQ is already quitting".to_string());
    }
    {
        let pending = state
            .pending_update
            .lock()
            .map_err(|e| format!("Failed to lock pending update: {e}"))?;
        let update = pending.as_ref().ok_or("No downloaded update to install")?;
        install_downloaded(update, InstallFor::Restart)?;
    }
    // macOS replaces the app bundle in place and returns: relaunch it.
    #[cfg(not(target_os = "windows"))]
    app.restart();
    #[cfg(target_os = "windows")]
    {
        let _ = app;
        Ok(())
    }
}

/// Wait for recording pipelines and history cleanup. Returns false on timeout.
async fn wait_for_recording_work(state: &AppState, limit: Duration) -> bool {
    let deadline = Instant::now() + limit;
    while state.has_pending_recording_work() {
        if Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    true
}

/// Why the downloaded update is installed.
#[derive(Clone, Copy)]
enum InstallFor {
    /// Restart pill: NexQ reopens after installing.
    Restart,
    /// Quit: the installer's relaunch exits at once.
    Quit,
}

fn install_downloaded(p: &PendingUpdate, why: InstallFor) -> Result<(), String> {
    let update = match why {
        InstallFor::Quit => p.quit_update.as_ref().unwrap_or(&p.update),
        InstallFor::Restart => &p.update,
    };

    log::info!("Installing update v{}...", p.info.version);
    // The plugin's default `on_before_exit` hook runs `cleanup_before_exit`
    // (drops plugin stores, flushing pending saves; clears the tray icon)
    // before the process exits.
    update
        .install(&p.bytes)
        .map_err(|e| format!("Failed to install update: {}", e))
}

/// True while a quit is saving the meeting and its recordings or exiting.
/// Tray actions that would start new work are ignored meanwhile.
pub fn quit_pending() -> bool {
    !matches!(QUIT_STATE.load(Ordering::SeqCst), QUIT_IDLE | QUIT_FAILED)
}

/// A successful normal end or a new meeting restores the normal quit path.
pub(super) fn reset_failed_quit(app: &AppHandle) {
    if reset_failed_quit_state(&QUIT_STATE) {
        let _ = app.emit("nexq:quit_reset", ());
    }
}

fn reset_failed_quit_state(state: &AtomicU8) -> bool {
    state
        .compare_exchange(QUIT_FAILED, QUIT_IDLE, Ordering::SeqCst, Ordering::SeqCst)
        .is_ok()
}

pub(super) fn forced_quit_pending() -> bool {
    matches!(QUIT_STATE.load(Ordering::SeqCst), QUIT_FORCING | QUIT_READY)
}

pub(super) async fn wait_for_forced_quit() {
    let notified = FORCE_QUIT.notified();
    if !forced_quit_pending() {
        notified.await;
    }
}

/// Whether a quit is deferred (waiting for meeting data to save), so
/// the frontend doesn't start a meeting meanwhile (e.g. Ctrl+M).
#[command]
pub fn is_quit_pending() -> bool {
    quit_pending()
}

#[derive(Debug, PartialEq, Eq)]
enum QuitAction {
    Prepare,
    Force,
    Wait,
    Allow,
}

/// `saving_for`: how long the current quit has been saving. A second explicit
/// Quit during the save forces the exit, unless it comes within
/// `QUIT_REPEAT_GRACE` (a double press). After a failed save it forces at once.
fn request_quit(state: &AtomicU8, explicit: bool, saving_for: Duration) -> QuitAction {
    loop {
        let current = state.load(Ordering::SeqCst);
        let (next, action) = match current {
            QUIT_IDLE => (QUIT_SAVING, QuitAction::Prepare),
            QUIT_SAVING if explicit && saving_for >= QUIT_REPEAT_GRACE => (QUIT_FORCING, QuitAction::Force),
            QUIT_FAILED if explicit => (QUIT_FORCING, QuitAction::Force),
            QUIT_READY => return QuitAction::Allow,
            _ => return QuitAction::Wait,
        };
        if state.compare_exchange(current, next, Ordering::SeqCst, Ordering::SeqCst).is_ok() {
            return action;
        }
    }
}

fn mark_quit_failed(state: &AtomicU8) -> bool {
    state.compare_exchange(QUIT_SAVING, QUIT_FAILED, Ordering::SeqCst, Ordering::SeqCst)
        .is_ok()
}

/// `RunEvent::ExitRequested` handler (tray Quit calls `app.exit(0)`). A
/// window destruction can produce an implicit request, which isn't a second click.
pub fn on_exit_requested(app: &AppHandle, api: &ExitRequestApi, code: Option<i32>) {
    match request_quit(&QUIT_STATE, code.is_some(), quit_saving_for()) {
        QuitAction::Prepare => {
            if let Ok(mut since) = QUIT_SAVING_SINCE.lock() {
                *since = Some(Instant::now());
            }
            api.prevent_exit();
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                let prepared = tokio::select! {
                    prepared = prepare_quit(&app) => prepared,
                    _ = wait_for_forced_quit() => return,
                };
                match prepared {
                    Ok(()) if QUIT_STATE.compare_exchange(QUIT_FINISHING, QUIT_READY, Ordering::SeqCst, Ordering::SeqCst).is_ok() => {
                        app.exit(code.unwrap_or(0));
                    }
                    Err(e) if mark_quit_failed(&QUIT_STATE) => {
                        log::warn!("Quit deferred work failed, leaving NexQ open: {e}");
                        emit_quit_notice(&app, "nexq:quit_failed", QUIT_FAILED);
                    }
                    _ => {}
                }
            });
        }
        QuitAction::Force => {
            api.prevent_exit();
            FORCE_QUIT.notify_waiters();
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                // Keep the hard wait separate from cleanup, which may be blocked
                // by a device, the lifecycle lock or a synchronous database call.
                let cleanup_app = app.clone();
                let cleanup = tokio::spawn(async move {
                    super::meeting_commands::force_end_active_meeting(&cleanup_app).await
                });
                match tokio::time::timeout(FORCE_QUIT_LIMIT, cleanup).await {
                    Ok(Ok(Ok(()))) => {}
                    Ok(Ok(Err(error))) => log::warn!("Forced quit meeting cleanup failed: {error}"),
                    Ok(Err(error)) => log::warn!("Forced quit cleanup task failed: {error}"),
                    Err(_) => log::warn!("Forced quit meeting cleanup timed out"),
                }
                QUIT_STATE.store(QUIT_READY, Ordering::SeqCst);
                app.exit(code.unwrap_or(0));
            });
        }
        QuitAction::Allow => {}
        QuitAction::Wait => api.prevent_exit(),
    }
}

fn emit_quit_notice(app: &AppHandle, event: &str, expected_state: u8) {
    if QUIT_STATE.load(Ordering::SeqCst) != expected_state {
        return;
    }
    let any_visible = ["launcher", "overlay"].into_iter().any(|label| {
        app.get_webview_window(label).is_some_and(|window| {
            window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(false)
        })
    });
    if !any_visible {
        crate::show_launcher(app);
    }
    if QUIT_STATE.load(Ordering::SeqCst) == expected_state {
        let _ = app.emit(event, ());
    }
}

/// Native macOS quit can continue immediately if nothing needs saving. Try
/// the lifecycle lock so a meeting still in startup can't slip through.
#[cfg(target_os = "macos")]
pub(crate) fn defer_native_quit(app: &AppHandle) -> bool {
    let current = QUIT_STATE.load(Ordering::SeqCst);
    match current {
        QUIT_READY => return false,
        QUIT_IDLE | QUIT_FAILED => {}
        _ => return true,
    }
    let Some(state) = app.try_state::<AppState>() else {
        return false;
    };
    let Ok(_lifecycle) = state.meeting_lifecycle.try_lock() else {
        return true;
    };
    if state.meeting_active.load(Ordering::SeqCst) || state.has_pending_recording_work() {
        return true;
    }
    let version = match state.pending_update.try_lock() {
        Ok(pending) => pending.as_ref().map(|update| update.info.version.clone()),
        Err(_) => return true,
    };
    if version.as_deref().is_some_and(|version| {
        auto_update_enabled(app) && skipped_version(app).as_deref() != Some(version)
    }) {
        return true;
    }
    matches!(
        QUIT_STATE.compare_exchange(current, QUIT_READY, Ordering::SeqCst, Ordering::SeqCst),
        Err(observed) if observed != QUIT_READY
    )
}

#[cfg(test)]
mod quit_tests {
    use super::*;

    #[test]
    fn quit_after_a_failed_save_forces_exit() {
        let state = AtomicU8::new(QUIT_IDLE);
        assert_eq!(request_quit(&state, true, Duration::ZERO), QuitAction::Prepare);
        assert!(mark_quit_failed(&state));
        // The failure was shown: no double-press grace applies.
        assert_eq!(request_quit(&state, true, Duration::ZERO), QuitAction::Force);
        assert_eq!(request_quit(&state, true, Duration::ZERO), QuitAction::Wait);
    }

    #[test]
    fn a_quick_second_quit_during_the_save_is_a_double_press() {
        let state = AtomicU8::new(QUIT_IDLE);
        assert_eq!(request_quit(&state, true, Duration::ZERO), QuitAction::Prepare);
        assert_eq!(request_quit(&state, true, Duration::from_millis(300)), QuitAction::Wait);
        assert_eq!(request_quit(&state, true, QUIT_REPEAT_GRACE - Duration::from_millis(1)), QuitAction::Wait);
        assert_eq!(request_quit(&state, true, QUIT_REPEAT_GRACE), QuitAction::Force);
    }

    #[test]
    fn quit_during_recording_save_forces_exit() {
        let state = AtomicU8::new(QUIT_IDLE);
        assert_eq!(request_quit(&state, true, Duration::ZERO), QuitAction::Prepare);
        assert_eq!(request_quit(&state, false, QUIT_REPEAT_GRACE), QuitAction::Wait);
        assert_eq!(request_quit(&state, true, QUIT_REPEAT_GRACE), QuitAction::Force);
        assert_eq!(request_quit(&state, true, QUIT_REPEAT_GRACE), QuitAction::Wait);
        assert!(!mark_quit_failed(&state));
    }

    #[test]
    fn successful_meeting_end_clears_only_a_previous_quit_failure() {
        let state = AtomicU8::new(QUIT_IDLE);
        assert_eq!(request_quit(&state, true, Duration::ZERO), QuitAction::Prepare);
        assert!(!reset_failed_quit_state(&state));
        assert!(mark_quit_failed(&state));
        assert!(reset_failed_quit_state(&state));
        assert_eq!(request_quit(&state, true, Duration::ZERO), QuitAction::Prepare);
        assert_eq!(request_quit(&state, true, QUIT_REPEAT_GRACE), QuitAction::Force);
        assert!(!reset_failed_quit_state(&state));
    }
}

async fn prepare_quit(app: &AppHandle) -> Result<(), String> {
    let state = app.state::<AppState>();
    let meeting_id = {
        let _lifecycle = state.meeting_lifecycle.lock().await;
        super::meeting_commands::active_meeting_id(&state)?
    };
    if let Some(meeting_id) = meeting_id {
        // Ending can take a while (draining speech recognition, the overlay's
        // save): say so, and what a second Quit does, before anything else.
        emit_quit_notice(app, "nexq:quit_saving_meeting", QUIT_SAVING);
        end_meeting_on_quit(app, &state, &meeting_id).await?;
    }
    if state.recording_jobs.load(Ordering::SeqCst) > 0 {
        emit_quit_notice(app, "nexq:quit_saving_recording", QUIT_SAVING);
    }
    let work_drained = wait_for_recording_work(&state, QUIT_RECORDING_WAIT_LIMIT).await;

    let _lifecycle = state.meeting_lifecycle.lock().await;
    if state.meeting_active.load(Ordering::SeqCst) {
        return Err("The meeting is still active".to_string());
    }
    // A repeat request can force a quit during saving, but must not interrupt
    // an updater that has already started replacing files.
    if QUIT_STATE.compare_exchange(QUIT_SAVING, QUIT_FINISHING, Ordering::SeqCst, Ordering::SeqCst).is_ok() {
        if work_drained {
            if let Err(e) = install_on_quit(app, &state) {
                log::error!("Install on quit failed: {e}");
            }
        } else {
            log::warn!("Recording compression or history cleanup did not finish before quitting");
        }
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MeetingEndEvent {
    meeting_id: String,
    window: Option<String>,
    message: Option<String>,
}

async fn end_meeting_on_quit(
    app: &AppHandle,
    state: &AppState,
    meeting_id: &str,
) -> Result<(), String> {
    let (send, mut receive) = tokio::sync::mpsc::channel(1);
    let send_failed = send.clone();
    let expected_id = meeting_id.to_string();
    let ended = app.listen_any("nexq:meeting_ended", move |event| {
        if let Ok(payload) = serde_json::from_str::<MeetingEndEvent>(event.payload()) {
            if payload.meeting_id == expected_id && payload.window.as_deref() == Some("launcher") {
                let _ = send.try_send(Ok(()));
            }
        }
    });
    let expected_id = meeting_id.to_string();
    let failed = app.listen_any("nexq:meeting_end_failed", move |event| {
        if let Ok(payload) = serde_json::from_str::<MeetingEndEvent>(event.payload()) {
            if payload.meeting_id == expected_id {
                let message = payload
                    .message
                    .unwrap_or_else(|| "The meeting could not be saved".to_string());
                let _ = send_failed.try_send(Err(message));
            }
        }
    });

    let mut retry = tokio::time::interval(Duration::from_secs(2));
    let save = tokio::time::timeout(MEETING_END_LIMIT, async {
        loop {
            tokio::select! {
                Some(outcome) = receive.recv() => return outcome,
                _ = retry.tick() => {
                    if !state.meeting_active.load(Ordering::SeqCst) {
                        return Ok(());
                    }
                    // The launcher may still be finishing start. Its end flow
                    // coalesces repeated stop requests for this meeting.
                    app.emit_to("launcher", "tray_stop_meeting", serde_json::json!({ "meetingId": meeting_id }))
                        .map_err(|e| format!("Couldn't request meeting shutdown: {e}"))?;
                }
            }
        }
    });
    // Remove both listeners even when a repeat quit interrupts the wait.
    let _listeners = MeetingEndListeners { app, ended, failed };
    let result = save.await;
    result.unwrap_or_else(|_| Err("Timed out waiting for the meeting to be saved".to_string()))
}

struct MeetingEndListeners<'a> {
    app: &'a AppHandle,
    ended: tauri::EventId,
    failed: tauri::EventId,
}

impl Drop for MeetingEndListeners<'_> {
    fn drop(&mut self) {
        self.app.unlisten(self.ended);
        self.app.unlisten(self.failed);
    }
}

fn install_on_quit(app: &AppHandle, state: &AppState) -> Result<(), String> {
    if !auto_update_enabled(app) {
        return Ok(());
    }
    let skipped = skipped_version(app);
    let pending = state
        .pending_update
        .lock()
        .map_err(|e| format!("Failed to lock pending update: {e}"))?;
    if let Some(update) = pending.as_ref() {
        if skipped.as_deref() != Some(update.info.version.as_str()) {
            install_downloaded(update, InstallFor::Quit)?;
        }
    }
    Ok(())
}

fn setting(app: &AppHandle, key: &str) -> Option<serde_json::Value> {
    app.store(SETTINGS_STORE)
        .ok()
        .and_then(|store| store.get(key))
}

/// "Automatic updates" preference; defaults to on when unset or unreadable.
fn auto_update_enabled(app: &AppHandle) -> bool {
    setting(app, AUTO_UPDATE_KEY)
        .and_then(|v| v.as_bool())
        .unwrap_or(true)
}

fn skipped_version(app: &AppHandle) -> Option<String> {
    setting(app, SKIPPED_VERSION_KEY).and_then(|v| v.as_str().map(str::to_string))
}

#[cfg(test)]
mod tests {
    use super::{
        is_post_update_quit, wait_for_recording_work, AppState, Duration, Ordering,
        POST_UPDATE_QUIT_ARG,
    };

    #[test]
    fn relaunch_after_install_on_quit_is_recognised() {
        assert!(is_post_update_quit([
            r"C:\NexQ\nexq.exe",
            POST_UPDATE_QUIT_ARG
        ]));
        assert!(is_post_update_quit(vec![
            std::ffi::OsString::from("nexq.exe"),
            std::ffi::OsString::from("--flag"),
            std::ffi::OsString::from(POST_UPDATE_QUIT_ARG),
        ]));
    }

    #[test]
    fn normal_launch_and_restart_relaunch_are_not_post_update_quit() {
        assert!(!is_post_update_quit(["nexq.exe"]));
        assert!(!is_post_update_quit(Vec::<String>::new()));
        assert!(!is_post_update_quit([
            "nexq.exe",
            "--nexq-post-update-quit-later"
        ]));
    }

    #[tokio::test]
    async fn only_finishes_waiting_when_recording_jobs_are_drained() {
        let state = AppState::new();
        state.recording_jobs.store(1, Ordering::SeqCst);
        assert!(!wait_for_recording_work(&state, Duration::ZERO).await);
        state.recording_jobs.store(0, Ordering::SeqCst);
        assert!(wait_for_recording_work(&state, Duration::ZERO).await);
    }
}
