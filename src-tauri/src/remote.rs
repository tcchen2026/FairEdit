//! The native client owns the endpoint and the reconnect ticket for its lifetime.
//! Keep both independent of the content displayed by the remote WebView.
#[cfg(target_os = "ios")]
use crate::Channel;
use crate::{
    backend::{Backend, Reply},
    protocol,
    service::{release_day, Cancellation, Update, VERSION},
    ssh::Target,
};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
#[cfg(not(target_os = "ios"))]
use tauri::{async_runtime::spawn_blocking, ipc::Channel};
#[cfg(target_os = "ios")]
use tokio::task::spawn_blocking;

const RETENTION: u64 = 28_800;

#[derive(serde::Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
struct TerminalView {
    id: u32,
    panel: bool,
}

#[derive(Clone, serde::Deserialize)]
pub(crate) struct SessionChoice {
    pub id: String,
    pub root: String,
    pub only: String,
    generation: u64,
}

impl SessionChoice {
    pub fn path(&self) -> String {
        if self.only.is_empty() {
            self.root.clone()
        } else {
            format!("{}/{}", self.root.trim_end_matches('/'), self.only)
        }
    }
}

#[derive(serde::Deserialize)]
pub(crate) struct Attachment {
    protocol: u32,
    #[serde(rename = "serverVersion")]
    server_version: String,
    #[serde(skip)]
    server_newer: bool,
    #[serde(rename = "sessionID")]
    pub(crate) id: String,
    ticket: String,
    generation: u64,
    retention: u64,
    name: String,
    root: String,
    only: String,
    #[serde(default)]
    terminals: Vec<TerminalView>,
}

impl Attachment {
    fn parse(message: Value, previous: Option<&Self>, resume: bool) -> Result<Self, String> {
        let mut info: Self =
            serde_json::from_value(message).map_err(|_| "Invalid SSH session response.")?;
        info.server_newer = release_day(&info.server_version)? > release_day(VERSION)?;
        let panels = info.terminals.iter().filter(|t| t.panel).count();
        if panels > 1
            || info.terminals.len() - panels > 5
            || info.terminals.iter().any(|t| t.id == 0)
            || !info
                .terminals
                .windows(2)
                .all(|pair| pair[0].id < pair[1].id)
        {
            return Err("Invalid terminal list.".into());
        }
        if info.protocol != 1
            || !crate::protocol::valid_retention(info.retention)
            || (!resume && info.retention != RETENTION)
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
            "terminals":self.terminals,
            "clientVersion":VERSION,"serverVersion":self.server_version,"serverNewer":self.server_newer})
    }
}

#[derive(serde::Deserialize)]
pub struct Selection {
    pub path: String,
    pub picker: Option<u64>,
    pub file: bool,
    pub focus: Option<String>,
    pub session: Option<u64>,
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
    pub selected: Option<SessionChoice>,
    choices: Mutex<(u64, Vec<SessionChoice>)>,
    updating: tokio::sync::Mutex<()>,
}

impl Remote {
    pub fn new(target: Target, expected_file: Option<bool>) -> Self {
        Self {
            target,
            expected_file,
            selected: None,
            choices: Default::default(),
            updating: Default::default(),
            picker: Default::default(),
        }
    }

    // Give the WebView short-lived row numbers, never a socket name or a
    // reconnect ticket. An old row cannot select an entry after a refresh.
    pub async fn sessions(
        &self,
        backend: &Backend,
        current: Option<&Attachment>,
    ) -> Result<Value, String> {
        let reply = backend.call("sessions", json!({"protocol":1})).await?;
        self.session_rows(reply, current)
    }

    fn session_rows(
        &self,
        mut reply: Value,
        current: Option<&Attachment>,
    ) -> Result<Value, String> {
        let entries = reply["sessions"]
            .as_array_mut()
            .ok_or("Invalid session list.")?;
        let mut choices = self.choices.lock().unwrap();
        choices.0 += 64;
        choices.1.clear();
        for (index, item) in entries.iter_mut().enumerate() {
            let session: SessionChoice =
                serde_json::from_value(item.clone()).map_err(|_| "Invalid session.")?;
            item["current"] = json!(current.is_some_and(|c| c.id == session.id));
            item["key"] = json!(choices.0 + index as u64);
            item.as_object_mut().unwrap().remove("id");
            item.as_object_mut().unwrap().remove("generation");
            choices.1.push(session);
        }
        Ok(reply)
    }

    pub fn choice(&self, key: u64) -> Result<SessionChoice, String> {
        let (base, items) = &*self.choices.lock().unwrap();
        key.checked_sub(*base)
            .filter(|i| *i < 64)
            .and_then(|i| items.get(i as usize))
            .cloned()
            .ok_or_else(|| "Refresh Active Sessions and choose the session again.".into())
    }

    pub fn cancel_picker(&self) {
        *self.picker.lock().unwrap() = Picker::default();
    }

    pub async fn control(&self, backend: &Backend, op: &str, args: &Value) -> Reply {
        match op {
            "updateRemoteService" if !backend.closed() => {
                self.update_service().await.map(Value::Bool)
            }
            "setRetention" => {
                let seconds = &args["retention"];
                if !seconds.as_u64().is_some_and(protocol::valid_retention) {
                    return Err("Unsupported session retention.".into());
                }
                let result = backend.call(op, json!({"retention": seconds})).await?;
                if &result != seconds {
                    return Err("The server did not confirm the selected duration.".into());
                }
                Ok(result)
            }
            "endSession" | "detach" => {
                let reply = backend.call(op, json!({})).await;
                backend.stop();
                reply
            }
            _ => Err("Unavailable workspace operation.".into()),
        }
    }

