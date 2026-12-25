//! The desktop owns the endpoint and the reconnect ticket for its lifetime.
//! Keep both independent of the content displayed by the remote WebView.
use crate::{
    backend::Backend,
    ssh::{release_day, Cancellation, Target, Update, VERSION},
};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use tauri::ipc::Channel;

// Every new session asks for four hours. A server that predates the request
// ignores it and answers with 30 minutes.
const RETENTION: u64 = 14_400;
const EARLIER_RETENTION: u64 = 1_800;

#[derive(serde::Deserialize)]
pub(crate) struct Attachment {
    protocol: u32,
    #[serde(rename = "serverVersion")]
    server_version: String,
    #[serde(skip)]
    server_newer: bool,
    #[serde(rename = "sessionID")]
    id: String,
    ticket: String,
    generation: u64,
    retention: u64,
    name: String,
    root: String,
    only: String,
}

impl Attachment {
    fn parse(message: Value, previous: Option<&Self>, resume: bool) -> Result<Self, String> {
        let mut info: Self =
            serde_json::from_value(message).map_err(|_| "Invalid SSH session response.")?;
        info.server_newer = release_day(&info.server_version)? > release_day(VERSION)?;
        if info.protocol != 1
            || !crate::protocol::valid_retention(info.retention)
            || (!resume && !matches!(info.retention, RETENTION | EARLIER_RETENTION))
            || info.generation == 0
            || info.id.len() != 32
            || !info.id.bytes().all(|b| b.is_ascii_hexdigit())
            || !(32..=128).contains(&info.ticket.len())
            || !info.ticket.bytes().all(|b| b.is_ascii_alphanumeric())
            || !info.root.starts_with('/')
            || info.root.len() > 4096
            || info.root.contains('\0')
            || info.name.len() > 255
            || info.only.len() > 255
            || info.only.contains(['/', '\0'])
            || matches!(info.only.as_str(), "." | "..")
        {
            return Err("Invalid SSH session metadata.".into());
        }
        if let Some(old) = previous {
            if old.root != info.root
                || old.only != info.only
                || old.name != info.name
                || (resume
                    && (old.id != info.id
                        || old.ticket != info.ticket
                        || old.generation >= info.generation))
            {
                return Err("SSH workspace changed during reconnect.".into());
            }
        }
        Ok(info)
    }

    fn public(&self, host: &str, generation: u64, resumed: bool) -> Value {
        json!({"root":self.root,"name":self.name,"only":self.only,"session":generation,
            "remote":host,"resumed":resumed,"retention":self.retention,
            "clientVersion":VERSION,"serverVersion":self.server_version,"serverNewer":self.server_newer})
    }
}

#[derive(serde::Deserialize)]
pub struct Selection {
    pub path: String,
    pub picker: Option<u64>,
    pub file: bool,
    pub focus: Option<String>,
}

#[derive(Default)]
struct Picker {
    id: u64,
    backend: Option<Arc<Backend>>,
    cancel: Cancellation,
}

impl Drop for Picker {
    fn drop(&mut self) {
        self.cancel.cancel();
        if let Some(backend) = &self.backend {
            backend.stop();
        }
    }
}

pub struct Remote {
    picker: Mutex<Picker>,
    pub target: Target,
    pub expected_file: Option<bool>,
    updating: tokio::sync::Mutex<()>,
}

impl Remote {
    pub fn new(target: Target, expected_file: Option<bool>) -> Self {
        Self {
            target,
            expected_file,
            updating: Default::default(),
            picker: Default::default(),
        }
    }

    pub fn cancel_picker(&self) {
        *self.picker.lock().unwrap() = Picker::default();
    }

    pub async fn update_service(&self) -> Result<bool, String> {
        let _guard = self
            .updating
            .try_lock()
            .map_err(|_| "Remote service update already in progress.")?;
        let target = self.target.clone();
        tauri::async_runtime::spawn_blocking(move || {
            target.ensure_service(Update::Manual, &Cancellation::default())
        })
        .await
        .map_err(|_| "Could not update the remote service.")?
    }

