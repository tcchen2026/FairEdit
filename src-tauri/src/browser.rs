//! Keep web requests in the app. SSH, transfers and settings use native code.
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};
use tauri::{webview::PlatformWebview, Url, WebviewWindow};
use tokio::sync::oneshot;

pub const BLANK: &str = "about:blank";
#[cfg(windows)]
const PAGE: &str = "https://tauri.localhost/";
#[cfg(not(windows))]
const PAGE: &str = "tauri://localhost/";

type Ready = oneshot::Sender<Result<(), String>>;

#[derive(Clone, Default)]
pub struct Gate(Arc<AtomicBool>);

impl Gate {
    pub fn allows(&self, url: &Url) -> bool {
        if self.0.load(Ordering::Acquire) {
            crate::app_page(url)
        } else {
            url.as_str() == BLANK
        }
    }

    pub fn start(self, window: WebviewWindow) -> tauri::Result<()> {
        let (done, ready) = oneshot::channel();
        if let Err(error) = window.with_webview(move |view| install(view, done)) {
            let _ = window.destroy();
            return Err(error);
        }
        // Never navigate while with_webview holds the native WebView lock.
        tauri::async_runtime::spawn(async move {
            let installed = tokio::time::timeout(Duration::from_secs(10), ready)
                .await
                .ok()
                .and_then(Result::ok)
                .unwrap_or_else(|| Err("Browser policy setup did not complete.".into()));
            let Err(error) = installed.and_then(|()| {
                self.0.store(true, Ordering::Release);
                window
                    .navigate(PAGE.parse().unwrap())
                    .map_err(|e| e.to_string())
            }) else {
                return;
            };
            let message = format!("FairEdit could not open a protected workspace.\n\n{error}");
            eprintln!("{message}");
            let _ = window.run_on_main_thread(move || {
                #[cfg(target_os = "linux")]
                {
                    use gtk::prelude::*;
                    let dialog = gtk::MessageDialog::new(
                        None::<&gtk::Window>,
                        gtk::DialogFlags::MODAL,
                        gtk::MessageType::Error,
                        gtk::ButtonsType::Close,
                        &message,
                    );
                    dialog.run();
                    dialog.close();
                }
                #[cfg(not(target_os = "linux"))]
                rfd::MessageDialog::new()
                    .set_title("FairEdit")
                    .set_description(message)
                    .set_level(rfd::MessageLevel::Error)
                    .show();
            });
            let _ = window.destroy();
        });
        Ok(())
    }
}

// Both WebKit ports accept the same content blocker format.
#[cfg(any(not(windows), test))]
const RULES: &str = r#"[
    {"trigger":{"url-filter":"^https?://"},"action":{"type":"block"}},
    {"trigger":{"url-filter":"^wss?://"},"action":{"type":"block"}},
    {"trigger":{"url-filter":"^file:"},"action":{"type":"block"}}
]"#;

