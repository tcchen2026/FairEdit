//! Each webview has exactly one authority. Window labels are allocated by
//! native code and never reused, even after a failed or cancelled open.
use crate::{browser, Desktop, Startup};
use std::{
    collections::HashMap,
    ops::Deref,
    path::Path,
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

#[derive(Clone, serde::Serialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum Notice {
    Close,
    OpenFile { root: String, file: String },
    SelectSession { session: u64 },
    Ports { ports: serde_json::Value },
}

struct Entry {
    desktop: Arc<Desktop>,
    // A disconnected SSH window still owns its folder. A single-file grant
    // never owns the containing directory.
    folder: Option<String>,
}

type Live = HashMap<String, Entry>;

// Remote paths always use Linux separators, including on Windows clients.
// Unknown paths (such as ~/src) need the host to resolve them first.
fn remote_parts(path: &str) -> impl Iterator<Item = &str> {
    path.split('/')
        .filter(|part| !part.is_empty() && *part != ".")
}

fn same_folder(host: Option<&str>, folder: &str, root: &str) -> bool {
    match host {
        Some(_) => root.starts_with('/') && remote_parts(folder).eq(remote_parts(root)),
        None => Path::new(folder) == Path::new(root),
    }
}

#[derive(Debug, PartialEq)]
struct Owner {
    label: String,
    root: String,
}

fn owner(live: &Live, host: Option<&str>, root: &str) -> Option<Owner> {
    live.iter().find_map(|(label, entry)| {
        let folder = entry.folder.as_deref()?;
        let same = entry.desktop.host() == host && same_folder(host, folder, root);
        same.then(|| Owner {
            label: label.clone(),
            root: folder.to_owned(),
        })
    })
}

pub struct Windows {
    next: AtomicU64,
    live: Mutex<Live>,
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
        live.insert(
            label.clone(),
            Entry {
                desktop: Arc::new(desktop),
                folder: None,
            },
        );
        Ok(label)
    }

    pub fn get(&self, label: &str) -> Option<Arc<Desktop>> {
        self.live
            .lock()
            .unwrap()
            .get(label)
            .map(|entry| entry.desktop.clone())
    }

    // Resolve the authority from the calling window. Check and change
    // ownership in one critical section, with no system or WebView calls.
    fn claim(&self, label: &str, folder: Option<&str>) -> Result<Option<Owner>, String> {
        let mut live = self.live.lock().unwrap();
        let host = live.get(label).ok_or("Window closed.")?.desktop.host();
        if let Some(other) = folder.and_then(|root| owner(&live, host, root)) {
            return Ok(Some(other));
        }
        live.get_mut(label).unwrap().folder = folder.map(str::to_owned);
        Ok(None)
    }

    fn remove(&self, label: &str) {
        let mut live = self.live.lock().unwrap();
        let Some(Entry { desktop, .. }) = live.remove(label) else {
            return;
        };
        #[cfg(any(windows, target_os = "linux"))]
        if !live.is_empty() {
            let path = self.profiles.path().join(label);
            tauri::async_runtime::spawn_blocking(move || remove_profile(&path));
        }
        drop(live);
        // The process can exit before the next task runs. Stop SSH now.
        desktop.ports.clear();
        // Dropping an IPC channel can call back into Wry. Never do that
        // while the main thread is removing the native window.
        tauri::async_runtime::spawn_blocking(move || desktop.close());
    }
}

