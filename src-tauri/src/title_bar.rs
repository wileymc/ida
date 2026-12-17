use block2::RcBlock;
use std::{cell::RefCell, collections::HashMap};
use tauri::{Manager, WebviewWindow};
use tauri_nspanel::{
    objc2::{
        msg_send,
        rc::Retained,
        runtime::{AnyClass, ProtocolObject},
        sel,
    },
    objc2_app_kit::{
        NSView, NSWindowButton, NSWindowDidEnterFullScreenNotification,
        NSWindowDidExitFullScreenNotification, NSWindowDidUpdateNotification, NSWindowStyleMask,
    },
    objc2_foundation::{NSNotificationCenter, NSObjectProtocol, NSOperationQueue, NSPoint},
    NSWindow,
};

// These two offsets follow the web layout. Button size and spacing use AppKit points.
const SIDEBAR_ICON_LEFT: f64 = 16.0;
const LIGHT_CENTER_Y: f64 = 18.0;
const LIGHT_CENTER_SPACING: f64 = 23.0;

struct WindowControlsObserver {
    tokens: [Retained<ProtocolObject<dyn NSObjectProtocol>>; 3],
    last_geometry: Option<(f64, f64)>,
}

thread_local! {
    static WINDOW_CONTROLS_OBSERVERS: RefCell<HashMap<usize, WindowControlsObserver>> = RefCell::default();
}

pub(crate) fn observe_window_controls(window: &WebviewWindow) {
    let webview = window.clone();
    let _ = window.run_on_main_thread(move || {
        // The live webview owns its NSWindow for the duration of this callback.
        let Some(native) = (unsafe {
            webview
                .ns_window()
                .ok()
                .and_then(|ptr| ptr.cast::<NSWindow>().as_ref())
        }) else {
            return;
        };
        let key = native as *const NSWindow as usize;
        let observed_webview = webview.clone();
        let callback = RcBlock::new(move |_| update_window_controls(&observed_webview, false));

        // AppKit can restore its default frames during resize and fullscreen transitions.
        let tokens = unsafe {
            [
                NSWindowDidUpdateNotification,
                NSWindowDidEnterFullScreenNotification,
                NSWindowDidExitFullScreenNotification,
            ]
            .map(|name| {
                NSNotificationCenter::defaultCenter().addObserverForName_object_queue_usingBlock(
                    Some(name),
                    Some(native),
                    Some(&NSOperationQueue::mainQueue()),
                    &callback,
                )
            })
        };
        WINDOW_CONTROLS_OBSERVERS.with_borrow_mut(|observers| {
            observers.insert(
                key,
                WindowControlsObserver {
                    tokens,
                    last_geometry: None,
                },
            );
        });

        let app = webview.app_handle().clone();
        webview.on_window_event(move |event| {
            if matches!(event, tauri::WindowEvent::Destroyed) {
                let _ = app.run_on_main_thread(move || {
                    let observer = WINDOW_CONTROLS_OBSERVERS
                        .with_borrow_mut(|observers| observers.remove(&key));
                    if let Some(observer) = observer {
                        for token in observer.tokens {
                            unsafe {
                                NSNotificationCenter::defaultCenter()
                                    .removeObserver((*token).as_ref())
                            };
                        }
                    }
                });
            }
        });
    });
}

pub(crate) fn publish_window_controls(window: &WebviewWindow) {
    let webview = window.clone();
    let _ = window.run_on_main_thread(move || update_window_controls(&webview, true));
}

