use std::sync::OnceLock;

use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
use objc2::sel;
use tauri::AppHandle;

static APP: OnceLock<AppHandle> = OnceLock::new();

/// AppKit's terminate: (application menu, Dock, logout) doesn't go through
/// Tauri's ExitRequested. Add the delegate callback that tao currently omits.
pub(crate) fn install(app: &AppHandle) {
    let Some(delegate) = AnyClass::get(c"TaoAppDelegateParent") else {
        log::warn!("AppKit quit hook: tao's application delegate was not found");
        return;
    };
    let selector = sel!(applicationShouldTerminate:);
    if delegate.instance_method(selector).is_some() {
        log::warn!("AppKit quit hook: tao already handles termination");
        return;
    }
    if APP.set(app.clone()).is_err() {
        return;
    }

    type TerminateCallback = extern "C-unwind" fn(&AnyObject, Sel, &AnyObject) -> usize;
    let callback: TerminateCallback = should_terminate;
    // SAFETY: NSObject's delegate method receives `self`, `_cmd`, and the
    // NSApplication sender and returns an NSUInteger on 64-bit macOS.
    // class_addMethod adds to the registered tao class without replacing an IMP.
    let installed = unsafe {
        objc2::ffi::class_addMethod(
            std::ptr::from_ref(delegate).cast_mut(),
            selector,
            std::mem::transmute::<TerminateCallback, Imp>(callback),
            c"Q@:@".as_ptr(),
        )
    };
    if !installed.as_bool() {
        log::warn!("AppKit quit hook: could not add the delegate method");
    }
}

extern "C-unwind" fn should_terminate(_: &AnyObject, _: Sel, _: &AnyObject) -> usize {
    if let Some(app) = APP.get() {
        if crate::commands::updater_commands::defer_native_quit(app) {
            // ExitRequested is queued on the event loop. Cancel this native
            // request so it can finish first. For system logout this means
            // the user retries logout after NexQ has saved and exited.
            app.exit(0);
            return 0; // NSTerminateCancel
        }
    }
    1 // NSTerminateNow
}