// All destinations come from the native registry, never a WebView label.
fn focus(app: &AppHandle, owner: Owner, file: Option<&str>) -> Result<(), String> {
    let gone = "The other window closed. Open the folder again.";
    let window = app.get_webview_window(&owner.label).ok_or(gone)?;
    #[cfg(target_os = "linux")]
    {
        // GTK's present also restores iconified windows. Tao's set_focus
        // ignores a minimized window until the deiconify event arrives.
        use gtk::prelude::*;
        let target = window.clone();
        window
            .run_on_main_thread(move || {
                if let Ok(gtk) = target.gtk_window() {
                    gtk.present();
                }
            })
            .map_err(|e| e.to_string())?;
    }
    #[cfg(not(target_os = "linux"))]
    {
        if window.is_minimized().map_err(|e| e.to_string())? {
            window.unminimize().map_err(|e| e.to_string())?;
        }
        window
            .show()
            .and_then(|_| window.set_focus())
            .map_err(|e| e.to_string())?;
    }
    if let Some(file) = file {
        let desktop = app.state::<Windows>().get(&owner.label).ok_or(gone)?;
        let channel = desktop.notices.lock().unwrap().clone().ok_or(gone)?;
        channel
            .send(Notice::OpenFile {
                root: owner.root,
                file: file.into(),
            })
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub fn focus_existing(
    app: &AppHandle,
    host: Option<&str>,
    root: &str,
    file: Option<&str>,
) -> Result<bool, String> {
    let target = owner(&app.state::<Windows>().live.lock().unwrap(), host, root);
    if let Some(target) = target {
        focus(app, target, file)?;
        return Ok(true);
    }
    Ok(false)
}

// An explicit selection can refer to a disconnected window on this desktop.
// Return to that window so the user's drafts and local views stay together.
pub fn focus_session(app: &AppHandle, host: &str, id: &str) -> Result<bool, String> {
    let windows = app.state::<Windows>();
    let target = windows
        .live
        .lock()
        .unwrap()
        .iter()
        .find_map(|(label, entry)| {
            if entry.desktop.host() != Some(host) {
                return None;
            }
            let backend = entry.desktop.backend.lock().unwrap();
            let active = backend.as_ref()?;
            let attachment = active.attachment.as_ref()?;
            (attachment.id == id).then(|| {
                let owner = Owner {
                    label: label.clone(),
                    root: active.place.root.clone(),
                };
                (owner, entry.desktop.clone(), active.connection.generation)
            })
        });
    let Some((owner, desktop, session)) = target else {
        return Ok(false);
    };
    focus(app, owner, None)?;
    if let Some(channel) = desktop.notices.lock().unwrap().clone() {
        channel
            .send(Notice::SelectSession { session })
            .map_err(|e| e.to_string())?;
    }
    Ok(true)
}

pub fn claim(
    window: &WebviewWindow,
    folder: Option<&str>,
    file: Option<&str>,
    joining: bool,
) -> Result<bool, String> {
    let registry = window.state::<Windows>();
    if joining {
        // Distinct sessions created on separate devices can share a folder.
        let mut live = registry.live.lock().unwrap();
        let entry = live.get_mut(window.label()).ok_or("Window closed.")?;
        entry.folder = folder.map(str::to_owned);
        return Ok(true);
    }
    let other = registry.claim(window.label(), folder)?;
    if let Some(target) = other {
        focus(window.app_handle(), target, file)?;
        return Ok(false);
    }
    Ok(true)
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

impl Caller {
    pub fn shared(&self) -> Arc<Desktop> {
        self.0.clone()
    }
}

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
    // Most launches use an already canonical path. Avoid building a WebView
    // (or probing SSH) even when the user is at the window limit.
    if let Some(remote) = &desktop.remote {
        if let Some(s) = &remote.selected {
            if focus_session(app, &remote.target.host, &s.id)? {
                return Ok(());
            }
        } else if remote.expected_file != Some(true)
            && focus_existing(
                app,
                desktop.host(),
                &remote.target.path,
                desktop.focus.as_deref(),
            )?
        {
            return Ok(());
        }
    } else if let Startup::Open(path) = &*desktop.startup.lock().unwrap() {
        if let Some(root) = path.to_str() {
            if focus_existing(app, None, root, None)? {
                return Ok(());
            }
        }
    }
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
                if let Some(channel) = desktop.notices.lock().unwrap().as_ref() {
                    api.prevent_close();
                    let _ = channel.send(Notice::Close);
                }
            }
        }
        WindowEvent::Destroyed => windows.remove(window.label()),
        _ => (),
    }
}

// A second SSH window inherits only the native endpoint. It starts on the
// host page, with no path, installer permission, terminal or attachment.
fn new_desktop(caller: &Desktop, ssh: bool) -> Result<Desktop, String> {
    if ssh {
        let host = caller.host().ok_or("No SSH host.")?;
        Desktop::ssh(host.into(), String::new(), false, None, None)
    } else {
        Ok(Desktop::default())
    }
}

#[tauri::command]
pub async fn new_window(
    window: WebviewWindow,
    desktop: Caller,
    ssh: Option<bool>,
    selection: Option<u64>,
) -> Result<(), String> {
    let mut next = new_desktop(&desktop, ssh.unwrap_or(false))?;
    if let Some(key) = selection {
        let remote = desktop.remote.as_ref().ok_or("No SSH host.")?;
        let selected = remote.choice(key)?;
        let dest = next.remote.as_mut().ok_or("No SSH destination.")?;
        dest.target.path = selected.path();
        dest.expected_file = Some(!selected.only.is_empty());
        dest.selected = Some(selected);
    }
    open(window.app_handle(), next)
}

