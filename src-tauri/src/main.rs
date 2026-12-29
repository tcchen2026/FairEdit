//! A window has local file grants or one immutable SSH endpoint.
#![cfg_attr(windows, windows_subsystem = "windows")]

mod backend;
mod browser;
#[cfg(target_os = "macos")]
mod finder;
mod instance;
mod payload;
mod ports;
mod protocol;
mod recent;
mod remote;
mod service;
mod settings;
mod ssh;
mod transfer;
mod windows;

use windows::{Caller, Windows};

use backend::{Backend, Reply};
#[cfg(target_os = "linux")]
use gtk::prelude::*;
use instance::Launch;
use recent::{History, Recent};
use remote::{Attachment, Remote, Selection};
use serde_json::{json, Value};
use ssh::Target;
use std::{
    path::PathBuf,
    process::Command,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};
use tauri::{ipc::Channel, Manager, State, WebviewWindow};
use tokio::sync::oneshot;

#[derive(Default)]
struct Desktop {
    remote: Option<Remote>,
    switching: AtomicBool,
    notices: Mutex<Option<Channel<windows::Notice>>>,
    startup: Mutex<Startup>,
    expected_local: Option<Recent>,
    backend: Mutex<Option<Active>>,
    opening: tokio::sync::Mutex<Option<Opening>>,
    focus: Option<String>,
    transfers: transfer::Transfers,
    ports: ports::Ports,
}

// Finder may supply the first document before the webview asks for its
// startup grant. Once consumed, this slot must never replace a workspace.
#[derive(Default)]
enum Startup {
    #[default]
    Empty,
    Open(PathBuf),
    Started,
}

impl Startup {
    fn take(&mut self) -> Option<PathBuf> {
        match std::mem::replace(self, Self::Started) {
            Self::Open(path) => Some(path),
            _ => None,
        }
    }
}

#[derive(Clone)]
struct Active {
    connection: Arc<Backend>,
    place: Recent,
    attachment: Option<Arc<Attachment>>,
}

// A replacement is prepared without disturbing the active grant. Only its
// generation goes to the WebView while the close check is pending.
struct Opening {
    next: Active,
    info: Value,
    focus: Option<String>,
    joining: bool,
}

impl Active {
    fn retire(self) {
        if self.attachment.is_some() && !self.connection.closed() {
            self.connection.route(Channel::new(|_| Ok(())));
            tauri::async_runtime::spawn(async move {
                let _ = self.connection.call("endSession", json!({})).await;
                self.connection.stop();
            });
        }
    }
}

impl Desktop {
    fn local(path: PathBuf) -> Self {
        Self {
            startup: Mutex::new(Startup::Open(path)),
            ..Default::default()
        }
    }

    fn close(&self) {
        self.transfers.cancel();
        if let Some(remote) = &self.remote {
            remote.cancel_picker();
        }
        if let Some(opening) = self.opening.blocking_lock().take() {
            opening.next.retire();
        }
        let active = self.backend.lock().unwrap().take();
        // Local sidecars shut down on EOF and clean up their own PTYs.
        if let Some(active) = active.filter(|_| self.remote.is_some()) {
            active.connection.stop();
        }
    }

    fn host(&self) -> Option<&str> {
        self.remote.as_ref().map(|r| r.target.host.as_str())
    }

    fn active(&self, session: u64) -> Result<Active, String> {
        self.backend
            .lock()
            .unwrap()
            .clone()
            .filter(|b| b.connection.generation == session)
            .ok_or_else(|| "Workspace changed".into())
    }

    fn activate(&self, next: Active, history: &History) {
        let place = next.place.clone();
        let previous = self.backend.lock().unwrap().replace(next);
        if let Some(old) = previous {
            old.retire();
        }
        if !place.single {
            let _ = history.record(place);
        } else if let Some(host) = self.host() {
            let _ = history.connected(host);
        }
    }
}

#[tauri::command]
async fn recent_entries(
    desktop: Caller,
    history: State<'_, History>,
) -> Result<recent::Recents, String> {
    Ok(history.visible(desktop.host()))
}

