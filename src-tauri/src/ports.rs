//! Forward single TCP ports. Each one has its own SSH connection, so its
//! traffic never shares a stream with the workspace. Both ends listen on
//! loopback. The WebView names port numbers, never an address or SSH option.
use crate::{
    backend::Reply,
    on_main,
    windows::{Caller, Notice},
    Active, Desktop,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    io::{BufRead, BufReader, ErrorKind, Read},
    net::{Ipv4Addr, TcpListener, TcpStream},
    process::{Child, ChildStdin, ChildStdout},
    sync::{
        atomic::{AtomicU64, Ordering},
        mpsc, Arc, Mutex, OnceLock,
    },
    thread,
    time::Duration,
};
use tauri::WebviewWindow;

const LIMIT: usize = 16;
const CLOSED: &str = "The SSH connection for this port closed.";
const BLOCKED: &str = "This SSH server does not allow port forwarding.";
const PUBLIC: &str =
    "This SSH server would open the port to its whole network. FairEdit closed it.";
static NEXT: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Mode {
    /// Programs on this computer use a port on the host.
    L,
    /// Programs on the host use a port on this computer.
    R,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Route {
    mode: Mode,
    host: u16,
    local: u16,
}

impl Route {
    // Listen on one fixed address. Connect by name, because a service can
    // listen on IPv6 alone.
    fn argument(self) -> [String; 2] {
        let (flag, from, to) = match self.mode {
            Mode::L => ("-L", self.local, self.host),
            Mode::R => ("-R", self.host, self.local),
        };
        [flag.into(), format!("127.0.0.1:{from}:localhost:{to}")]
    }

    fn listens(self) -> u16 {
        match self.mode {
            Mode::L => self.local,
            Mode::R => self.host,
        }
    }
}

struct Link {
    child: Arc<Mutex<Child>>,
    ended: Arc<OnceLock<&'static str>>,
    // The remote command ends with this pipe, even if the desktop crashes.
    _input: ChildStdin,
    // Unread. A noisy host can only fill its own pipe.
    _output: ChildStdout,
}

impl Drop for Link {
    fn drop(&mut self) {
        // OpenSSH outlives its command while a forwarded connection is open.
        let _ = self.child.lock().unwrap().kill();
    }
}

struct Entry {
    id: u64,
    route: Route,
    link: Option<Link>,
    note: String,
}

/// The routes a user opened in one window. They survive a lost connection, so
/// a reconnect restores them without asking the WebView for the details.
#[derive(Default)]
pub struct Ports(Mutex<Vec<Entry>>);

impl Ports {
    fn list(&self) -> Value {
        let entries = self.0.lock().unwrap();
        let view = |e: &Entry| {
            json!({"id":e.id,"mode":e.route.mode,"host":e.route.host,"local":e.route.local,
                "open":e.link.is_some(),"note":e.note})
        };
        entries.iter().map(view).collect()
    }

    fn uses(&self, mode: Mode, port: u16) -> bool {
        let entries = self.0.lock().unwrap();
        entries
            .iter()
            .any(|e| e.route.mode == mode && e.route.listens() == port)
    }

    fn admit(&self, route: Route) -> Result<(), String> {
        if self.uses(route.mode, route.listens()) {
            return Err(format!("Port {} is already in the list.", route.listens()));
        }
        if self.0.lock().unwrap().len() >= LIMIT {
            return Err(format!(
                "Close a port first. A window can forward up to {LIMIT}."
            ));
        }
        Ok(())
    }

    fn waiting(&self) -> Vec<(u64, Route)> {
        let entries = self.0.lock().unwrap();
        let idle = entries.iter().filter(|e| e.link.is_none());
        idle.map(|e| (e.id, e.route)).collect()
    }

    fn restore(&self, id: u64, result: Result<Link, String>) {
        let mut entries = self.0.lock().unwrap();
        if let Some(entry) = entries.iter_mut().find(|e| e.id == id && e.link.is_none()) {
            match result {
                Ok(link) => {
                    entry.link = Some(link);
                    entry.note.clear();
                }
                Err(note) => entry.note = note,
            }
        }
    }

    // A connection can end before its entry is stored. Check after both.
    fn settle(&self) -> bool {
        let mut changed = false;
        for entry in self.0.lock().unwrap().iter_mut() {
            let ended = entry.link.as_ref().and_then(|l| l.ended.get().copied());
            if let Some(reason) = ended {
                entry.link = None;
                entry.note = reason.into();
                changed = true;
            }
        }
        changed
    }

    fn pause(&self) {
        for entry in self.0.lock().unwrap().iter_mut() {
            entry.link = None;
            entry.note.clear();
        }
    }

    pub fn clear(&self) {
        self.0.lock().unwrap().clear();
    }
}

fn notify(desktop: &Desktop) {
    let channel = desktop.notices.lock().unwrap().clone();
    if let Some(channel) = channel {
        let ports = desktop.ports.list();
        let _ = channel.send(Notice::Ports { ports });
    }
}

// Recognize fixed OpenSSH diagnostics. Their text never reaches the WebView.
fn failure(line: &[u8]) -> Option<&'static str> {
    let line = String::from_utf8_lossy(line);
    if line.contains("administratively prohibited") {
        Some(BLOCKED)
    } else if line.contains("remote port forwarding failed") {
        Some("The host could not open this port. It may be in use or below 1024, or the server may not allow port forwarding.")
    } else if line.contains("cannot listen to port") {
        Some("Another program on this computer uses this port.")
    } else {
        None
    }
}