fn update_window_controls(webview: &WebviewWindow, new_document: bool) {
    // Both callers run on the main thread with a live webview handle.
    let Some(window) = (unsafe {
        webview
            .ns_window()
            .ok()
            .and_then(|ptr| ptr.cast::<NSWindow>().as_ref())
    }) else {
        return;
    };
    let key = window as *const NSWindow as usize;
    let previous = WINDOW_CONTROLS_OBSERVERS.with_borrow(|observers| {
        observers
            .get(&key)
            .and_then(|observer| observer.last_geometry)
    });
    // Keep the last usable measurements while AppKit is rearranging its views.
    let Some(geometry) = layout_window_controls(window).or(previous) else {
        return;
    };
    if !new_document && Some(geometry) == previous {
        return;
    }

    let (center_y, right) = geometry;
    if webview.eval(format!(
        "document.documentElement?.style.setProperty('--desktop-sidebar-icon-left', '{SIDEBAR_ICON_LEFT}px');\
         document.documentElement?.style.setProperty('--native-window-controls-center-y', '{center_y}px');\
         document.documentElement?.style.setProperty('--native-window-controls-right', '{right}px');"
    )).is_ok() {
        WINDOW_CONTROLS_OBSERVERS.with_borrow_mut(|observers| {
            if let Some(observer) = observers.get_mut(&key) {
                observer.last_geometry = Some(geometry);
            }
        });
    }
}

fn layout_window_controls(window: &NSWindow) -> Option<(f64, f64)> {
    let close = window.standardWindowButton(NSWindowButton::CloseButton)?;
    // The window owns these views while we lay them out on the main thread.
    let container = unsafe { close.superview()?.superview()? };
    if window.styleMask().contains(NSWindowStyleMask::FullScreen) {
        if container.bounds().size != container.frame().size {
            container.setBoundsSize(container.frame().size);
        }
        return Some((LIGHT_CENTER_Y, 0.0));
    }

    let content_view = window.contentView()?;
    let webview_class = AnyClass::get(c"WKWebView")?;
    let view = content_view
        .subviews()
        .iter()
        .find(|view| view.isKindOfClass(webview_class))?;
    let view_rect = view.convertRect_toView(view.bounds(), None);
    let view_top = view_rect.origin.y + view_rect.size.height;

    // Wry implements webview zoom with WKWebView.pageZoom (macOS 11+).
    let zoom: f64 = if view.respondsToSelector(sel!(pageZoom)) {
        unsafe { msg_send![&*view, pageZoom] }
    } else {
        1.0
    };
    let center_y = LIGHT_CENTER_Y * zoom;
    let mut frame = container.frame();
    frame.size.height = 2.0 * center_y;
    frame.origin.y = view_top - frame.size.height;
    if container.frame() != frame {
        container.setFrame(frame);
    }
    // Keep the standard window buttons at their native size at every page zoom.
    if container.bounds().size != frame.size {
        container.setBoundsSize(frame.size);
    }
    let button_rect = |kind, index: f64| {
        let button = window.standardWindowButton(kind)?;
        if button.isHiddenOrHasHiddenAncestor() {
            return None;
        }
        let parent = unsafe { button.superview()? };
        let left = view_rect.origin.x + SIDEBAR_ICON_LEFT * zoom + index * LIGHT_CENTER_SPACING;
        let mut origin =
            parent.convertPoint_fromView(NSPoint::new(left, view_top - center_y), None);
        let frame = NSView::frame(&button);
        origin.y -= frame.size.height / 2.0;
        if (frame.origin.x - origin.x).abs() > 0.001 || (frame.origin.y - origin.y).abs() > 0.001 {
            button.setFrameOrigin(origin);
        }
        let rect = button.convertRect_toView(button.bounds(), None);
        let top = view_top - rect.origin.y - rect.size.height;
        let left = rect.origin.x - view_rect.origin.x;
        let right = left + rect.size.width;
        (rect.size.width > 0.0
            && rect.size.height > 0.0
            && (0.0..=view_rect.size.height).contains(&(top + rect.size.height))
            && top >= 0.0
            && (0.0..=view_rect.size.width).contains(&right)
            && left >= 0.0)
            .then_some((top + rect.size.height / 2.0, right))
    };

    let (center_y, close_right) = button_rect(NSWindowButton::CloseButton, 0.0)?;
    let (_, minimize_right) = button_rect(NSWindowButton::MiniaturizeButton, 1.0)?;
    let (_, zoom_right) = button_rect(NSWindowButton::ZoomButton, 2.0)?;
    Some((
        center_y / zoom,
        close_right.max(minimize_right).max(zoom_right) / zoom,
    ))
}
