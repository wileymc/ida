use block2::RcBlock;
use tauri_nspanel::{
    objc2::{AnyThread, MainThreadMarker},
    objc2_app_kit::{NSApplication, NSImage},
    objc2_foundation::{
        ns_string, NSData, NSDistributedNotificationCenter, NSOperationQueue, NSUserDefaults,
    },
};

// Tauri can override NSApp's appearance when IDA sets its own window theme.
// Read the system preference independently, even when the window is hidden.
fn refresh() {
    let mtm = MainThreadMarker::new().expect("Dock updates run on the main queue");
    let style =
        NSUserDefaults::standardUserDefaults().stringForKey(ns_string!("AppleInterfaceStyle"));
    let bytes: &[u8] = if style.as_deref() == Some(ns_string!("Dark")) {
        include_bytes!("../icons/icon-dark.icns")
    } else {
        include_bytes!("../icons/icon.icns")
    };
    if let Some(icon) = NSImage::initWithData(NSImage::alloc(), &NSData::with_bytes(bytes)) {
        // SAFETY: AppKit retains the image and this runs on the main thread.
        unsafe { NSApplication::sharedApplication(mtm).setApplicationIconImage(Some(&icon)) };
    }
}

pub(crate) fn install() {
    let callback = RcBlock::new(|_| refresh());
    // The center retains this observer for the app's lifetime. The block
    // captures no window state and always runs on the main queue.
    let _observer = unsafe {
        NSDistributedNotificationCenter::defaultCenter().addObserverForName_object_queue_usingBlock(
            Some(ns_string!("AppleInterfaceThemeChangedNotification")),
            None,
            Some(&NSOperationQueue::mainQueue()),
            &callback,
        )
    };
    refresh();
}
