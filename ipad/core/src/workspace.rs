//! One immutable account and at most one live workspace per iPad window.
use crate::{
    backend::{Backend, Reply},
    protocol,
    remote::{Attachment, Remote, Selection, SessionChoice},
    settings,
    ssh::Target,
    Channel, Sink,
};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

struct Active {
    backend: Arc<Backend>,
    attachment: Attachment,
    info: Value,
}

impl Active {
    // Discarding a newly created, uncommitted workspace can end it. Leaving
    // a real session always keeps its PTYs for the chosen retention period.
    fn retire(&self, discard: bool) {
        if self.backend.closed() {
            return;
        }
        let backend = self.backend.clone();
        backend.route(Channel::new(|_| Ok(())));
        tokio::spawn(async move {
            let op = if discard { "endSession" } else { "detach" };
            let _ = backend.call(op, json!({})).await;
            backend.stop();
        });
    }
}

enum Pending {
    Ready(Active),
    // Switching a live session has a visible effect on another device. Delay
    // that effect until the user has dealt with any unsaved documents.
    Join(Selection, SessionChoice, Channel<Value>),
}

#[derive(Default)]
struct State {
    epoch: u64,
    next: u64,
    background: bool,
    active: Option<Arc<Active>>,
    pending: Option<(u64, Pending)>,
}

impl State {
    fn stage(&mut self, pending: Pending) -> Reply {
        self.next += 1;
        self.pending = Some((self.next, pending));
        Ok(json!({"pending":self.next}))
    }
}

pub struct Workspace {
    pub sink: Sink,
    pub remote: Remote,
    state: Mutex<State>,
    opening: tokio::sync::Mutex<()>,
}

fn integer(value: &Value) -> Result<u64, String> {
    value
        .as_u64()
        .filter(|v| *v > 0 && *v < 1 << 53)
        .ok_or("Invalid request identifier.".into())
}

impl Workspace {
    pub fn new(sink: Sink, target: Target) -> Self {
        Self {
            sink,
            remote: Remote::new(target, None),
            state: Default::default(),
            opening: Default::default(),
        }
    }

    pub fn background(&self, background: bool) {
        let mut state = self.state.lock().unwrap();
        state.background = background;
        self.remote.target.background(background);
        if background {
            state.epoch += 1;
            self.remote.cancel_picker();
            if let Some(active) = &state.active {
                active.backend.stop();
            }
            if let Some((_, Pending::Ready(next))) = state.pending.take() {
                next.backend.stop();
            }
        }
    }

    fn active(&self, data: &Value) -> Result<Arc<Active>, String> {
        let id = integer(&data["session"])?;
        self.state
            .lock()
            .unwrap()
            .active
            .clone()
            .filter(|a| a.backend.generation == id)
            .ok_or("Workspace changed.".into())
    }

    async fn attach(
        &self,
        mode: &str,
        choice: Option<Selection>,
        selected: Option<SessionChoice>,
        events: Channel<Value>,
        previous: Option<&Active>,
    ) -> Result<Active, String> {
        let (backend, info, attachment) = self
            .remote
            .connect(
                events,
                mode,
                choice,
                previous.map(|a| &a.attachment),
                selected.as_ref(),
            )
            .await?;
        Ok(Active {
            backend,
            info,
            attachment,
        })
    }

    fn commit(&self, epoch: u64, next: Active, confirm: bool) -> Reply {
        let mut state = self.state.lock().unwrap();
        if state.epoch != epoch || next.backend.closed() {
            return Err("Connection closed while opening the workspace.".into());
        }
        if confirm {
            return state.stage(Pending::Ready(next));
        }
        let result = next.info.clone();
        if let Some(old) = state.active.replace(Arc::new(next)) {
            old.retire(false);
        }
        Ok(result)
    }

    async fn open(&self, data: &Value, epoch: u64) -> Reply {
        let _lock = self.opening.try_lock().map_err(|_| "Workspace busy.")?;
        let previous = {
            let state = self.state.lock().unwrap();
            if state.pending.is_some() || state.epoch != epoch {
                return Err("A workspace change is already in progress.".into());
            }
            state.active.clone()
        };
        let events = self.sink.channel(integer(&data["events"])?);
        let mode = data["mode"].as_str().ok_or("Missing open mode.")?;
        let changing = mode == "choose";
        let mut choice = None;
        let mut selected = None;
        if changing {
            let item: Selection =
                serde_json::from_value(data["choice"].clone()).map_err(|_| "Invalid selection.")?;
            if item
                .focus
                .as_deref()
                .is_some_and(|p| item.file || !protocol::relative(p))
            {
                return Err("Invalid file selection.".into());
            }
            if let Some(id) = item.session {
                let row = self.remote.choice(id)?;
                if item.focus.is_some()
                    || item.path != row.path()
                    || item.file != !row.only.is_empty()
                    || previous
                        .as_ref()
                        .is_some_and(|old| old.attachment.id == row.id)
                {
                    return Err("Select another session.".into());
                }
                if previous.is_some() {
                    let mut state = self.state.lock().unwrap();
                    if state.epoch != epoch {
                        return Err("Selection expired.".into());
                    }
                    return state.stage(Pending::Join(item, row, events));
                }
                selected = Some(row);
            }
            choice = Some(item);
        } else if !matches!(mode, "fresh" | "reconnect" | "reclaim")
            || !previous.as_ref().is_some_and(|old| old.backend.closed())
        {
            return Err("Select an SSH workspace first.".into());
        }
        let next = self
            .attach(mode, choice, selected, events, previous.as_deref())
            .await?;
        self.commit(epoch, next, changing && previous.is_some())
    }

