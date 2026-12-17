use std::ffi::{c_char, c_void};
use tauri::WebviewWindow;
use tauri_nspanel::{
    objc2::MainThreadMarker,
    objc2_app_kit::{
        NSAutoresizingMaskOptions, NSColor, NSUserInterfaceItemIdentification,
        NSVisualEffectBlendingMode, NSVisualEffectMaterial, NSVisualEffectState,
        NSVisualEffectView, NSWindowOrderingMode, NSWorkspace,
    },
    objc2_foundation::NSString,
    NSWindow,
};

const BACKGROUND_BLUR_RADIUS: i32 = 24;

extern "C" {
    fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
}

fn set_compositor_blur(window: &NSWindow, radius: i32) -> bool {
    let window_id = window.windowNumber();
    if window_id <= 0 {
        return false;
    }
    // Resolve these private CoreGraphics symbols at runtime so the app still
    // launches and can fall back to AppKit if macOS changes either symbol.
    const RTLD_DEFAULT: *mut c_void = -2_isize as *mut c_void;
    unsafe {
        let connection = dlsym(RTLD_DEFAULT, c"CGSDefaultConnectionForThread".as_ptr());
        let set_radius = dlsym(RTLD_DEFAULT, c"CGSSetWindowBackgroundBlurRadius".as_ptr());
        if connection.is_null() || set_radius.is_null() {
            return false;
        }
        let connection: unsafe extern "C" fn() -> *mut c_void = std::mem::transmute(connection);
        let set_radius: unsafe extern "C" fn(*mut c_void, isize, i32) -> i32 =
            std::mem::transmute(set_radius);
        set_radius(connection(), window_id, radius) == 0
    }
}

pub(crate) async fn set_enabled(window: WebviewWindow, enabled: bool) -> Result<bool, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let webview = window.clone();
    window
        .run_on_main_thread(move || {
            let _ = tx.send(update_backdrop(&webview, enabled));
        })
        .map_err(|e| e.to_string())?;
    rx.await.map_err(|e| e.to_string())?
}

fn update_backdrop(webview: &WebviewWindow, enabled: bool) -> Result<bool, String> {
    let mtm = MainThreadMarker::new().ok_or("Window backdrop requires the main thread")?;
    // The live webview owns the NSWindow while we update its content view.
    let ptr = webview.ns_window().map_err(|e| e.to_string())?;
    let window = unsafe { ptr.cast::<NSWindow>().as_ref() }.ok_or("Missing native window")?;
    let enabled =
        enabled && !NSWorkspace::sharedWorkspace().accessibilityDisplayShouldReduceTransparency();
    let content = window.contentView().ok_or("Missing window content view")?;
    let id = NSString::from_str("org.idacommunity.desktop.liquid-glass");
    let existing = content.subviews().iter().find(|view| {
        view.identifier()
            .is_some_and(|name| name.isEqualToString(&id))
    });

    if enabled {
        window.setOpaque(false);
        // A zero-alpha background makes AppKit treat the window as a custom shape.
        let background = NSColor::clearColor().colorWithAlphaComponent(0.01);
        window.setBackgroundColor(Some(&background));

        if set_compositor_blur(window, BACKGROUND_BLUR_RADIUS) {
            if let Some(blur) = existing {
                blur.removeFromSuperview();
            }
        } else if existing.is_none() {
            let blur = NSVisualEffectView::initWithFrame(mtm.alloc(), content.bounds());
            blur.setIdentifier(Some(&id));
            blur.setMaterial(NSVisualEffectMaterial::Sidebar);
            blur.setBlendingMode(NSVisualEffectBlendingMode::BehindWindow);
            blur.setState(NSVisualEffectState::Active);
            blur.setAutoresizingMask(
                NSAutoresizingMaskOptions::ViewWidthSizable
                    | NSAutoresizingMaskOptions::ViewHeightSizable,
            );
            content.addSubview_positioned_relativeTo(&blur, NSWindowOrderingMode::Below, None);
        }
    } else {
        set_compositor_blur(window, 0);
        if let Some(blur) = existing {
            blur.removeFromSuperview();
        }
        let tauri::window::Color(r, g, b, _) = super::MAIN_WINDOW_BACKGROUND;
        let background = NSColor::colorWithRed_green_blue_alpha(
            f64::from(r) / 255.0,
            f64::from(g) / 255.0,
            f64::from(b) / 255.0,
            1.0,
        );
        window.setBackgroundColor(Some(&background));
        window.setOpaque(true);
    }

    Ok(enabled)
}