#[tauri::command]
async fn forget_recent(
    desktop: Caller,
    history: State<'_, History>,
    item: Option<Recent>,
) -> Result<(), String> {
    history
        .forget(desktop.host(), item.as_ref())
        .map_err(|_| "Cannot update recent items.".into())
}

#[tauri::command]
async fn connect_host(
    desktop: Caller,
    history: State<'_, History>,
    picker: u64,
    events: Channel<Value>,
) -> Reply {
    let remote = desktop.remote.as_ref().ok_or("No SSH host.")?;
    if desktop.backend.lock().unwrap().is_some() {
        return Err("A workspace is already open.".into());
    }
    let home = remote.home(picker, events).await?;
    let _ = history.connected(&remote.target.host);
    Ok(home)
}

#[tauri::command]
async fn remote_picker(desktop: Caller, picker: u64, action: String, args: Value) -> Reply {
    let remote = desktop.remote.as_ref().ok_or("No SSH host.")?;
    remote.browse(picker, &action, args).await
}

#[tauri::command]
async fn ssh_sessions(desktop: Caller, picker: Option<u64>, session: Option<u64>) -> Reply {
    let remote = desktop.remote.as_ref().ok_or("No SSH host.")?;
    match (picker, session) {
        (Some(id), None) => {
            let browser = remote.browser(id)?;
            remote.sessions(&browser, None).await
        }
        (None, Some(id)) => {
            let active = desktop.active(id)?;
            remote
                .sessions(&active.connection, active.attachment.as_deref())
                .await
        }
        _ => Err("Select a connected SSH host.".into()),
    }
}

enum Pick {
    Folder,
    File,
    Upload(String),
    Download(String, String),
}

impl Pick {
    fn title(&self) -> &str {
        match self {
            Pick::File => "Open File",
            Pick::Folder => "Open Folder",
            Pick::Upload(title) | Pick::Download(title, _) => title,
        }
    }
}

#[cfg(target_os = "linux")]
fn native_pick(parent: &WebviewWindow, pick: Pick, initial: Option<PathBuf>) -> Option<PathBuf> {
    let owner = parent.gtk_window().ok();
    let (accept, action) = match &pick {
        Pick::Folder => ("Open", gtk::FileChooserAction::SelectFolder),
        Pick::Download(..) => ("Save", gtk::FileChooserAction::Save),
        Pick::Upload(_) => ("Upload", gtk::FileChooserAction::Open),
        Pick::File => ("Open", gtk::FileChooserAction::Open),
    };
    let dialog = gtk::FileChooserNative::new(
        Some(pick.title()),
        owner.as_ref(),
        action,
        Some(accept),
        Some("Cancel"),
    );
    dialog.set_local_only(true);
    if let Pick::Download(_, name) = pick {
        dialog.set_current_name(&name);
    }
    if let Some(dir) = initial {
        dialog.set_current_folder(dir);
    }
    let path = if dialog.run() == gtk::ResponseType::Accept {
        dialog.filename()
    } else {
        None
    };
    dialog.destroy();
    path
}

#[cfg(any(windows, target_os = "macos"))]
fn native_pick(parent: &WebviewWindow, pick: Pick, initial: Option<PathBuf>) -> Option<PathBuf> {
    let mut dialog = rfd::FileDialog::new().set_parent(parent);
    if let Some(dir) = initial {
        dialog = dialog.set_directory(dir);
    }
    let dialog = dialog.set_title(pick.title());
    match pick {
        Pick::Folder => dialog.pick_folder(),
        Pick::Download(_, name) => dialog.set_file_name(name).save_file(),
        Pick::Upload(_) | Pick::File => dialog.pick_file(),
    }
}

async fn on_main<T: Send + 'static>(
    window: WebviewWindow,
    run: impl FnOnce(&WebviewWindow) -> T + Send + 'static,
) -> Result<T, String> {
    let (tx, rx) = oneshot::channel();
    let parent = window.clone();
    window
        .run_on_main_thread(move || {
            let _ = tx.send(run(&parent));
        })
        .map_err(|e| e.to_string())?;
    rx.await.map_err(|e| e.to_string())
}

async fn pick(
    window: WebviewWindow,
    kind: Pick,
    initial: Option<PathBuf>,
) -> Result<Option<PathBuf>, String> {
    on_main(window, move |parent| native_pick(parent, kind, initial)).await
}