    // The host page borrows the picker transport. No workspace or terminal
    // exists until the user explicitly selects a file or folder.
    pub async fn home(&self, id: u64, events: Channel<Value>) -> Result<Value, String> {
        self.browse(id, "start", Value::Null).await?;
        let backend = self.browser(id)?;
        backend.route(events);
        let page = backend
            .call("browse", json!({"protocol":1,"path":"~","homeOnly":true}))
            .await?;
        self.browser(id)?;
        Ok(page["dir"].clone())
    }

    fn browser(&self, id: u64) -> Result<Arc<Backend>, String> {
        let picker = self.picker.lock().unwrap();
        picker
            .backend
            .clone()
            .filter(|b| picker.id == id && !b.closed())
            .ok_or_else(|| "Picker closed.".into())
    }

    // A picker is a separate, disposable transport until the user accepts
    // it. Canceling it cannot disconnect an already open workspace.
    pub async fn browse(&self, id: u64, action: &str, args: Value) -> Result<Value, String> {
        if id == 0 {
            return Err("Invalid picker.".into());
        }
        if action == "close" {
            let mut picker = self.picker.lock().unwrap();
            if picker.id == id {
                *picker = Picker::default();
            }
            return Ok(Value::Null);
        }
        if action == "start" {
            let cancel = Cancellation::default();
            *self.picker.lock().unwrap() = Picker {
                id,
                backend: None,
                cancel: cancel.clone(),
            };
            let target = self.target.clone();
            let worker = cancel.clone();
            let child =
                tauri::async_runtime::spawn_blocking(move || target.connect(false, &worker))
                    .await
                    .map_err(|_| "Could not start SSH.")??;
            let backend = Backend::new(child, Channel::new(|_| Ok(())), true);
            let mut picker = self.picker.lock().unwrap();
            if picker.id != id || cancel.check().is_err() {
                return Err("Picker closed.".into());
            }
            picker.backend = Some(backend);
            return Ok(Value::Null);
        }
        if action != "list" {
            return Err("Invalid picker action.".into());
        }
        let backend = self.browser(id)?;
        let path = args["path"].as_str().ok_or("Missing remote path.")?;
        let query = args["query"].as_str().unwrap_or("");
        let cursor = args["cursor"].as_str().unwrap_or("");
        if path.len() > 4096
            || path.chars().any(char::is_control)
            || query.len() > 255
            || cursor.len() > 64
        {
            return Err("Invalid remote path or prefix.".into());
        }
        let hidden = args["hidden"].as_bool().unwrap_or(false);
        let args = json!({"protocol":1,"path":path,"query":query,"cursor":cursor,"hidden":hidden});
        let result = backend.call("browse", args).await;
        if result.is_err() && backend.closed() {
            return Err("Remote browser disconnected. Reopen it or enter a path directly.".into());
        }
        result
    }