// Read until OpenSSH exits, or a full pipe would stop its connections. The
// server refuses a forbidden destination only when a program first uses it.
fn diagnose(errors: impl Read, blocked: impl Fn()) -> &'static str {
    let mut reader = BufReader::new(errors);
    let mut line = Vec::new();
    let mut reason = None;
    loop {
        line.clear();
        let limited = (&mut reader).take(4096).read_until(b'\n', &mut line);
        if !limited.is_ok_and(|n| n > 0) {
            break;
        }
        reason = reason.or_else(|| failure(&line));
        if reason == Some(BLOCKED) {
            blocked();
        }
    }
    reason.unwrap_or(CLOSED)
}

// A login shell can print before the fixed command runs.
fn ready(output: &mut impl Read) -> bool {
    BufReader::new(output.take(4096))
        .split(b'\n')
        .map_while(Result::ok)
        .any(|line| line == crate::ssh::FORWARDING)
}

fn connect(desktop: &Arc<Desktop>, route: Route) -> Result<Link, String> {
    let target = &desktop.remote.as_ref().ok_or("No SSH host.")?.target;
    if target.configures_ports()? {
        return Err(format!(
            "Your SSH config already forwards ports for {}. OpenSSH would start those too. Add an alias without them and connect to that.",
            target.host
        ));
    }
    let mut child = target.forward(&route.argument())?;
    let errors = child.stderr.take().unwrap();
    let input = child.stdin.take().unwrap();
    let mut output = child.stdout.take().unwrap();
    let child = Arc::new(Mutex::new(child));
    let ended = Arc::new(OnceLock::new());
    let watcher = thread::spawn({
        let (child, ended, desktop) = (child.clone(), ended.clone(), Arc::downgrade(desktop));
        move || {
            let reason = diagnose(errors, || {
                let _ = child.lock().unwrap().kill();
            });
            let _ = child.lock().unwrap().wait();
            let _ = ended.set(reason);
            if let Some(desktop) = desktop.upgrade().filter(|d| d.ports.settle()) {
                notify(&desktop);
            }
            reason
        }
    });
    let (tx, rx) = mpsc::sync_channel(1);
    thread::spawn(move || {
        if ready(&mut output) {
            let _ = tx.send(output);
        }
    });
    match rx.recv_timeout(Duration::from_secs(20)) {
        Ok(output) => Ok(Link {
            child,
            ended,
            _input: input,
            _output: output,
        }),
        Err(_) => {
            let _ = child.lock().unwrap().kill();
            Err(watcher.join().unwrap_or(CLOSED).into())
        }
    }
}