#[cfg(any(target_os = "macos", all(test, unix)))]
fn finder_document(
    desktop: Option<&Desktop>,
    url: tauri::Url,
    launch: impl FnOnce(PathBuf) -> Result<(), String>,
) -> Result<(), String> {
    if url.scheme() != "file"
        || url.host_str().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Ok(());
    }
    let Ok(path) = url.to_file_path() else {
        return Ok(());
    };
    if !path.is_absolute() || path.as_os_str().as_encoded_bytes().contains(&0) {
        return Ok(());
    }
    if let Some(desktop) = desktop.filter(|d| d.remote.is_none()) {
        let mut startup = desktop.startup.lock().unwrap();
        if matches!(*startup, Startup::Empty) {
            *startup = Startup::Open(path);
            return Ok(());
        }
    }
    // Only a new local window receives a later Finder selection.
    launch(path)
}

pub fn background_command(path: impl AsRef<std::ffi::OsStr>) -> Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let mut cmd = Command::new(path);
        cmd.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
        cmd
    }
    #[cfg(not(windows))]
    Command::new(path)
}

impl Desktop {
    async fn select_local(
        &self,
        window: &WebviewWindow,
        mode: &str,
        recent: Option<Recent>,
        history: &History,
        current: Option<&Recent>,
    ) -> Result<(Option<PathBuf>, Option<Recent>), String> {
        Ok(match mode {
            "startup" => (
                self.startup.lock().unwrap().take(),
                self.expected_local.clone(),
            ),
            "recent" => {
                let item = recent
                    .filter(|r| r.host.is_none() && history.list(None).contains(r))
                    .ok_or("This item is no longer in recent history.")?;
                (Some(item.local_path()), Some(item))
            }
            "folder" | "file" => {
                let initial = current
                    .map(|r| r.local_path())
                    .or_else(|| std::env::current_dir().ok());
                let kind = if mode == "folder" {
                    Pick::Folder
                } else {
                    Pick::File
                };
                (pick(window.clone(), kind, initial).await?, None)
            }
            _ => return Err("Unknown workspace mode".into()),
        })
    }
}

impl Opening {
    fn folder(&self) -> Option<&str> {
        (!self.next.place.single).then_some(&self.next.place.root)
    }

    fn commit(self, window: &WebviewWindow, desktop: &Desktop, history: &History) -> Reply {
        if self.next.connection.closed() {
            return Err("Connection closed while opening the workspace.".into());
        }
        // The picker, connection and confirmation can all take time. Check
        // ownership again at publication, including after a close prompt.
        match windows::claim(window, self.folder(), self.focus.as_deref(), self.joining) {
            Ok(true) => {
                desktop.activate(self.next, history);
                Ok(self.info)
            }
            result => {
                self.next.retire();
                result.map(|_| json!({"focused":true}))
            }
        }
    }
}

#[tauri::command]
async fn finish_workspace(
    desktop: Caller,
    window: WebviewWindow,
    history: State<'_, History>,
    pending: u64,
    accept: bool,
) -> Reply {
    let mut slot = desktop.opening.try_lock().map_err(|_| "Workspace busy.")?;
    let opening = slot
        .take_if(|o| o.next.connection.generation == pending)
        .ok_or("This selection has expired.")?;
    if !accept {
        opening.next.retire();
        return Ok(Value::Null);
    }
    opening.commit(&window, &desktop, &history)
}