#[cfg(target_os = "linux")]
fn install(view: PlatformWebview, done: Ready) {
    use gtk::{
        gio,
        glib::{self, translate::ToGlibPtr},
    };
    use std::{ffi::CString, ptr};
    use webkit2gtk::{ffi, FileChooserRequestExt, SettingsExt, UserContentManager, WebViewExt};

    let webview = view.inner();
    webview.connect_run_file_chooser(|_, request| {
        request.cancel();
        true
    });
    if let Some(settings) = webview.settings() {
        settings.set_enable_webrtc(false);
        settings.set_enable_media(false);
        settings.set_enable_html5_local_storage(false);
        settings.set_allow_file_access_from_file_urls(false);
        settings.set_allow_universal_access_from_file_urls(false);
    }
    let Some(manager) = webview.user_content_manager() else {
        let _ = done.send(Err("WebKit has no content manager.".into()));
        return;
    };
    let Ok(dir) = tempfile::tempdir() else {
        let _ = done.send(Err("Cannot create the WebKit filter store.".into()));
        return;
    };
    let path = CString::new(dir.path().as_os_str().as_encoded_bytes()).unwrap();
    let bytes = glib::Bytes::from_static(RULES.as_bytes());

    // gtk-rs does not wrap WebKitUserContentFilter. The save callback receives
    // the source store and runs once on the GTK thread, which owns the manager.
    type Pending = (UserContentManager, tempfile::TempDir, Ready);
    unsafe extern "C" fn saved(
        store: *mut glib::gobject_ffi::GObject,
        result: *mut gio::ffi::GAsyncResult,
        data: glib::ffi::gpointer,
    ) {
        let (manager, _dir, done) = *Box::from_raw(data.cast::<Pending>());
        let filter = ffi::webkit_user_content_filter_store_save_finish(
            store.cast(),
            result,
            ptr::null_mut(),
        );
        if filter.is_null() {
            let _ = done.send(Err("WebKit could not compile its request policy.".into()));
            return;
        }
        ffi::webkit_user_content_manager_add_filter(manager.to_glib_none().0, filter);
        ffi::webkit_user_content_filter_unref(filter);
        let _ = done.send(Ok(()));
    }

    // SAFETY: WebKit takes references to the source bytes and store during
    // the async operation. Only saved takes ownership of the boxed state.
    unsafe {
        let store = ffi::webkit_user_content_filter_store_new(path.as_ptr());
        if store.is_null() {
            let _ = done.send(Err("Cannot open the WebKit filter store.".into()));
            return;
        }
        let pending: Box<Pending> = Box::new((manager, dir, done));
        ffi::webkit_user_content_filter_store_save(
            store,
            c"workspace".as_ptr(),
            bytes.to_glib_none().0,
            ptr::null_mut(),
            Some(saved),
            Box::into_raw(pending).cast(),
        );
        glib::gobject_ffi::g_object_unref(store.cast());
    }
}

#[cfg(target_os = "macos")]
fn install(view: PlatformWebview, done: Ready) {
    use block2::RcBlock;
    use objc2::{rc::Retained, MainThreadMarker};
    use objc2_foundation::{NSError, NSString};
    use objc2_web_kit::{WKContentRuleList, WKContentRuleListStore, WKUserContentController};
    use std::cell::Cell;

    // SAFETY: Tauri runs this on the main thread and supplies the WebView's
    // WKUserContentController. Retain it until the compile callback finishes.
    let controller =
        unsafe { Retained::retain(view.controller().cast::<WKUserContentController>()) };
    let store = MainThreadMarker::new()
        .and_then(|main| unsafe { WKContentRuleListStore::defaultStore(main) });
    let (Some(controller), Some(store)) = (controller, store) else {
        let _ = done.send(Err("WebKit has no content rule store.".into()));
        return;
    };
    let sender = Cell::new(Some(done));
    let compiled = RcBlock::new(move |list: *mut WKContentRuleList, _: *mut NSError| {
        let Some(done) = sender.take() else { return };
        // SAFETY: A successful compilation gives us a live list for this callback.
        let result = match unsafe { list.as_ref() } {
            Some(list) => {
                unsafe { controller.addContentRuleList(list) };
                Ok(())
            }
            None => Err("WebKit could not compile its request policy.".into()),
        };
        let _ = done.send(result);
    });
    unsafe {
        store.compileContentRuleListForIdentifier_encodedContentRuleList_completionHandler(
            Some(&NSString::from_str("fairedit-workspace")),
            Some(&NSString::from_str(RULES)),
            Some(&compiled),
        );
    }
}

#[cfg(any(windows, test))]
fn webview2_resource(uri: &str) -> bool {
    if uri == BLANK || uri.starts_with("data:image/") {
        return true;
    }
    Url::parse(uri).is_ok_and(|url| {
        url.scheme() == "https"
            && matches!(url.host_str(), Some("tauri.localhost" | "ipc.localhost"))
            && url.port().is_none()
            && url.username().is_empty()
            && url.password().is_none()
    })
}

