//! Each webview has exactly one authority. Window labels are allocated by
//! native code and never reused, even after a failed or cancelled open.
use crate::{browser, Desktop};
use std::{
    collections::HashMap,
    ops::Deref,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
};
use tauri::{
    http::{header, HeaderValue, Request, Response},
    ipc::{Channel, CommandArg, CommandItem, InvokeError},
    webview::{PermissionKind, PermissionResponse},
    AppHandle, Manager, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};

const LIMIT: usize = 32;

// A file-backed worker has its own CSP. Cover every script response, including
// future worker entries. Ordinary modules run under the importing page's CSP.
fn asset_policy(_: Request<Vec<u8>>, response: &mut Response<std::borrow::Cow<'static, [u8]>>) {
    let headers = response.headers_mut();
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    headers.insert("x-dns-prefetch-control", HeaderValue::from_static("off"));
    if let Some(kind) = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
    {
        if matches!(
            kind.split(';').next(),
            Some("text/javascript" | "application/javascript")
        ) {
            headers.insert(
                header::CONTENT_SECURITY_POLICY,
                HeaderValue::from_static("default-src 'none'"),
            );
        }
    }
}

fn permission(kind: PermissionKind) -> PermissionResponse {
    match kind {
        // WebView2 handles Paste through the normal user permission flow.
        PermissionKind::ClipboardRead => PermissionResponse::Default,
        _ => PermissionResponse::Deny,
    }
}

pub struct Windows {
    next: AtomicU64,
    live: Mutex<HashMap<String, Arc<Desktop>>>,
    #[cfg(any(windows, target_os = "linux"))]
    profiles: tempfile::TempDir,
}

impl Windows {
    pub fn new() -> std::io::Result<Self> {
        Ok(Self {
            next: AtomicU64::new(0),
            live: Mutex::default(),
            #[cfg(any(windows, target_os = "linux"))]
            profiles: {
                let mut builder = tempfile::Builder::new();
                #[cfg(target_os = "linux")]
                {
                    use std::os::unix::fs::PermissionsExt;
                    builder.permissions(std::fs::Permissions::from_mode(0o700));
                }
                builder.prefix("fairedit-profiles-").tempdir()?
            },
        })
    }

    // Tauri exits the process without dropping managed state. Only clean up
    // the private root created by this process, never another instance's data.
    #[cfg(any(windows, target_os = "linux"))]
    pub fn cleanup(&self) {
        remove_profile(self.profiles.path());
    }

    fn insert(&self, desktop: Desktop) -> Result<String, String> {
        let mut live = self.live.lock().unwrap();
        if live.len() >= LIMIT {
            return Err(format!(
                "Close a window first. FairEdit supports up to {LIMIT} windows."
            ));
        }
        let label = format!("workspace-{}", self.next.fetch_add(1, Ordering::Relaxed));
        live.insert(label.clone(), Arc::new(desktop));
        Ok(label)
    }

    pub fn get(&self, label: &str) -> Option<Arc<Desktop>> {
        self.live.lock().unwrap().get(label).cloned()
    }

    fn remove(&self, label: &str) {
        let mut live = self.live.lock().unwrap();
        let Some(desktop) = live.remove(label) else {
            return;
        };
        #[cfg(any(windows, target_os = "linux"))]
        if !live.is_empty() {
            let path = self.profiles.path().join(label);
            tauri::async_runtime::spawn_blocking(move || remove_profile(&path));
        }
        drop(live);
        // Dropping an IPC channel can call back into Wry. Never do that
        // while the main thread is removing the native window.
        tauri::async_runtime::spawn_blocking(move || desktop.close());
    }
}

#[cfg(any(windows, target_os = "linux"))]
fn remove_profile(path: &std::path::Path) {
    // WebView2 can hold files open briefly after the native window is gone.
    for delay in [0, 25, 50, 100, 200, 400] {
        if delay != 0 {
            std::thread::sleep(std::time::Duration::from_millis(delay));
        }
        match std::fs::remove_dir_all(path) {
            Ok(()) => return,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return,
            Err(_) if cfg!(windows) => continue,
            Err(_) => break,
        }
    }
    eprintln!("Could not remove temporary WebView data.");
}

// Tauri supplies the calling webview. No command accepts a destination label
// or looks up the focused window to decide which workspace to use.
pub(crate) struct Caller(Arc<Desktop>);