// The server decides where a shared port listens, and GatewayPorts replaces
// loopback with every interface. Ask the host, and close the port if unsure.
async fn confined(active: &Active, port: u16) -> Result<(), String> {
    let reply = active.connection.call("ports", json!({})).await;
    let reply = reply.map_err(|e| {
        if e.contains("unknown operation") {
            "Update the remote service and start a new session to share a port.".into()
        } else {
            e
        }
    })?;
    let listeners = reply["ports"].as_array().into_iter().flatten();
    listeners
        .filter(|p| p["port"] == port)
        .any(|p| p["address"] == "127.0.0.1")
        .then_some(())
        .ok_or_else(|| PUBLIC.into())
}

async fn establish(desktop: &Arc<Desktop>, active: &Active, route: Route) -> Result<Link, String> {
    let owner = desktop.clone();
    let link = tauri::async_runtime::spawn_blocking(move || connect(&owner, route))
        .await
        .map_err(|_| "Could not start SSH.")??;
    if route.mode == Mode::R {
        confined(active, route.host).await?;
    }
    Ok(link)
}

// Some systems let two programs listen on one port at different addresses.
// Look for an answer before trying to listen.
fn available(port: u16) -> Result<(), String> {
    let address = (Ipv4Addr::LOCALHOST, port).into();
    let used = || format!("Port {port} is in use on this computer.");
    if TcpStream::connect_timeout(&address, Duration::from_millis(200)).is_ok() {
        return Err(used());
    }
    match TcpListener::bind(address) {
        Ok(_) => Ok(()),
        Err(e) if e.kind() == ErrorKind::PermissionDenied => {
            Err("Choose a port from 1024 to 65535 on this computer.".into())
        }
        Err(_) => Err(used()),
    }
}

// Keep the host's number when possible. Low ports need administrator rights.
fn choose(host: u16, taken: impl Fn(u16) -> bool) -> Result<u16, String> {
    let first = if host < 1024 { host + 8000 } else { host };
    (first..=first.saturating_add(50))
        .find(|port| !taken(*port) && available(*port).is_ok())
        .ok_or_else(|| "Choose a free port on this computer.".into())
}

// Sharing gives the host a way in, so page code cannot answer for the user.
async fn confirm_share(window: WebviewWindow, host: &str, port: u16) -> Result<bool, String> {
    let title = format!("Share port {port} with {host}?");
    let body = format!(
        "Anyone signed in to {host} can use port {port} on this computer until you close it. Share only a service you trust them to use."
    );
    on_main(window, move |parent| ask(parent, &title, &body)).await
}

#[cfg(target_os = "linux")]
fn ask(parent: &WebviewWindow, title: &str, body: &str) -> bool {
    use gtk::prelude::*;
    let owner = parent.gtk_window().ok();
    let dialog = gtk::MessageDialog::new(
        owner.as_ref(),
        gtk::DialogFlags::MODAL,
        gtk::MessageType::Warning,
        gtk::ButtonsType::Cancel,
        title,
    );
    dialog.set_title("FairEdit");
    dialog.set_secondary_text(Some(body));
    dialog.add_button("Share Port", gtk::ResponseType::Accept);
    dialog.set_default_response(gtk::ResponseType::Cancel);
    let answer = dialog.run();
    dialog.close();
    answer == gtk::ResponseType::Accept
}

#[cfg(any(windows, target_os = "macos"))]
fn ask(parent: &WebviewWindow, title: &str, body: &str) -> bool {
    use rfd::{MessageButtons, MessageDialogResult};
    let answer = rfd::MessageDialog::new()
        .set_parent(parent)
        .set_level(rfd::MessageLevel::Warning)
        .set_title(title)
        .set_description(body)
        .set_buttons(MessageButtons::OkCancelCustom(
            "Share Port".into(),
            "Cancel".into(),
        ))
        .show();
    // Windows shows its standard buttons and reports Ok.
    answer == MessageDialogResult::Ok || answer == MessageDialogResult::Custom("Share Port".into())
}