#[tauri::command]
async fn open_workspace(
    mode: String,
    recent: Option<Recent>,
    choice: Option<Selection>,
    history: State<'_, History>,
    events: Channel<Value>,
    window: WebviewWindow,
    desktop: Caller,
) -> Reply {
    let mut slot = desktop.opening.try_lock().map_err(|_| "Workspace busy.")?;
    if slot.is_some() || desktop.switching.load(Ordering::Acquire) {
        return Err("A workspace change is already in progress.".into());
    }
    let previous = desktop.backend.lock().unwrap().clone();
    let app = window.app_handle();
    let restoring = desktop.remote.is_some() && mode != "choose" && previous.is_some();
    let mut joining = false;
    let (connection, info, attachment, focus) = if let Some(remote) = &desktop.remote {
        if restoring && previous.as_ref().is_some_and(|b| !b.connection.closed()) {
            return Err("Already connected.".into());
        }
        let (path, file, focus) = if mode == "choose" {
            let selected = choice.as_ref().ok_or("Choose a remote path.")?;
            if selected.path.len() > 4096 || selected.path.chars().any(char::is_control) {
                return Err("Invalid remote workspace path.".into());
            }
            (&selected.path, selected.file, selected.focus.clone())
        } else {
            (
                &remote.target.path,
                remote.expected_file == Some(true),
                desktop.focus.clone(),
            )
        };
        if focus
            .as_deref()
            .is_some_and(|p| file || !protocol::relative(p))
        {
            return Err("Invalid remote file.".into());
        }
        let selected = if mode == "choose" {
            choice
                .as_ref()
                .and_then(|s| s.session)
                .map(|key| remote.choice(key))
                .transpose()?
        } else if mode == "startup" && previous.is_none() {
            remote.selected.clone()
        } else {
            None
        };
        if let Some(s) = &selected {
            if previous.is_some() || focus.is_some() {
                return Err("Choose the session in a new SSH window.".into());
            }
            if windows::focus_session(app, &remote.target.host, &s.id)? {
                return Ok(json!({"focused":true}));
            }
            joining = true;
        } else if !restoring
            && !file
            && windows::focus_existing(app, desktop.host(), path, focus.as_deref())?
        {
            return Ok(json!({"focused":true}));
        }
        let ticket = previous.as_ref().and_then(|b| b.attachment.as_deref());
        let (connection, info, attachment) = remote
            .connect(events, &mode, choice, ticket, selected.as_ref())
            .await?;
        (connection, info, Some(Arc::new(attachment)), focus)
    } else {
        let current = previous.as_ref().map(|b| &b.place).filter(|r| !r.single);
        let (path, expected) = desktop
            .select_local(&window, &mode, recent, &history, current)
            .await?;
        let Some(path) = path else {
            return Ok(Value::Null);
        };
        // An explicit file selection inside the open folder becomes another tab.
        // Other file grants remain independent of their parent directories.
        if mode == "file" && previous.is_some() {
            if let Some(root) = current {
                if let Ok(relative) = path.strip_prefix(&root.root) {
                    let name = relative.to_str().ok_or("Invalid file name.")?;
                    #[cfg(windows)]
                    let name = name.replace('\\', "/");
                    return Ok(json!({"open":name}));
                }
            }
            windows::open(app, Desktop::local(path))?;
            return Ok(Value::Null);
        }
        let focus = expected
            .as_ref()
            .filter(|r| !r.single)
            .and_then(|r| r.file.clone());
        if mode != "file" && !expected.as_ref().is_some_and(|r| r.single) {
            if let Some(root) = path.to_str() {
                if windows::focus_existing(app, None, root, focus.as_deref())? {
                    return Ok(json!({"focused":true}));
                }
            }
        }
        let connection = Backend::local(path, events)?;
        let mut info = connection.call("info", json!({})).await?;
        if let Some(expected) = expected {
            expected.verify_local(&info)?;
        }
        info["session"] = connection.generation.into();
        (connection, info, None, focus)
    };

    let place = Recent::workspace(&info, desktop.host());
    let next = Active {
        connection,
        place,
        attachment,
    };
    if restoring {
        // A verified resume or fresh session keeps the same grant and owner.
        desktop.activate(next, &history);
        return Ok(info);
    }
    let opening = Opening {
        next,
        info,
        focus,
        joining,
    };
    if previous.is_some() {
        if let Some(root) = opening.folder() {
            let result =
                windows::focus_existing(app, desktop.host(), root, opening.focus.as_deref());
            if !matches!(result, Ok(false)) {
                opening.next.retire();
                return result.map(|_| json!({"focused":true}));
            }
        }
        let id = opening.next.connection.generation;
        *slot = Some(opening);
        return Ok(json!({"pending":id}));
    }
    opening.commit(&window, &desktop, &history)
}