impl Deref for Caller {
    type Target = Desktop;
    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl<'a> CommandArg<'a, tauri::Wry> for Caller {
    fn from_command(command: CommandItem<'a, tauri::Wry>) -> Result<Self, InvokeError> {
        let view = command.message.webview_ref();
        view.state::<Windows>()
            .get(view.label())
            .map(Self)
            .ok_or_else(|| "Window closed.".into())
    }
}

pub fn open(app: &AppHandle, desktop: Desktop) -> Result<(), String> {
    let windows = app.state::<Windows>();
    let mut config = app.config().app.windows[0].clone();
    config.url = tauri::WebviewUrl::CustomProtocol(browser::BLANK.parse().unwrap());
    config.label = windows.insert(desktop)?;
    let gate = browser::Gate::default();
    let navigation = gate.clone();
    let result = WebviewWindowBuilder::from_config(app, &config).and_then(|builder| {
        // Tauri registers Linux schemes once per data directory. Every private
        // WebKit context needs its own registration, including local windows.
        #[cfg(any(windows, target_os = "linux"))]
        let builder = builder.data_directory(windows.profiles.path().join(&config.label));
        builder
            .incognito(true)
            .general_autofill_enabled(false)
            .initialization_script_for_all_frames(include_str!("browser.js"))
            .on_web_resource_request(asset_policy)
            .on_permission_request(|_, kind| permission(kind))
            .on_download(|_, _| false)
            .on_navigation(move |url| navigation.allows(url))
            .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
            .build()
    });
    if let Err(error) = result.and_then(|window| gate.start(window)) {
        windows.remove(&config.label);
        return Err(error.to_string());
    }
    Ok(())
}

pub fn on_event(window: &tauri::Window, event: &WindowEvent) {
    let windows = window.state::<Windows>();
    match event {
        WindowEvent::CloseRequested { api, .. } => {
            if let Some(desktop) = windows.get(window.label()) {
                if let Some(close) = desktop.close_request.lock().unwrap().as_ref() {
                    api.prevent_close();
                    let _ = close.send(());
                }
            }
        }
        WindowEvent::Destroyed => windows.remove(window.label()),
        _ => (),
    }
}

#[tauri::command]
pub async fn new_window(window: WebviewWindow) -> Result<(), String> {
    open(window.app_handle(), Desktop::default())
}

#[tauri::command]
pub async fn window_ready(
    desktop: Caller,
    window: WebviewWindow,
    close: Channel<()>,
) -> Result<(), String> {
    *desktop.close_request.lock().unwrap() = Some(close);
    window.show().map_err(|e| e.to_string())?;
    let _ = window.set_focus();
    Ok(())
}

// The generic Tauri window commands take a target label. Expose only actions
// that operate on the webview making this request.
#[tauri::command]
pub async fn window_action(
    window: WebviewWindow,
    action: String,
    title: Option<String>,
) -> Result<(), String> {
    match action.as_str() {
        "minimize" => window.minimize(),
        "maximize" => {
            if window.is_maximized().map_err(|e| e.to_string())? {
                window.unmaximize()
            } else {
                window.maximize()
            }
        }
        "drag" => window.start_dragging(),
        "destroy" => window.destroy(),
        "keep" => {
            #[cfg(target_os = "macos")]
            window.state::<crate::finder::Quitting>().cancel();
            Ok(())
        }
        "title" => window.set_title(&title.ok_or("Missing title.")?),
        _ => return Err("Unknown window action.".into()),
    }
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Remote, Target};

    #[test]
    fn script_responses_restrict_workers_and_preserve_the_page_policy() {
        for (kind, policy) in [
            ("text/javascript", "default-src 'none'"),
            (
                "application/javascript; charset=utf-8",
                "default-src 'none'",
            ),
            ("text/html", "script-src 'self'"),
        ] {
            let mut response = Response::builder()
                .header(header::CONTENT_TYPE, kind)
                .header(header::CONTENT_SECURITY_POLICY, "script-src 'self'")
                .body(std::borrow::Cow::Borrowed(&[][..]))
                .unwrap();
            asset_policy(Request::new(Vec::new()), &mut response);
            assert_eq!(response.headers()[header::CONTENT_SECURITY_POLICY], policy);
            assert_eq!(
                response.headers()[header::X_CONTENT_TYPE_OPTIONS],
                "nosniff"
            );
        }
    }

    #[test]
    fn only_paste_uses_browser_permission_prompts() {
        assert_eq!(
            permission(PermissionKind::ClipboardRead),
            PermissionResponse::Default
        );
        for kind in [
            PermissionKind::FileSystemAccess,
            PermissionKind::Camera,
            PermissionKind::AutomaticDownloads,
            PermissionKind::Other,
        ] {
            assert_eq!(permission(kind), PermissionResponse::Deny);
        }
    }

    #[cfg(any(windows, target_os = "linux"))]
    #[test]
    fn profile_cleanup_is_private_to_this_run() {
        let first = Windows::new().unwrap();
        let second = Windows::new().unwrap();
        let root = first.profiles.path();
        #[cfg(target_os = "linux")]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(root.metadata().unwrap().permissions().mode() & 0o077, 0);
        }
        std::fs::create_dir(root.join("workspace-0")).unwrap();
        first.cleanup();
        assert!(!root.exists());
        assert!(second.profiles.path().is_dir());
    }

    #[test]
    fn closing_one_window_never_reassigns_its_grants() {
        let windows = Windows::new().unwrap();
        let local = windows.insert(Desktop::default()).unwrap();
        let ssh = windows
            .insert(Desktop {
                remote: Some(Remote::new(
                    Target::new("host".into(), "~".into(), false).unwrap(),
                    None,
                )),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(windows.get(&local).unwrap().host(), None);
        assert_eq!(windows.get(&ssh).unwrap().host(), Some("host"));
        windows.remove(&local);
        let next = windows.insert(Desktop::default()).unwrap();
        assert_ne!(local, next);
        assert!(windows.get(&local).is_none());
        assert_eq!(windows.get(&ssh).unwrap().host(), Some("host"));
    }
}
