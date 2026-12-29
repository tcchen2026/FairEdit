//! Native SSH workspace for the single iPad scene.
#[path = "../../../src-tauri/src/backend.rs"]
mod backend;
#[path = "../../../src-tauri/src/payload.rs"]
mod payload;
#[path = "../../../src-tauri/src/protocol.rs"]
mod protocol;
#[path = "../../../src-tauri/src/remote.rs"]
mod remote;
#[path = "../../../src-tauri/src/service.rs"]
mod service;
#[path = "../../../src-tauri/src/settings.rs"]
mod settings;
mod ssh;
mod workspace;

use serde_json::{json, Value};
use ssh::{Account, Login, Target};
use std::{
    ffi::{c_char, CStr, CString},
    sync::{Arc, Mutex, OnceLock},
};
use tokio::runtime::Runtime;
use workspace::Workspace;
use zeroize::Zeroizing;

static RUNTIME: OnceLock<Runtime> = OnceLock::new();
static CURRENT: Mutex<Option<Arc<Workspace>>> = Mutex::new(None);

type Callback = extern "C" fn(u64, u64, *const c_char) -> bool;

#[derive(Clone, Copy)]
struct Sink {
    scene: u64,
    callback: Callback,
}

impl Sink {
    fn send(self, tag: u64, message: Value) -> bool {
        // Serialized JSON escapes any embedded NUL.
        let data = CString::new(message.to_string()).unwrap();
        (self.callback)(self.scene, tag, data.as_ptr())
    }

    fn channel(self, id: u64) -> Channel<Value> {
        Channel::new(move |message: Value| {
            let tag = if message["event"] == "disconnected" {
                2
            } else {
                0
            };
            self.send(tag, json!({"channel":id,"message":message}))
                .then_some(())
                .ok_or(())
        })
    }
}

// The same RPC reader, validation and per-stream flow control serve both shells.
struct Channel<T>(Box<dyn Fn(T) -> Result<(), ()> + Send + Sync>);

impl<T> Channel<T> {
    fn new(f: impl Fn(T) -> Result<(), ()> + Send + Sync + 'static) -> Self {
        Self(Box::new(f))
    }
    fn send(&self, value: T) -> Result<(), ()> {
        (self.0)(value)
    }
}

fn current(scene: u64) -> Option<Arc<Workspace>> {
    CURRENT
        .lock()
        .unwrap()
        .as_ref()
        .filter(|w| w.sink.scene == scene)
        .cloned()
}

unsafe fn copy_text(input: *const c_char, limit: usize) -> Option<String> {
    if input.is_null() {
        return None;
    }
    let bytes = CStr::from_ptr(input).to_bytes();
    if bytes.len() > limit {
        return None;
    }
    std::str::from_utf8(bytes).ok().map(str::to_owned)
}

/// # Safety
/// All nonnull strings must be NUL-terminated UTF-8. The device key, if
/// present, points to 32 readable bytes. Callback is a static Swift function.
#[no_mangle]
pub unsafe extern "C" fn fe_open(
    scene: u64,
    address: *const c_char,
    port: u16,
    user: *const c_char,
    password: *const c_char,
    device_seed: *const u8,
    fingerprint: *const c_char,
    install: bool,
    callback: Callback,
) -> bool {
    let Some(address) = copy_text(address, 253) else {
        return false;
    };
    let Some(user) = copy_text(user, 128) else {
        return false;
    };
    let login = if !device_seed.is_null() && password.is_null() {
        Login::device(&*device_seed.cast::<[u8; 32]>())
    } else if device_seed.is_null() {
        let Some(value) = copy_text(password, 4096).filter(|s| !s.is_empty()) else {
            return false;
        };
        Login::Password(Zeroizing::new(value))
    } else {
        return false;
    };
    let fingerprint = if fingerprint.is_null() {
        None
    } else {
        let Some(value) = copy_text(fingerprint, 128).filter(|s| s.starts_with("SHA256:")) else {
            return false;
        };
        Some(value)
    };
    let sink = Sink { scene, callback };
    let Some(target) = Target::new(
        Account {
            address,
            port,
            user,
            login,
            install,
            fingerprint,
        },
        sink,
    ) else {
        return false;
    };
    if RUNTIME.get().is_none() {
        let Ok(runtime) = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
        else {
            return false;
        };
        let _ = RUNTIME.set(runtime);
    }
    let mut current = CURRENT.lock().unwrap();
    if current.is_some() {
        return false;
    }
    *current = Some(Arc::new(Workspace::new(sink, target)));
    true
}

/// # Safety
/// Input points to a NUL-terminated JSON string for the duration of this call.
#[no_mangle]
pub unsafe extern "C" fn fe_request(scene: u64, tag: u64, input: *const c_char) -> bool {
    if tag < 3 {
        return false;
    }
    let Some(window) = current(scene) else {
        return false;
    };
    let Some(text) = copy_text(input, 17 << 20) else {
        return false;
    };
    RUNTIME.get().unwrap().spawn(async move {
        let reply = match window.dispatch(text.as_bytes()).await {
            Ok(data) => json!({"ok":data}),
            Err(error) => json!({"error":error}),
        };
        window.sink.send(tag, reply);
    });
    true
}

#[no_mangle]
pub extern "C" fn fe_confirm(scene: u64, challenge: u64, accept: bool) {
    if let Some(window) = current(scene) {
        window.remote.target.confirm(challenge, accept);
    }
}

#[no_mangle]
pub extern "C" fn fe_background(scene: u64, background: bool) {
    if let Some(window) = current(scene) {
        window.background(background);
    }
}

#[no_mangle]
pub extern "C" fn fe_close(scene: u64) {
    if let Some(window) = CURRENT.lock().unwrap().take_if(|w| w.sink.scene == scene) {
        window.background(true);
    }
}
