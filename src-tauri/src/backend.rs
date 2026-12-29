//! Length-prefixed RPC over local pipes or an SSH channel.
use crate::protocol;
#[cfg(target_os = "ios")]
use crate::{ssh::Bridge as Child, Channel};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{Read, Write},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc, Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
#[cfg(not(target_os = "ios"))]
use std::{
    path::PathBuf,
    process::{Child, Stdio},
};
#[cfg(not(target_os = "ios"))]
use tauri::{async_runtime::spawn, ipc::Channel};
#[cfg(target_os = "ios")]
use tokio::spawn;
use tokio::sync::oneshot;

const FRAME_LIMIT: usize = 16 << 20;
static NEXT: AtomicU64 = AtomicU64::new(1);
pub type Reply = Result<Value, String>;
struct Call {
    op: String,
    tx: oneshot::Sender<Reply>,
}
type Pending = Arc<Mutex<HashMap<u64, Call>>>;

fn interrupted(op: &str, reason: &str) -> String {
    match op {
        "save" => "Save outcome unknown. Check the file on disk.",
        "saveSettings" => "Settings save interrupted. Reopen Settings before retrying.",
        "uploadFinish" => "Upload outcome unknown. Refresh the remote folder before retrying.",
        "create" | "mkdir" => "Creation outcome unknown. Refresh the folder.",
        "rename" | "delete" => "File operation interrupted. Refresh the folder before retrying.",
        _ => reason,
    }
    .into()
}

pub struct Backend {
    pub generation: u64,
    remote: bool,
    requests: mpsc::SyncSender<Vec<u8>>,
    pending: Pending,
    streams: Arc<Mutex<protocol::Streams>>,
    closed: Arc<AtomicBool>,
    child: Arc<Mutex<Child>>,
    events: Arc<Mutex<Channel<Value>>>,
}

impl Backend {
    #[cfg(not(target_os = "ios"))]
    pub fn local(path: PathBuf, events: Channel<Value>) -> Result<Arc<Self>, String> {
        let mut executable = std::env::current_exe().map_err(|e| e.to_string())?;
        executable.set_file_name("faird");
        executable.set_extension(std::env::consts::EXE_EXTENSION);
        let child = crate::background_command(executable)
            .arg("--stdio")
            .arg(path)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .map_err(|e| format!("Could not start faird: {e}"))?;
        Ok(Self::new(child, events, false))
    }

    pub fn new(mut child: Child, events: Channel<Value>, remote: bool) -> Arc<Self> {
        let mut stdin = child.stdin.take().unwrap();
        let mut stdout = child.stdout.take().unwrap();
        let (requests, reader) = mpsc::sync_channel::<Vec<u8>>(48);
        let pending: Pending = Default::default();
        let streams = Arc::new(Mutex::new(protocol::Streams::default()));
        let closed = Arc::new(AtomicBool::new(false));
        let child = Arc::new(Mutex::new(child));
        let events = Arc::new(Mutex::new(events));
        let backend = Arc::new(Self {
            events: events.clone(),
            generation: NEXT.fetch_add(1, Ordering::Relaxed),
            remote,
            requests,
            pending: pending.clone(),
            streams: streams.clone(),
            closed: closed.clone(),
            child: child.clone(),
        });
        thread::spawn(move || {
            for buf in reader {
                if stdin
                    .write_all(&(buf.len() as u32).to_be_bytes())
                    .and_then(|_| stdin.write_all(&buf))
                    .is_err()
                {
                    break;
                }
            }
        });
        thread::spawn(move || {
            let mut header = [0; 4];
            let (mut since, mut frames, mut total) = (Instant::now(), 0, 0);
            let mut reason = "Connection closed";
            while stdout.read_exact(&mut header).is_ok() {
                let n = u32::from_be_bytes(header) as usize;
                if n == 0 || n > (if remote { 8 << 20 } else { FRAME_LIMIT }) {
                    reason = "Invalid workspace frame length";
                    break;
                }
                if remote {
                    if since.elapsed() >= Duration::from_secs(1) {
                        since = Instant::now();
                        frames = 0;
                        total = 0;
                    }
                    frames += 1;
                    total += n;
                    if frames > 4096 || total > 64 << 20 {
                        reason = "Remote output exceeded the connection limit";
                        break;
                    }
                }
                let mut buf = vec![0; n];
                if stdout.read_exact(&mut buf).is_err() {
                    break;
                }
                if remote && !protocol::bounded_json(&buf) {
                    reason = "Remote message exceeded the complexity limit";
                    break;
                }
                let Ok(mut packet) = serde_json::from_slice::<Value>(&buf) else {
                    reason = "Invalid workspace message";
                    break;
                };
                let Some(id) = packet["id"].as_u64() else {
                    break;
                };
                if id == 0 {
                    let Some(name) = packet["event"].as_str() else {
                        break;
                    };
                    if remote && name == "sessionMoved" && n <= 128 && packet["data"] == true {
                        reason = "Session moved to another device.";
                        break;
                    }
                    if remote && !protocol::event(name, &packet["data"], n) {
                        reason = "Invalid remote workspace event";
                        break;
                    }
                    if remote && !streams.lock().unwrap().accept(name, &packet["data"]) {
                        continue;
                    }
                    // Never forward a remote packet as a native control event.
                    let message = json!({"event":name,"data":packet["data"]});
                    if events.lock().unwrap().send(message).is_err() {
                        break;
                    }
                    continue;
                }
                // Requests can time out before their reply arrives.
                let Some(Call { op, tx }) = pending.lock().unwrap().remove(&id) else {
                    continue;
                };
                let reply = if let Some(message) = packet["error"].as_str() {
                    Err(message.chars().take(2048).collect())
                } else if op == "previewImage" {
                    protocol::preview(&packet["data"])
                        .ok_or_else(|| "Invalid image preview data.".into())
                } else if remote && !protocol::reply(&op, &packet["data"], n) {
                    reason = "Invalid remote workspace reply";
                    let _ = tx.send(Err(interrupted(&op, reason)));
                    break;
                } else {
                    Ok(packet["data"].take())
                };
                if remote
                    && matches!(op.as_str(), "termStart" | "termResume")
                    && !streams.lock().unwrap().terminal_reply(reply.as_ref().ok())
                {
                    reason = "Invalid remote terminal subscription";
                    let _ = tx.send(Err(reason.into()));
                    break;
                }
                let _ = tx.send(reply);
            }
            closed.store(true, Ordering::Release);
            for (_, Call { op, tx }) in pending.lock().unwrap().drain() {
                let _ = tx.send(Err(interrupted(&op, reason)));
            }
            if remote {
                let _ = events
                    .lock()
                    .unwrap()
                    .send(json!({"event":"disconnected","data":reason}));
            }
            drop(stdout);
            let mut process = child.lock().unwrap();
            if remote {
                let _ = process.kill();
            }
            let _ = process.wait();
        });
        backend
    }