// Forward a menu gesture to the focused WebKit view. Neither the native
// command nor the workspace protocol accepts or returns clipboard contents.
// WebView2 handles clipboard access through the browser's user activation.
#[tauri::command]
fn paste(window: WebviewWindow) -> Result<bool, String> {
    if !window.is_focused().map_err(|e| e.to_string())? {
        return Err("The window lost focus.".into());
    }
    #[cfg(target_os = "linux")]
    window
        .with_webview(|view| {
            use webkit2gtk::WebViewExt;
            view.inner().execute_editing_command("PasteAsPlainText");
        })
        .map_err(|e| e.to_string())?;
    #[cfg(target_os = "macos")]
    let parent = window.clone();
    #[cfg(target_os = "macos")]
    window
        .run_on_main_thread(move || {
            if !parent.is_focused().unwrap_or(false) {
                return;
            }
            if let Some(main) = objc2_foundation::MainThreadMarker::new() {
                let app = objc2_app_kit::NSApplication::sharedApplication(main);
                // SAFETY: paste: is AppKit's standard one-argument action.
                // A nil target routes it through the first responder.
                unsafe { app.sendAction_to_from(objc2::sel!(paste:), None, None) };
            }
        })
        .map_err(|e| e.to_string())?;
    Ok(cfg!(any(target_os = "linux", target_os = "macos")))
}

#[tauri::command]
async fn request(
    desktop: Caller,
    history: State<'_, History>,
    session: u64,
    op: String,
    args: Value,
) -> Reply {
    let active = desktop.active(session)?;
    let backend = active.connection;
    match op.as_str() {
        name if protocol::workspace_request(name) => {
            let record = (op == "open")
                .then(|| args["path"].as_str().map(|s| active.place.with_file(s)))
                .flatten();
            let reply = backend.call(&op, args).await?;
            if let Some(item) = record {
                if desktop.active(session).is_ok() {
                    let _ = history.record(item);
                }
            }
            Ok(reply)
        }
        "rename" | "delete" => {
            let path = args["path"]
                .as_str()
                .filter(|p| protocol::relative(p))
                .ok_or("Invalid path.")?;
            let dest = if op == "rename" {
                Some(
                    args["to"]
                        .as_str()
                        .filter(|p| protocol::relative(p))
                        .ok_or("Invalid destination.")?,
                )
            } else {
                None
            };
            let reply = backend.call(&op, args.clone()).await?;
            history.changed(&active.place, path, dest);
            Ok(reply)
        }
        _ => match &desktop.remote {
            Some(remote) => remote.control(&backend, &op, &args).await,
            None => Err("Unavailable workspace operation.".into()),
        },
    }
}

#[tauri::command]
fn connection_info(desktop: Caller) -> Value {
    match &desktop.remote {
        Some(r) => json!({"host":r.target.host,"path":r.target.path,"focus":desktop.focus}),
        None => Value::Null,
    }
}

// A transition always builds a new webview. An SSH caller can request only
// an empty local window. A working local editor stays open beside a new SSH window.
#[tauri::command]
async fn switch_window(
    desktop: Caller,
    window: WebviewWindow,
    host: Option<String>,
    path: Option<String>,
    focus: Option<String>,
    file: Option<bool>,
    install: bool,
) -> Result<bool, String> {
    let opening = desktop.opening.try_lock().map_err(|_| "Workspace busy.")?;
    if opening.is_some() {
        return Err("A workspace change is already in progress.".into());
    }
    let next = match (&desktop.remote, host, path) {
        (None, Some(host), Some(path)) => Desktop::ssh(host, path, install, file, focus)?,
        (Some(_), None, None) if !install && focus.is_none() && file.is_none() => {
            Desktop::default()
        }
        _ => return Err("The window cannot change its SSH endpoint.".into()),
    };
    if desktop.switching.swap(true, Ordering::AcqRel) {
        return Err("Changing windows.".into());
    }
    let result = windows::open(window.app_handle(), next);
    let replace = desktop.remote.is_some() || desktop.backend.lock().unwrap().is_none();
    if !replace || result.is_err() {
        desktop.switching.store(false, Ordering::Release);
    }
    result.map(|_| replace)
}