    async fn finish(&self, data: &Value, epoch: u64) -> Reply {
        let _lock = self.opening.try_lock().map_err(|_| "Workspace busy.")?;
        let number = integer(&data["pending"])?;
        let (_, pending) = self
            .state
            .lock()
            .unwrap()
            .pending
            .take_if(|(id, _)| *id == number)
            .ok_or("Selection expired.")?;
        if data["accept"] != true {
            if let Pending::Ready(next) = pending {
                next.retire(true);
            }
            return Ok(Value::Null);
        }
        let next = match pending {
            Pending::Ready(active) => active,
            Pending::Join(item, row, events) => {
                self.attach("choose", Some(item), Some(row), events, None)
                    .await?
            }
        };
        self.commit(epoch, next, false)
    }

    async fn request(&self, data: &Value) -> Reply {
        let active = self.active(data)?;
        let op = data["op"].as_str().ok_or("Missing operation.")?;
        let args = &data["args"];
        if matches!(op, "rename" | "delete") {
            if !args["path"].as_str().is_some_and(protocol::relative)
                || (op == "rename" && !args["to"].as_str().is_some_and(protocol::relative))
            {
                return Err("Invalid path.".into());
            }
        } else if !protocol::workspace_request(op) {
            return self.remote.control(&active.backend, op, args).await;
        }
        active.backend.call(op, args.clone()).await
    }

    async fn settings(&self, data: &Value) -> Reply {
        let scope = data["scope"].as_str().ok_or("Missing settings scope.")?;
        if scope == "user" && data["change"].is_null() {
            return Ok(json!({"values":{}, "path":"iPad defaults", "readonly":true}));
        }
        let active = self.active(data)?;
        if scope != "remote" && !(scope == "workspace" && active.info["only"] == "") {
            return Err("Settings scope unavailable.".into());
        }
        let change =
            serde_json::from_value(data["change"].clone()).map_err(|_| "Invalid settings.")?;
        let reply = settings::server(&active.backend, scope, change).await?;
        self.active(data)?;
        settings::Settings(Default::default()).layer(true, scope, reply)
    }

    pub async fn dispatch(&self, bytes: &[u8]) -> Reply {
        if !protocol::bounded_json(bytes) {
            return Err("Invalid request.".into());
        }
        let packet: Value = serde_json::from_slice(bytes).map_err(|_| "Invalid request.")?;
        let data = &packet["data"];
        let epoch = {
            let state = self.state.lock().unwrap();
            if state.background {
                return Err("SSH paused in the background.".into());
            }
            state.epoch
        };
        match packet["command"].as_str().unwrap_or("") {
            "connection_info" => Ok(json!({"host": self.remote.target.host, "path":""})),
            "connect_host" => {
                if self.state.lock().unwrap().active.is_some() {
                    return Err("A workspace is already open.".into());
                }
                self.remote
                    .home(
                        integer(&data["picker"])?,
                        self.sink.channel(integer(&data["events"])?),
                    )
                    .await
            }
            "remote_picker" => {
                self.remote
                    .browse(
                        integer(&data["picker"])?,
                        data["action"].as_str().ok_or("Missing picker action.")?,
                        data["args"].clone(),
                    )
                    .await
            }
            "ssh_sessions" if !data["picker"].is_null() => {
                let browser = self.remote.browser(integer(&data["picker"])?)?;
                self.remote.sessions(&browser, None).await
            }
            "ssh_sessions" => {
                let active = self.active(data)?;
                self.remote
                    .sessions(&active.backend, Some(&active.attachment))
                    .await
            }
            "open_workspace" => self.open(data, epoch).await,
            "finish_workspace" => self.finish(data, epoch).await,
            "request" => self.request(data).await,
            "settings" => self.settings(data).await,
            _ => Err("Unavailable iPad operation.".into()),
        }
    }
}