// Build the address here. No remote text selects what the browser opens.
fn visit(_parent: &WebviewWindow, port: u16) -> bool {
    let url = format!("http://127.0.0.1:{port}/");
    #[cfg(target_os = "linux")]
    {
        let owner = _parent.gtk_window().ok();
        gtk::show_uri_on_window(owner.as_ref(), &url, gtk::current_event_time()).is_ok()
    }
    #[cfg(target_os = "macos")]
    {
        let status = crate::background_command("/usr/bin/open").arg(url).status();
        status.is_ok_and(|s| s.success())
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};
        let url: Vec<u16> = url.encode_utf16().chain([0]).collect();
        // SAFETY: Both strings are NUL-terminated and outlive the call. Values
        // above 32 report success.
        let result = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                windows_sys::w!("open"),
                url.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                SW_SHOWNORMAL,
            )
        };
        result as usize > 32
    }
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum Action {
    Open {
        mode: Mode,
        host: u16,
        local: Option<u16>,
    },
    Close {
        id: u64,
    },
    Pause,
    Resume,
    Visit {
        id: u64,
    },
}

/// Every reply is the complete list for the calling window.
#[tauri::command]
pub async fn ports(window: WebviewWindow, desktop: Caller, session: u64, request: Action) -> Reply {
    let desktop = desktop.shared();
    let host = desktop.host().ok_or("Port forwarding needs an SSH host.")?;
    let ports = &desktop.ports;
    match request {
        Action::Open {
            mode,
            host: remote,
            local,
        } => {
            let active = desktop.active(session)?;
            if active.connection.closed() || active.place.single {
                return Err("Open a remote folder to forward ports.".into());
            }
            if remote == 0 || local == Some(0) {
                return Err("Enter a port from 1 to 65535.".into());
            }
            let local = match (mode, local) {
                (Mode::L, Some(port)) => available(port).map(|_| port)?,
                (Mode::L, None) => choose(remote, |port| ports.uses(mode, port))?,
                (Mode::R, port) => port.unwrap_or(remote),
            };
            let route = Route {
                mode,
                host: remote,
                local,
            };
            ports.admit(route)?;
            if mode == Mode::L || confirm_share(window, host, local).await? {
                let link = establish(&desktop, &active, route).await?;
                ports.admit(route)?;
                ports.0.lock().unwrap().push(Entry {
                    id: NEXT.fetch_add(1, Ordering::Relaxed),
                    route,
                    link: Some(link),
                    note: String::new(),
                });
            }
        }
        Action::Close { id } => ports.0.lock().unwrap().retain(|e| e.id != id),
        Action::Pause => ports.pause(),
        Action::Resume => {
            let active = desktop.active(session)?;
            for (id, route) in ports.waiting() {
                ports.restore(id, establish(&desktop, &active, route).await);
                ports.settle();
                notify(&desktop);
            }
        }
        Action::Visit { id } => {
            let route = {
                let entries = ports.0.lock().unwrap();
                let open = entries.iter().find(|e| e.id == id && e.link.is_some());
                open.map(|e| e.route).filter(|r| r.mode == Mode::L)
            };
            let port = route.ok_or("This port is not open.")?.local;
            if !on_main(window, move |parent| visit(parent, port)).await? {
                return Err("Could not open a browser. Copy the address instead.".into());
            }
        }
    }
    ports.settle();
    Ok(ports.list())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn route(mode: Mode, host: u16, local: u16) -> Route {
        Route { mode, host, local }
    }

    #[test]
    fn both_directions_listen_on_loopback_only() {
        let expected = |flag: &str, spec: &str| [flag.to_string(), spec.to_string()];
        assert_eq!(
            route(Mode::L, 3000, 3001).argument(),
            expected("-L", "127.0.0.1:3001:localhost:3000")
        );
        assert_eq!(
            route(Mode::R, 9000, 7000).argument(),
            expected("-R", "127.0.0.1:9000:localhost:7000")
        );
    }

    #[test]
    fn requests_name_ports_and_nothing_else() {
        let parse = |v: Value| serde_json::from_value::<Action>(v);
        assert!(matches!(
            parse(json!({"action":"open","mode":"L","host":3000,"local":null})),
            Ok(Action::Open {
                mode: Mode::L,
                host: 3000,
                local: None
            })
        ));
        for bad in [
            json!({"action":"open","mode":"D","host":3000}),
            json!({"action":"open","mode":"L","host":65536}),
            json!({"action":"open","mode":"L","host":"3000:other"}),
            json!({"action":"open","mode":"R"}),
            json!({"action":"run"}),
        ] {
            assert!(parse(bad.clone()).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_window_limits_and_deduplicates_its_ports() {
        let ports = Ports::default();
        let add = |id, route| {
            ports.0.lock().unwrap().push(Entry {
                id,
                route,
                link: None,
                note: String::new(),
            })
        };
        add(0, route(Mode::L, 3000, 3001));
        assert!(ports.admit(route(Mode::L, 4000, 3001)).is_err());
        assert!(ports.admit(route(Mode::R, 3001, 3001)).is_ok());
        for id in 1..LIMIT as u16 {
            add(id.into(), route(Mode::R, 9000 + id, 7000));
        }
        assert!(ports.admit(route(Mode::L, 5000, 5000)).is_err());
        ports.restore(3, Err("Busy".into()));
        assert_eq!(ports.list()[3]["note"], "Busy");
        ports.pause();
        assert_eq!(ports.list()[3]["note"], "");
        assert_eq!(ports.waiting().len(), LIMIT);
    }

    #[test]
    fn free_ports_skip_busy_and_privileged_numbers() {
        let busy = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = busy.local_addr().unwrap().port();
        assert!(available(port).unwrap_err().contains("in use"));
        assert_ne!(choose(port, |_| false).unwrap(), port);
        assert!(choose(80, |_| false).unwrap() >= 8080);
        assert!(choose(80, |p| p < 8090).unwrap() >= 8090);
        assert!(choose(80, |_| true).is_err());
    }

    #[test]
    fn only_the_exact_marker_opens_a_port() {
        assert!(ready(&mut "Welcome\nFEF1\n".as_bytes()));
        for text in ["", "FEF1 extra\n", "Welcome\n", &"x".repeat(9000)] {
            assert!(!ready(&mut text.as_bytes()), "{text:.20}");
        }
        let late = "x".repeat(5000) + "\nFEF1\n";
        assert!(!ready(&mut late.as_bytes()));
    }

    #[test]
    fn diagnostics_become_fixed_messages() {
        let stopped = std::cell::Cell::new(0);
        let read = |text: &str| diagnose(text.as_bytes(), || stopped.set(stopped.get() + 1));
        assert_eq!(
            read("channel 2: open failed: connect failed: Connection refused\n"),
            CLOSED
        );
        assert_eq!(stopped.get(), 0);
        assert_eq!(
            read("channel 2: open failed: administratively prohibited: open failed\n"),
            BLOCKED
        );
        assert_eq!(stopped.get(), 1);
        for (text, part) in [
            ("Error: remote port forwarding failed for listen port 80\n", "The host could not"),
            ("bind [127.0.0.1]:80: x\nchannel_setup_fwd_listener_tcpip: cannot listen to port: 80\n", "Another program"),
        ] {
            assert!(read(text).starts_with(part));
        }
        assert_eq!(read(&"x".repeat(20_000)), CLOSED);
    }

    #[cfg(unix)]
    #[test]
    fn removing_a_port_stops_its_connection() {
        use std::process::{Command, Stdio};
        let start = || {
            let mut child = Command::new("/bin/cat")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .spawn()
                .unwrap();
            Link {
                _input: child.stdin.take().unwrap(),
                _output: child.stdout.take().unwrap(),
                child: Arc::new(Mutex::new(child)),
                ended: Default::default(),
            }
        };
        let ports = Ports::default();
        for id in [1, 2] {
            ports.0.lock().unwrap().push(Entry {
                id,
                route: route(Mode::L, 3000 + id as u16, 3000 + id as u16),
                link: Some(start()),
                note: String::new(),
            });
        }
        let children: Vec<_> = ports
            .0
            .lock()
            .unwrap()
            .iter()
            .map(|e| e.link.as_ref().unwrap().child.clone())
            .collect();
        assert!(!ports.settle());
        ports.0.lock().unwrap()[0]
            .link
            .as_ref()
            .unwrap()
            .ended
            .set(BLOCKED)
            .unwrap();
        assert!(ports.settle());
        assert_eq!(ports.list()[0]["note"], BLOCKED);
        assert_eq!(ports.list()[1]["open"], true);
        ports.clear();
        for child in children {
            assert!(!child.lock().unwrap().wait().unwrap().success());
        }
    }
}
