//! Main-thread macOS AppKit + WebKit regression test for non-activating panel KVO safety.
//!
//! Runs with `harness = false` so `main()` executes on the real macOS main thread
//! (required by AppKit `NSWindow` and WebKit `WKWebView`).

#[cfg(target_os = "macos")]
fn main() {
    use app_lib::macos_panel::{
        configure_passive_hud_panel_nswindow_macos, install_macos_panel_alloc_hook,
        promote_window_to_nonactivating_panel,
    };
    use objc2::encode::{Encode, Encoding};
    use objc2::runtime::{AnyClass, AnyObject, Bool, ClassBuilder};
    use objc2::{exception, msg_send};
    use std::ffi::c_void;
    use std::panic::AssertUnwindSafe;

    const NS_WINDOW_STYLE_MASK_BORDERLESS: usize = 0;
    const NS_WINDOW_STYLE_MASK_TITLED: usize = 1 << 0;
    const NS_WINDOW_STYLE_MASK_RESIZABLE: usize = 1 << 3;
    const NS_WINDOW_STYLE_MASK_NONACTIVATING_PANEL: usize = 1 << 7;
    const NS_BACKING_STORE_BUFFERED: usize = 2;

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct TestRect {
        origin: [f64; 2],
        size: [f64; 2],
    }

    unsafe impl Encode for TestRect {
        const ENCODING: Encoding = Encoding::Struct(
            "CGRect",
            &[
                Encoding::Struct("CGPoint", &[f64::ENCODING, f64::ENCODING]),
                Encoding::Struct("CGSize", &[f64::ENCODING, f64::ENCODING]),
            ],
        );
    }

    fn assert_no_objc_exception<T>(stage: &str, f: impl FnOnce() -> T) -> T {
        match exception::catch(AssertUnwindSafe(f)) {
            Ok(value) => value,
            Err(exc) => {
                let detail = exc
                    .map(|e| format!("{e:?}"))
                    .unwrap_or_else(|| "nil NSException".to_string());
                panic!("Unexpected Objective-C exception during {stage}: {detail}");
            }
        }
    }

    fn get_or_register_mock_tao_window() -> &'static AnyClass {
        if let Some(existing) = AnyClass::get(c"TaoWindow") {
            return existing;
        }
        let superclass = AnyClass::get(c"NSWindow").expect("NSWindow class available");
        let mut builder =
            ClassBuilder::new(c"TaoWindow", superclass).expect("allocate TaoWindow class");
        builder.add_ivar::<Bool>(c"focusable");
        builder.register()
    }

    unsafe fn mount_wkwebview(ns_window: *mut AnyObject, rect: TestRect) -> (*mut AnyObject, *mut AnyObject) {
        let ns_view_cls = AnyClass::get(c"NSView").expect("NSView available");
        let wk_webview_cls = AnyClass::get(c"WKWebView").expect("WKWebView available");
        let wk_config_cls =
            AnyClass::get(c"WKWebViewConfiguration").expect("WKWebViewConfiguration available");
        let wk_store_cls =
            AnyClass::get(c"WKWebsiteDataStore").expect("WKWebsiteDataStore available");

        let parent_alloc: *mut AnyObject = msg_send![ns_view_cls, alloc];
        let parent_view: *mut AnyObject = msg_send![parent_alloc, initWithFrame: rect];
        let cfg_alloc: *mut AnyObject = msg_send![wk_config_cls, alloc];
        let cfg: *mut AnyObject = msg_send![cfg_alloc, init];
        let data_store: *mut AnyObject = msg_send![wk_store_cls, nonPersistentDataStore];
        let _: () = msg_send![cfg, setWebsiteDataStore: data_store];
        let wv_alloc: *mut AnyObject = msg_send![wk_webview_cls, alloc];
        let webview: *mut AnyObject =
            msg_send![wv_alloc, initWithFrame: rect, configuration: cfg];
        let _: () = msg_send![cfg, release];

        let _: () = msg_send![parent_view, addSubview: webview];
        let _: () = msg_send![ns_window, setContentView: parent_view];
        (parent_view, webview)
    }

    unsafe {
        // Install hook BEFORE TaoWindow is even registered (mirrors lib.rs::run() before Tauri builds launcher).
        install_macos_panel_alloc_hook();
        // Idempotent second call must be a safe no-op.
        install_macos_panel_alloc_hook();

        let ns_app_cls = AnyClass::get(c"NSApplication").expect("NSApplication available");
        let _: *mut AnyObject = msg_send![ns_app_cls, sharedApplication];

        let tao_window_cls = get_or_register_mock_tao_window();
        let ns_window_cls = AnyClass::get(c"NSWindow").expect("NSWindow available");
        let panel_cls = AnyClass::get(c"NSPanel").expect("NSPanel available");
        let rect = TestRect {
            origin: [0.0, 0.0],
            size: [400.0, 300.0],
        };

        // 1. Plain NSWindow must NOT be hijacked by the TaoWindow alloc hook, and
        // calling promote/HUD helpers on a non-panel window must not corrupt its KVO.
        let plain_alloc: *mut AnyObject = msg_send![ns_window_cls, alloc];
        let plain_win: *mut AnyObject = msg_send![
            plain_alloc,
            initWithContentRect: rect,
            styleMask: NS_WINDOW_STYLE_MASK_TITLED,
            backing: NS_BACKING_STORE_BUFFERED,
            defer: Bool::NO,
        ];
        let _: () = msg_send![plain_win, setReleasedWhenClosed: Bool::NO];
        let plain_is_panel: bool = msg_send![plain_win, isKindOfClass: panel_cls];
        assert!(
            !plain_is_panel,
            "plain NSWindow must not be redirected to NSPanel"
        );
        let (plain_parent, plain_wv) = mount_wkwebview(plain_win, rect);
        assert_no_objc_exception("defensive promote on plain NSWindow", || {
            promote_window_to_nonactivating_panel(plain_win as *mut c_void);
            configure_passive_hud_panel_nswindow_macos(plain_win as *mut c_void);
        });
        assert_no_objc_exception("plain NSWindow WKWebView removeFromSuperview", || {
            let _: () = msg_send![plain_wv, removeFromSuperview];
        });
        let _: () = msg_send![plain_wv, release];
        let _: () = msg_send![plain_parent, release];
        assert_no_objc_exception("plain NSWindow close + dealloc", || {
            objc2::rc::autoreleasepool(|_| {
                let _: () = msg_send![plain_win, close];
                let _: () = msg_send![plain_win, release];
            });
        });

        // 2. Keyable panel lifecycle (launcher / quick-editor / plugin-surface:*):
        // TaoWindow alloc -> HivenKeyablePanel, focusable=YES, WKWebView mount,
        // repeated promote, WKWebView removeFromSuperview, window close + dealloc.
        let raw_alloc: *mut AnyObject = msg_send![tao_window_cls, alloc];
        assert!(!raw_alloc.is_null(), "TaoWindow alloc returned null");
        let ns_window: *mut AnyObject = msg_send![
            raw_alloc,
            initWithContentRect: rect,
            styleMask: NS_WINDOW_STYLE_MASK_BORDERLESS | NS_WINDOW_STYLE_MASK_RESIZABLE,
            backing: NS_BACKING_STORE_BUFFERED,
            defer: Bool::NO,
        ];
        assert!(!ns_window.is_null(), "initWithContentRect returned null");
        let _: () = msg_send![ns_window, setReleasedWhenClosed: Bool::NO];

        let hides_on_deactivate: bool = msg_send![ns_window, hidesOnDeactivate];
        assert!(
            !hides_on_deactivate,
            "HivenKeyablePanel must default hidesOnDeactivate to NO to match NSWindow"
        );

        let focusable_ivar = (*ns_window)
            .class()
            .instance_variable(c"focusable")
            .expect("HivenKeyablePanel must expose TaoWindow's `focusable` ivar");
        *focusable_ivar.load_mut::<Bool>(&mut *ns_window) = Bool::YES;

        let (parent_view, webview) = mount_wkwebview(ns_window, rect);

        assert_no_objc_exception("promote_window_to_nonactivating_panel (1st)", || {
            promote_window_to_nonactivating_panel(ns_window as *mut c_void);
        });
        assert_no_objc_exception("promote_window_to_nonactivating_panel (2nd)", || {
            promote_window_to_nonactivating_panel(ns_window as *mut c_void);
        });

        let is_panel: bool = msg_send![ns_window, isKindOfClass: panel_cls];
        assert!(is_panel, "TaoWindow must be allocated as NSPanel subclass");
        let style_mask: usize = msg_send![ns_window, styleMask];
        assert_ne!(
            style_mask & NS_WINDOW_STYLE_MASK_NONACTIVATING_PANEL,
            0,
            "promoted panel must carry NSWindowStyleMaskNonactivatingPanel"
        );
        let can_key: bool = msg_send![ns_window, canBecomeKeyWindow];
        let can_main: bool = msg_send![ns_window, canBecomeMainWindow];
        assert!(can_key, "focusable=YES panel must accept key window status");
        assert!(!can_main, "non-activating panel must not become main window");

        // Trigger live KVO notifications on contentLayoutRect (resize + resizable toggle).
        assert_no_objc_exception("live setFrame + styleMask KVO notifications", || {
            let resized = TestRect {
                origin: [10.0, 20.0],
                size: [728.0, 560.0],
            };
            let _: () = msg_send![ns_window, setFrame: resized, display: false];
            let _: () = msg_send![
                ns_window,
                setStyleMask: style_mask & !NS_WINDOW_STYLE_MASK_RESIZABLE
            ];
            let _: () = msg_send![ns_window, setStyleMask: style_mask];
        });

        assert_no_objc_exception("keyable panel WKWebView removeFromSuperview", || {
            let _: () = msg_send![webview, removeFromSuperview];
        });
        let _: () = msg_send![webview, release];
        let _: () = msg_send![parent_view, release];
        assert_no_objc_exception("keyable panel close + dealloc", || {
            objc2::rc::autoreleasepool(|_| {
                let _: () = msg_send![ns_window, close];
                let _: () = msg_send![ns_window, release];
            });
        });

        // 3. Passive HUD panel lifecycle (toast-hud with focusable=NO):
        let hud_alloc: *mut AnyObject = msg_send![tao_window_cls, alloc];
        let hud_window: *mut AnyObject = msg_send![
            hud_alloc,
            initWithContentRect: rect,
            styleMask: NS_WINDOW_STYLE_MASK_BORDERLESS,
            backing: NS_BACKING_STORE_BUFFERED,
            defer: Bool::NO,
        ];
        let _: () = msg_send![hud_window, setReleasedWhenClosed: Bool::NO];
        let hud_focusable_ivar = (*hud_window)
            .class()
            .instance_variable(c"focusable")
            .expect("HUD panel must expose `focusable` ivar");
        *hud_focusable_ivar.load_mut::<Bool>(&mut *hud_window) = Bool::NO;

        let (hud_parent, hud_webview) = mount_wkwebview(hud_window, rect);
        assert_no_objc_exception("configure_passive_hud_panel_nswindow_macos", || {
            configure_passive_hud_panel_nswindow_macos(hud_window as *mut c_void);
        });
        let hud_can_key: bool = msg_send![hud_window, canBecomeKeyWindow];
        assert!(
            !hud_can_key,
            "passive HUD with focusable=NO must NOT become key window"
        );
        let hud_style_mask: usize = msg_send![hud_window, styleMask];
        assert_ne!(
            hud_style_mask & NS_WINDOW_STYLE_MASK_NONACTIVATING_PANEL,
            0,
            "passive HUD panel must carry NSWindowStyleMaskNonactivatingPanel"
        );
        assert_no_objc_exception("passive HUD WKWebView removeFromSuperview", || {
            let _: () = msg_send![hud_webview, removeFromSuperview];
        });
        let _: () = msg_send![hud_webview, release];
        let _: () = msg_send![hud_parent, release];
        assert_no_objc_exception("passive HUD close + dealloc", || {
            objc2::rc::autoreleasepool(|_| {
                let _: () = msg_send![hud_window, close];
                let _: () = msg_send![hud_window, release];
            });
        });
    }

    println!("macos_panel_kvo: OK");
}