#[cfg(windows)]
fn install(view: PlatformWebview, done: Ready) {
    use webview2_com::{
        take_pwstr,
        Microsoft::Web::WebView2::Win32::{
            ICoreWebView2Settings3, ICoreWebView2Settings4, ICoreWebView2_22,
            COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
            COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL,
        },
        WebResourceRequestedEventHandler,
    };
    use windows::core::{Interface, HSTRING, PWSTR};

    // SAFETY: Tauri supplies live COM interfaces on the WebView2 UI thread.
    // Wry answers the app and IPC hosts. Block other requests in this view.
    let apply = || -> windows::core::Result<()> {
        unsafe {
            let webview = view.controller().CoreWebView2()?;
            let settings = webview.Settings()?;
            settings.SetAreHostObjectsAllowed(false)?;
            settings.SetAreDefaultContextMenusEnabled(false)?;
            settings
                .cast::<ICoreWebView2Settings3>()?
                .SetAreBrowserAcceleratorKeysEnabled(false)?;
            settings
                .cast::<ICoreWebView2Settings4>()?
                .SetIsPasswordAutosaveEnabled(false)?;

            let all = HSTRING::from("*");
            if let Ok(current) = webview.cast::<ICoreWebView2_22>() {
                current.AddWebResourceRequestedFilterWithRequestSourceKinds(
                    &all,
                    COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
                    COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL,
                )?;
            } else {
                // Older runtimes lack worker source filters. Worker CSP still applies.
                webview
                    .AddWebResourceRequestedFilter(&all, COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL)?;
            }
            let environment = view.environment();
            let handler = WebResourceRequestedEventHandler::create(Box::new(move |_, request| {
                let Some(request) = request else {
                    return Ok(());
                };
                let mut uri = PWSTR::null();
                let allowed = request.Request().and_then(|r| r.Uri(&mut uri)).is_ok()
                    && !uri.is_null()
                    && webview2_resource(&take_pwstr(uri));
                if !allowed {
                    let response = environment.CreateWebResourceResponse(
                        None,
                        403,
                        &HSTRING::from("Forbidden"),
                        &HSTRING::from("Content-Type: text/plain"),
                    )?;
                    request.SetResponse(&response)?;
                }
                Ok(())
            }));
            let mut token = 0;
            webview.add_WebResourceRequested(&handler, &mut token)?;
        }
        Ok(())
    };
    let _ = done.send(apply().map_err(|e| e.to_string()));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_blank_can_load_before_native_rules() {
        let gate = Gate::default();
        let blank = BLANK.parse().unwrap();
        let page = PAGE.parse().unwrap();
        let other = "https://example.org/".parse().unwrap();
        assert!(gate.allows(&blank));
        assert!(!gate.allows(&page));
        assert!(!gate.allows(&other));
        gate.0.store(true, Ordering::Release);
        assert!(!gate.allows(&blank));
        assert!(gate.allows(&page));
        assert!(!gate.allows(&other));
    }

    #[test]
    fn webview2_accepts_packaged_assets_and_ipc_only() {
        for url in [
            "https://tauri.localhost/assets/main.js",
            "https://ipc.localhost/request",
            "data:image/png;base64,AAAA",
            BLANK,
        ] {
            assert!(webview2_resource(url), "{url}");
        }
        for url in [
            "http://tauri.localhost/",
            "data:text/html,example",
            "https://ipc.localhost:8000/",
            "file:///index.html",
            "http://localhost/",
            "https://example.org/",
            "wss://example.org/",
        ] {
            assert!(!webview2_resource(url), "{url}");
        }
    }

    #[test]
    fn webkit_blocks_network_and_file_schemes() {
        let rules: Vec<serde_json::Value> = serde_json::from_str(RULES).unwrap();
        let mut filters = Vec::new();
        for rule in &rules {
            assert_eq!(rule["action"]["type"], "block");
            filters.push(rule["trigger"]["url-filter"].as_str().unwrap());
        }
        assert_eq!(filters, ["^https?://", "^wss?://", "^file:"]);
    }
}