fn options() -> Result<Launch, String> {
    let mut args = std::env::args_os().skip(1);
    let first = args.next();
    if first.as_deref() != Some(std::ffi::OsStr::new("--ssh")) {
        return match first {
            None => Ok(Launch::Blank),
            Some(arg) => std::path::absolute(arg)
                .map(|path| Launch::Local(path.into_os_string()))
                .map_err(|e| e.to_string()),
        };
    }
    let usage =
        "Usage: fairedit --ssh HOST [PATH] [--file | --folder] [--goto RELATIVE_FILE] [--install]";
    let host = args
        .next()
        .and_then(|v| v.into_string().ok())
        .ok_or(usage)?;
    let mut path = None;
    let mut install = false;
    let mut focus = None;
    let mut file = None;
    while let Some(item) = args.next() {
        let item = item.into_string().map_err(|_| usage)?;
        if item == "--install" && !install {
            install = true;
        } else if matches!(item.as_str(), "--file" | "--folder") && file.is_none() {
            file = Some(item == "--file");
        } else if item == "--goto" && focus.is_none() {
            focus = Some(
                args.next()
                    .and_then(|s| s.into_string().ok())
                    .filter(|s| protocol::relative(s))
                    .ok_or(usage)?,
            );
        } else if !item.starts_with('-') && path.is_none() {
            path = Some(item);
        } else {
            return Err(usage.into());
        }
    }
    Ok(Launch::Ssh {
        host,
        path: path.unwrap_or_default(),
        install,
        file,
        focus,
    })
}

impl Desktop {
    fn ssh(
        host: String,
        path: String,
        install: bool,
        mut file: Option<bool>,
        focus: Option<String>,
    ) -> Result<Self, String> {
        let target = Target::new(host, path, install)?;
        if let Some(name) = &focus {
            if file == Some(true) || !protocol::relative(name) {
                return Err("Invalid remote file.".into());
            }
            file = Some(false);
        }
        if file.is_some() && target.path.is_empty() {
            return Err("Select a remote folder or file.".into());
        }
        Ok(Desktop {
            remote: Some(Remote::new(target, file)),
            focus,
            ..Default::default()
        })
    }
}

fn probe_cli() -> Result<String, String> {
    let usage = "Usage: fairedit --probe-ssh HOST";
    let mut args = std::env::args_os().skip(2);
    let host = args
        .next()
        .and_then(|v| v.into_string().ok())
        .ok_or(usage)?;
    if args.next().is_some() {
        return Err(usage.into());
    }
    Target::new(host, "~".into(), false)?.detect()
}

fn app_page(url: &tauri::Url) -> bool {
    #[cfg(windows)]
    let origin = ("https", Some("tauri.localhost"));
    #[cfg(not(windows))]
    let origin = ("tauri", Some("localhost"));
    (url.scheme(), url.host_str()) == origin
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
        && matches!(url.path(), "/" | "/index.html" | "")
}