#[tauri::command]
pub async fn window_ready(
    desktop: Caller,
    window: WebviewWindow,
    notices: Channel<Notice>,
) -> Result<(), String> {
    *desktop.notices.lock().unwrap() = Some(notices);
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
    fn another_ssh_window_inherits_only_its_callers_host() {
        let original = Desktop::ssh(
            "host".into(),
            "/src".into(),
            true,
            None,
            Some("main.rs".into()),
        )
        .unwrap();
        let next = new_desktop(&original, true).unwrap();
        assert_eq!(next.host(), original.host());
        assert!(next.focus.is_none());
        assert!(next.backend.lock().unwrap().is_none());
        let remote = next.remote.unwrap();
        assert!(
            remote.target.path.is_empty()
                && remote.expected_file.is_none()
                && !remote.target.install
        );
        let local = new_desktop(&original, false).unwrap();
        assert!(local.host().is_none());
        assert!(new_desktop(&local, true).is_err());
    }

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
    fn ssh_folders_use_linux_paths_even_on_windows() {
        let host = Some("host");
        assert!(same_folder(host, "/work/app", "/work//app/./"));
        assert!(!same_folder(host, "/work/app", "/work/App"));
        assert!(!same_folder(host, "/work/app", r"/work\app"));
        assert!(!same_folder(host, "/work/app", "work/app"));
        assert!(!same_folder(host, "/", ""));
    }

    #[test]
    fn folders_are_exact_and_scoped_to_the_native_endpoint() {
        let windows = Windows::new().unwrap();
        let local = windows.insert(Desktop::default()).unwrap();
        let child = windows.insert(Desktop::default()).unwrap();
        let ssh = |host: &str| {
            windows
                .insert(Desktop::ssh(host.into(), "".into(), false, None, None).unwrap())
                .unwrap()
        };
        let first = ssh("host");
        let second = ssh("host");
        let other = ssh("other");

        for label in [&local, &first, &other] {
            assert_eq!(windows.claim(label, Some("/work")).unwrap(), None);
        }
        assert_eq!(windows.claim(&child, Some("/work/sub")).unwrap(), None);
        assert_eq!(
            windows.claim(&child, Some("/work")).unwrap(),
            Some(Owner {
                label: local.clone(),
                root: "/work".into()
            })
        );
        assert_eq!(
            windows.claim(&second, Some("/work/./")).unwrap(),
            Some(Owner {
                label: first.clone(),
                root: "/work".into()
            })
        );
        // A redirect keeps both claims, even without a connected transport.
        assert_eq!(
            windows.claim(&local, Some("/work/sub")).unwrap(),
            Some(Owner {
                label: child.clone(),
                root: "/work/sub".into()
            })
        );
        assert_eq!(
            windows.claim(&first, Some("/work")).unwrap(),
            Some(Owner {
                label: first.clone(),
                root: "/work".into()
            })
        );
        windows.remove(&first);
        assert!(windows.claim(&first, Some("/work")).is_err());
        assert_eq!(windows.claim(&second, Some("/work")).unwrap(), None);
        // Replacing a folder with a file releases only the folder grant.
        assert_eq!(windows.claim(&local, None).unwrap(), None);
        assert_eq!(windows.claim(&child, Some("/work")).unwrap(), None);
        assert_eq!(windows.claim(&local, Some("/work/sub")).unwrap(), None);
    }

    #[test]
    fn concurrent_opens_choose_one_window() {
        let windows = Windows::new().unwrap();
        let labels: Vec<_> = (0..8)
            .map(|_| windows.insert(Desktop::default()).unwrap())
            .collect();
        let start = std::sync::Barrier::new(labels.len());
        let results = std::thread::scope(|scope| {
            let jobs: Vec<_> = labels
                .iter()
                .map(|label| {
                    scope.spawn(|| {
                        start.wait();
                        windows.claim(label, Some("/shared")).unwrap()
                    })
                })
                .collect();
            jobs.into_iter()
                .map(|job| job.join().unwrap())
                .collect::<Vec<_>>()
        });
        let winner = results.iter().position(Option::is_none).unwrap();
        assert_eq!(results.iter().flatten().count(), labels.len() - 1);
        assert!(results
            .iter()
            .flatten()
            .all(|owner| owner.label == labels[winner]));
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