    pub async fn update_service(&self) -> Result<bool, String> {
        let _guard = self
            .updating
            .try_lock()
            .map_err(|_| "Remote service update already in progress.")?;
        let target = self.target.clone();
        spawn_blocking(move || target.ensure_service(Update::Manual, &Cancellation::default()))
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

    pub fn browser(&self, id: u64) -> Result<Arc<Backend>, String> {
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
            let child = spawn_blocking(move || target.connect(false, &worker))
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
        selected: Option<&SessionChoice>,
    ) -> Result<(Arc<Backend>, Value, Attachment), String> {
        let changing = mode == "choose";
        let reclaim = mode == "reclaim";
        if reclaim && previous.is_none() {
            return Err("No session to reconnect.".into());
        }
        let resume = match mode {
            "startup" | "reconnect" | "reclaim" => previous.is_some(),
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
            let attaching = resume || selected.is_some();
            let child = spawn_blocking(move || target.connect(attaching, &Cancellation::default()))
                .await
                .map_err(|_| "Could not start SSH.")??;
            Backend::new(child, events, true)
        };
        let args = if let Some(s) = selected {
            if path != s.path() || expected_file != Some(!s.only.is_empty()) {
                return Err("Session selection changed.".into());
            }
            json!({"protocol":1,"sessionID":s.id,"kind":"switch","generation":s.generation})
        } else if let Some(s) = previous.filter(|_| resume) {
            if reclaim {
                json!({"protocol":1,"sessionID":s.id,"kind":"switch"})
            } else {
                json!({"protocol":1,"sessionID":s.id,"ticket":s.ticket})
            }
        } else {
            let kind = expected_file.map(|is_file| if is_file { "file" } else { "folder" });
            json!({"protocol":1,"path":path,"kind":kind,"retention":RETENTION,"account":true})
        };
        let message = backend.call("attach", args).await?;
        let info = Attachment::parse(
            message,
            previous.filter(|_| !changing && !reclaim),
            resume || selected.is_some(),
        )?;
        if let Some(s) = selected {
            if info.id != s.id
                || info.root != s.root
                || info.only != s.only
                || info.generation != s.generation + 1
            {
                return Err("The selected session changed.".into());
            }
        }
        if let Some(old) = previous.filter(|_| reclaim) {
            if old.id != info.id
                || old.root != info.root
                || old.only != info.only
                || old.name != info.name
                || old.generation >= info.generation
                || old.ticket == info.ticket
            {
                return Err("SSH workspace changed during reconnect.".into());
            }
        }
        if expected_file.is_some_and(|file| file == info.only.is_empty()) {
            if selected.is_none() && !resume {
                let _ = backend.call("endSession", json!({})).await;
            }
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

#[cfg(all(test, not(target_os = "ios")))]
mod tests {
    use super::*;
    #[test]
    fn matching_versions_do_not_prompt_for_an_upgrade() {
        let msg = json!({"protocol":1,"serverVersion":VERSION,"serverNewer":true,
            "sessionID":"a".repeat(32),"ticket":"b".repeat(52),
            "generation":1,"retention":28800,"name":"doc","root":"/tmp/doc","only":""});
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
    fn selection_keys_are_scoped_to_the_latest_list_in_one_window() {
        let view = || Remote::new(Target::new("test".into(), "".into(), false).unwrap(), None);
        let remote = view();
        let row = json!({"id":"a".repeat(32),"root":"/src","only":"doc","generation":3,
            "remaining":58,"terminals":0});
        let page = json!({"sessions":[row],"partial":false});
        let public = remote.session_rows(page.clone(), None).unwrap();
        let first = &public["sessions"][0];
        assert!(first.get("id").is_none() && first.get("generation").is_none());
        let key = first["key"].as_u64().unwrap();
        assert_eq!(remote.choice(key).unwrap().path(), "/src/doc");
        assert!(view().choice(key).is_err());
        let _ = remote.session_rows(page, None).unwrap();
        assert!(remote.choice(key).is_err());
    }

    #[test]
    fn restored_terminal_ids_are_ordered_and_have_one_panel_at_most() {
        let mut msg = json!({"protocol":1,"serverVersion":VERSION,"sessionID":"a".repeat(32),"ticket":"b".repeat(52),
            "generation":3,"retention":28800,"name":"src","root":"/src","only":"",
            "terminals":[{"id":2,"panel":false},{"id":7,"panel":true}]});
        let owner = Attachment::parse(msg.clone(), None, true).unwrap();
        assert_eq!(owner.public("test", 1, true)["terminals"], msg["terminals"]);
        for invalid in [
            json!([{"id":0,"panel":false}]),
            json!([{"id":2,"panel":true},{"id":2,"panel":false}]),
            json!([{"id":1,"panel":true},{"id":2,"panel":true}]),
            json!([{"id":3,"panel":true,"text":"unexpected"}]),
            json!((1..=6)
                .map(|id| json!({"id":id,"panel":false}))
                .collect::<Vec<_>>()),
        ] {
            msg["terminals"] = invalid;
            assert!(Attachment::parse(msg.clone(), None, true).is_err());
        }
    }

    #[test]
    fn ticket_is_not_exposed_to_the_webview() {
        let mut msg = json!({"protocol":1,"serverVersion":"v2026.12.21-123456","sessionID":"a".repeat(32),"ticket":"b".repeat(52),
            "generation":1,"retention":28800,"name":"doc","root":"/tmp/doc","only":""});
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
            let valid = matches!(seconds, 1_800 | 28_800 | 604_800);
            assert_eq!(
                Attachment::parse(msg.clone(), Some(&old), true).is_ok(),
                valid
            );
            assert_eq!(
                Attachment::parse(msg.clone(), None, false).is_ok(),
                seconds == 28_800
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