fn main() {
    #[cfg(windows)]
    if std::env::args_os()
        .nth(1)
        .is_some_and(|arg| arg == "--version" || arg == "--probe-ssh")
    {
        use windows_sys::Win32::System::Console::{AttachConsole, ATTACH_PARENT_PROCESS};
        // A GUI application has no console by default. Use the caller's
        // console only for commands that print a result and exit.
        unsafe {
            AttachConsole(ATTACH_PARENT_PROCESS);
        }
    }
    if std::env::args_os()
        .nth(1)
        .is_some_and(|arg| arg == "--probe-ssh")
    {
        match probe_cli() {
            Ok(platform) => println!("{platform}"),
            Err(e) => {
                eprintln!("{e}");
                std::process::exit(1);
            }
        }
        return;
    }
    if std::env::args_os()
        .nth(1)
        .is_some_and(|arg| arg == "--version")
    {
        println!("FairEdit {}", env!("FAIREDIT_VERSION"));
        return;
    }
    let fail = |error: String| -> ! {
        eprintln!("FairEdit: {error}");
        std::process::exit(2)
    };
    let launch = options().unwrap_or_else(|e| fail(e));
    let Some(primary) = instance::claim(&launch).unwrap_or_else(|e| fail(e.to_string())) else {
        return;
    };
    let desktop = launch.desktop().unwrap_or_else(|e| fail(e));
    let app = tauri::Builder::default()
        .manage(Windows::new().unwrap_or_else(|e| fail(e.to_string())))
        .on_window_event(windows::on_event)
        .setup(move |app| {
            app.manage(History::new(app.path().app_local_data_dir()?));
            app.manage(settings::Settings(
                app.path().config_dir()?.join("fairedit"),
            ));
            windows::open(app.handle(), desktop).map_err(std::io::Error::other)?;
            primary.listen(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            open_workspace,
            finish_workspace,
            remote_picker,
            ssh_sessions,
            connect_host,
            settings::settings,
            transfer::transfer,
            transfer::cancel_transfer,
            recent_entries,
            forget_recent,
            paste,
            ports::ports,
            request,
            connection_info,
            windows::new_window,
            windows::window_ready,
            windows::window_action,
            switch_window
        ])
        .build(tauri::generate_context!())
        .expect("Cannot launch FairEdit");
    #[cfg(any(windows, target_os = "linux"))]
    app.run(|app, event| {
        if let tauri::RunEvent::Exit = event {
            app.state::<Windows>().cleanup();
        }
        #[cfg(windows)]
        if let tauri::RunEvent::ExitRequested { code: None, .. } = event {
            // Tao can wait for a redraw indefinitely on a non-interactive
            // desktop. Wry sends this event after destroying the last window,
            // once every close check has completed.
            // SAFETY: this is the Win32 message loop's own thread.
            unsafe { windows_sys::Win32::UI::WindowsAndMessaging::PostQuitMessage(0) };
        }
    });
    #[cfg(target_os = "macos")]
    finder::run(app);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn finder_uses_the_empty_startup_grant_only_once() {
        let desktop = Desktop::default();
        let mut children = Vec::new();
        let mut send = |url: &str| {
            finder_document(Some(&desktop), tauri::Url::parse(url).unwrap(), |path| {
                children.push(path);
                Ok(())
            })
            .unwrap();
        };
        for url in [
            "https://example.org/document",
            "file://other/drive",
            "file:///tmp/x%00y",
        ] {
            send(url);
        }
        send("file:///tmp/one%20file.md");
        send("file:///tmp/two.cpp");
        assert_eq!(
            desktop.startup.lock().unwrap().take(),
            Some("/tmp/one file.md".into())
        );
        send("file:///tmp/three.ts");
        assert!(desktop.startup.lock().unwrap().take().is_none());
        assert_eq!(
            children,
            [
                PathBuf::from("/tmp/two.cpp"),
                PathBuf::from("/tmp/three.ts")
            ]
        );
    }

    #[cfg(unix)]
    #[test]
    fn finder_never_gives_a_local_path_to_an_ssh_window() {
        let desktop = Desktop {
            remote: Some(Remote::new(
                Target::new("host".into(), "~".into(), false).unwrap(),
                None,
            )),
            ..Desktop::default()
        };
        let mut opened = None;
        finder_document(
            Some(&desktop),
            tauri::Url::parse("file:///tmp/local.md").unwrap(),
            |path| {
                opened = Some(path);
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(opened, Some(PathBuf::from("/tmp/local.md")));
        assert!(desktop.startup.lock().unwrap().take().is_none());
    }

    #[test]
    fn only_the_bundled_index_can_navigate_the_window() {
        let origin = if cfg!(windows) {
            "https://tauri.localhost"
        } else {
            "tauri://localhost"
        };
        for path in ["/", "/index.html"] {
            assert!(app_page(&format!("{origin}{path}").parse().unwrap()));
        }
        for path in ["/?other", "/index.html#other", "/assets/worker.js"] {
            assert!(!app_page(&format!("{origin}{path}").parse().unwrap()));
        }
        for url in [
            "https://example.org/",
            "http://localhost/",
            "http://tauri.localhost/",
            "https://tauri.localhost:8080/",
            "https://user@tauri.localhost/",
            "tauri://localhost/secret",
            "file:///tmp/index.html",
            "data:text/html,example",
        ] {
            assert!(!app_page(&url.parse().unwrap()), "{url}");
        }
    }
}