    // Before attachment a picker discards unsolicited events. Only a
    // successful handoff can install the workspace's WebView channel.
    pub fn route(&self, events: Channel<Value>) {
        *self.events.lock().unwrap() = events;
    }

    pub fn closed(&self) -> bool {
        self.closed.load(Ordering::Acquire)
    }

    pub fn stop(&self) {
        if !self.closed.swap(true, Ordering::AcqRel) {
            let _ = self.child.lock().unwrap().kill();
        }
    }

    pub fn monitor(self: &Arc<Self>) {
        let weak = Arc::downgrade(self);
        spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(12)).await;
                let Some(backend) = weak.upgrade() else {
                    break;
                };
                if backend.closed() {
                    break;
                }
                if backend.call("ping", json!({})).await.is_err() {
                    backend.stop();
                    break;
                }
            }
        });
    }

    pub async fn call(&self, op: &str, args: Value) -> Reply {
        let id = NEXT.fetch_add(1, Ordering::Relaxed);
        let frame = serde_json::to_vec(&json!({"id":id,"op":op,"args":args})).unwrap();
        if frame.len() > FRAME_LIMIT {
            return Err("Request too large".into());
        }
        let (tx, rx) = oneshot::channel();
        {
            let mut pending = self.pending.lock().unwrap();
            if self.closed() {
                return Err("Workspace disconnected".into());
            }
            if pending.len() >= 64 {
                return Err("Workspace busy".into());
            }
            let mut streams = self.streams.lock().unwrap();
            if streams.superseded_search(op, &args) {
                return Ok(Value::Null);
            }
            pending.insert(id, Call { op: op.into(), tx });
            if self.requests.try_send(frame).is_err() {
                pending.remove(&id);
                return Err("Workspace is busy or closed".into());
            }
            if self.remote {
                streams.request(op, &args);
            }
        }
        if let Ok(Ok(result)) = tokio::time::timeout(Duration::from_secs(15), rx).await {
            return result;
        }
        if self.pending.lock().unwrap().remove(&id).is_some()
            && self.remote
            && matches!(op, "termStart" | "termResume")
        {
            self.streams.lock().unwrap().terminal_reply(None);
        }
        Err(interrupted(op, "Workspace timeout"))
    }
}

impl Drop for Backend {
    fn drop(&mut self) {
        // EOF is sufficient for a local sidecar. The remote daemon owns its PTY
        // independently of this SSH transport.
        if self.remote {
            self.stop();
        }
    }
}