    pub async fn connect(
        &self,
        events: Channel<Value>,
        mode: &str,
        choice: Option<Selection>,
        previous: Option<&Attachment>,
    ) -> Result<(Arc<Backend>, Value, Attachment), String> {
        let changing = mode == "choose";
        let resume = match mode {
            "startup" | "reconnect" => previous.is_some(),
            "fresh" | "choose" => false,
            _ => return Err("Local file access is unavailable in an SSH window.".into()),
        };
        let expected_file = if changing {
            choice.as_ref().map(|s| s.file)
        } else if let Some(old) = previous {
            Some(!old.only.is_empty())
        } else {
            self.expected_file
        };
        let mut browser = None;
        let path = if changing {
            let choice = choice.ok_or("Choose a remote path.")?;
            if let Some(id) = choice.picker {
                let mut picker = self.picker.lock().unwrap();
                if picker.id != id || id == 0 {
                    return Err("Picker closed.".into());
                }
                browser = Some(
                    picker
                        .backend
                        .take()
                        .ok_or("Remote browser disconnected.")?,
                );
                *picker = Picker::default();
            }
            choice.path
        } else if let Some(old) = previous {
            if old.only.is_empty() {
                old.root.clone()
            } else {
                format!("{}/{}", old.root.trim_end_matches('/'), old.only)
            }
        } else {
            self.target.path.clone()
        };
        if path.is_empty() || path.len() > 4096 || path.chars().any(char::is_control) {
            return Err("Select a remote folder or file.".into());
        }
        let backend = if let Some(browser) = browser {
            browser.route(events);
            browser
        } else {
            let target = self.target.clone();
            let child = tauri::async_runtime::spawn_blocking(move || {
                target.connect(resume, &Cancellation::default())
            })
            .await
            .map_err(|_| "Could not start SSH.")??;
            Backend::new(child, events, true)
        };
        let args = match previous.filter(|_| resume) {
            Some(s) => json!({"protocol":1,"sessionID":s.id,"ticket":s.ticket}),
            None => {
                let kind = expected_file.map(|is_file| if is_file { "file" } else { "folder" });
                json!({"protocol":1,"path":path,"kind":kind,"retention":RETENTION})
            }
        };
        let message = backend.call("attach", args).await?;
        let info = Attachment::parse(message, previous.filter(|_| !changing), resume)?;
        if expected_file.is_some_and(|file| file == info.only.is_empty()) {
            let _ = backend.call("endSession", json!({})).await;
            return Err("The selected path changed type. Select it again.".into());
        }
        if backend.closed() {
            return Err("Connection closed during SSH startup.".into());
        }
        let data = info.public(&self.target.host, backend.generation, resume);
        // The server's idle timeout also applies while a user is deciding
        // whether to close the old workspace.
        backend.monitor();
        // The current window keeps its original ticket until this candidate
        // owns the folder and the user has agreed to leave the old workspace.
        Ok((backend, data, info))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn matching_versions_do_not_prompt_for_an_upgrade() {
        let msg = json!({"protocol":1,"serverVersion":VERSION,"serverNewer":true,
            "sessionID":"a".repeat(32),"ticket":"b".repeat(52),
            "generation":1,"retention":1800,"name":"doc","root":"/tmp/doc","only":""});
        let info = Attachment::parse(msg, None, false).unwrap();
        assert_eq!(info.public("host", 1, false)["serverNewer"], false);
    }

    #[test]
    fn cancelling_an_old_picker_leaves_its_replacement_alive() {
        let remote = Remote::new(Target::new("test".into(), "".into(), false).unwrap(), None);
        let pending = |id| {
            let cancel = Cancellation::default();
            *remote.picker.lock().unwrap() = Picker {
                id,
                backend: None,
                cancel: cancel.clone(),
            };
            cancel
        };
        let first = pending(1);
        let second = pending(2);
        assert!(first.check().is_err());
        tauri::async_runtime::block_on(async {
            remote.browse(1, "close", Value::Null).await.unwrap();
            assert!(second.check().is_ok());
            remote.browse(2, "close", Value::Null).await.unwrap();
            assert!(second.check().is_err());
        });
    }

    #[test]
    fn ticket_is_not_exposed_to_the_webview() {
        let mut msg = json!({"protocol":1,"serverVersion":"v2026.12.21-123456","sessionID":"a".repeat(32),"ticket":"b".repeat(52),
            "generation":1,"retention":1800,"name":"doc","root":"/tmp/doc","only":""});
        let old = Attachment::parse(msg.clone(), None, false).unwrap();
        let view = old.public("rpi", 8, false);
        assert!(view.get("ticket").is_none() && view.get("sessionID").is_none());
        assert_eq!(view["session"], 8);
        assert!(Attachment::parse(msg.clone(), Some(&old), true).is_err());
        msg["generation"] = json!(3);
        assert!(Attachment::parse(msg.clone(), Some(&old), true).is_ok());
        for seconds in [
            1_800, 14_400, 28_800, 86_400, 604_800, -1, 0, 60, 3_600, 604_801,
        ] {
            msg["retention"] = json!(seconds);
            let valid = matches!(seconds, 1_800 | 14_400 | 28_800 | 86_400 | 604_800);
            assert_eq!(
                Attachment::parse(msg.clone(), Some(&old), true).is_ok(),
                valid
            );
            assert_eq!(
                Attachment::parse(msg.clone(), None, false).is_ok(),
                matches!(seconds, 1_800 | 14_400)
            );
            assert_eq!(
                crate::protocol::reply("setRetention", &msg["retention"], 64),
                valid
            );
        }
        msg["retention"] = json!(1800);
        msg["root"] = json!("/tmp/changed");
        assert!(Attachment::parse(msg, Some(&old), true).is_err());
    }
}
