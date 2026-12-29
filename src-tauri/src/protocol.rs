//! Validate untrusted SSH replies before handing them to the WebView.
//! Local and remote servers share a protocol, never a set of file grants.
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::io::Read;

// Public workspace operations with no native side effects. Connection control,
// settings, renames and deletes use dedicated handlers in both native clients.
pub fn workspace_request(op: &str) -> bool {
    matches!(
        op,
        "list"
            | "release"
            | "watch"
            | "clearSearchCache"
            | "search"
            | "cancelSearch"
            | "open"
            | "read"
            | "stat"
            | "create"
            | "mkdir"
            | "inspectEntry"
            | "save"
            | "findInFile"
            | "git"
            | "gitHistory"
            | "gitCommitFiles"
            | "gitDiff"
            | "previewImage"
            | "termStart"
            | "termResume"
            | "termInput"
            | "termResize"
            | "termAck"
            | "termClose"
            | "ports"
    )
}

const MAX_SAFE: u64 = (1 << 53) - 1;

// Bound allocation overhead before building a tree of serde_json values. A
// short wire message can otherwise describe millions of tiny list elements.
pub fn bounded_json(buf: &[u8]) -> bool {
    let (mut quoted, mut escaped, mut depth, mut items) = (false, false, 0i32, 0);
    for &b in buf {
        if quoted {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                quoted = false;
            }
            continue;
        }
        match b {
            b'"' => quoted = true,
            b'[' | b'{' => {
                items += 1;
                depth += 1;
            }
            b']' | b'}' => depth -= 1,
            b',' => items += 1,
            _ => (),
        }
        if !(0..=10).contains(&depth) || items > 8192 {
            return false;
        }
    }
    depth == 0 && !quoted
}

fn number(v: &Value, max: u64) -> bool {
    v.as_u64().is_some_and(|n| n <= max)
}
fn decimal(v: &Value) -> bool {
    v.as_str()
        .is_some_and(|s| s.len() <= 16 && s.parse::<u64>().is_ok_and(|n| n <= MAX_SAFE))
}
fn text(v: &Value, max: usize) -> bool {
    v.as_str().is_some_and(|s| s.len() <= max)
}
fn file_name(name: &str) -> bool {
    !matches!(name, "" | "." | "..") && name.len() <= 255 && !name.contains(['/', '\0'])
}
pub fn relative(path: &str) -> bool {
    path.len() <= 4608 && path.split('/').all(file_name)
}
fn directory(path: &str) -> bool {
    path == "." || relative(path)
}
fn keys(v: &Value, names: &[&str]) -> bool {
    v.as_object()
        .is_some_and(|m| m.keys().all(|k| names.contains(&k.as_str())))
}
fn bytes(v: &Value, max: usize) -> Option<usize> {
    let s = v.as_str()?;
    if s.len() > max.div_ceil(3) * 4 {
        return None;
    }
    let len = STANDARD.decode(s).ok()?.len();
    (len <= max).then_some(len)
}

fn entry(v: &Value) -> bool {
    keys(v, &["name", "dir", "blocked", "symlink"])
        && v["name"].as_str().is_some_and(file_name)
        && (v["dir"].is_null() || v["dir"].is_boolean())
        && (v["blocked"].is_null() || v["blocked"].is_boolean())
        && (v["symlink"].is_null() || v["symlink"].is_boolean())
        && (v["symlink"] != true || v["blocked"] == true)
        && (v["blocked"] != true || v["dir"] != true)
}

fn document(v: &Value) -> bool {
    if !keys(
        v,
        &[
            "mode",
            "encoding",
            "reason",
            "bom",
            "text",
            "size",
            "version",
            "readonly",
            "readOnlyReason",
            "logHint",
            "ending",
            "image",
        ],
    ) || !decimal(&v["size"])
        || !text(&v["version"], 256)
        || !text(&v["encoding"], 40)
        || !text(&v["reason"], 512)
        || !number(&v["bom"], 4)
        || !v["readonly"].is_boolean()
        || !(v["logHint"].is_null() || (v["mode"] == "viewer" && v["logHint"].is_boolean()))
        || !(v["readOnlyReason"].is_null() || text(&v["readOnlyReason"], 1024))
        || !(v["image"].is_null() || text(&v["image"], 12))
    {
        return false;
    }
    match v["mode"].as_str() {
        Some("editor") => {
            let Some(s) = v["text"].as_str() else {
                return false;
            };
            let mut lines = s.split(['\r', '\n']);
            text(&v["ending"], 16)
                && s.len() <= 1 << 20
                && v["size"]
                    .as_str()
                    .unwrap()
                    .parse::<usize>()
                    .is_ok_and(|n| n <= 256 << 10)
                && lines.clone().take(120_002).count() <= 120_001
                && lines.all(|l| l.len() <= 64 << 10)
        }
        Some("hex" | "viewer") => {
            v["readonly"] == true && v["text"].is_null() && v["ending"].is_null()
        }
        _ => false,
    }
}

fn listener(v: &Value) -> bool {
    keys(v, &["port", "address", "own"])
        && number(&v["port"], u16::MAX.into())
        && v["port"] != 0
        && v["own"].is_boolean()
        && v["address"]
            .as_str()
            .is_some_and(|s| s.parse::<std::net::IpAddr>().is_ok())
}

fn git_id(v: &Value) -> bool {
    v.as_str()
        .is_some_and(|s| s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit()))
}

fn commit(v: &Value) -> bool {
    keys(v, &["id", "message", "time", "author", "parents"])
        && git_id(&v["id"])
        && text(&v["message"], 512)
        && number(&v["time"], 253_402_300_799)
        && text(&v["author"], 96)
        && v["parents"]
            .as_array()
            .is_some_and(|ids| ids.len() <= 16 && ids.iter().all(git_id))
}

fn diff_side(v: &Value) -> bool {
    keys(v, &["mode", "size", "format"])
        && v["mode"]
            .as_str()
            .is_some_and(|mode| mode.len() <= 11 && mode.bytes().all(|c| matches!(c, b'0'..=b'7')))
        && v["size"]
            .as_str()
            .is_some_and(|size| size.len() <= 20 && size.bytes().all(|c| c.is_ascii_digit()))
        && text(&v["format"], 48)
}

// A remote hunk is plain text, with a single prefix per line. Bound the
// rendered rows as well as the wire bytes before handing it to the WebView.
fn patch(v: &Value) -> bool {
    if !keys(
        v,
        &[
            "state", "before", "after", "added", "removed", "pages", "coarse", "hunks",
        ],
    ) || !matches!(
        v["state"].as_str(),
        Some(
            "text"
                | "deferred"
                | "large"
                | "binary"
                | "encoding"
                | "unavailable"
                | "changed"
                | "conflict"
        )
    ) || !diff_side(&v["before"])
        || !diff_side(&v["after"])
        || !number(&v["added"], 60_000)
        || !number(&v["removed"], 60_000)
        || !v["coarse"].is_boolean()
        || !number(&v["pages"], 2048)
    {
        return false;
    }
    if v["pages"] == 0 {
        return v["hunks"].is_null();
    }
    let Some(hunks) = v["hunks"].as_array() else {
        return false;
    };
    let (mut size, mut rows) = (0, 0);
    v["state"] == "text"
        && !hunks.is_empty()
        && hunks.len() <= 400
        && hunks.iter().all(|h| {
            if !keys(h, &["old", "new", "text"])
                || !number(&h["old"], 60_001)
                || h["old"] == 0
                || !number(&h["new"], 60_001)
                || h["new"] == 0
            {
                return false;
            }
            let Some(data) = h["text"].as_str() else {
                return false;
            };
            size += data.len();
            let mut marker = false;
            size <= 80 << 10
                && data.ends_with('\n')
                && data.split_terminator('\n').all(|line| {
                    if marker && line == "\\" {
                        marker = false;
                        return true;
                    }
                    marker = true;
                    rows += 1;
                    rows <= 400 && line.len() <= 65537 && line.starts_with([' ', '+', '-'])
                })
        })
}

fn hit(v: &Value) -> bool {
    keys(
        v,
        &[
            "path", "line", "column", "columns", "offset", "text", "length", "matched",
        ],
    ) && v["path"].as_str().is_some_and(relative)
        && ["line", "column", "columns", "offset", "length"]
            .iter()
            .all(|k| v[*k].is_null() || number(&v[*k], MAX_SAFE))
        && ["text", "matched"]
            .iter()
            .all(|k| v[*k].is_null() || text(&v[*k], 4096))
}

// Go also limits output, but a peer can replace its server. Enforce the
// desktop's subscriptions and terminal credit before queueing WebView events.
#[derive(Default)]
pub struct Streams {
    git: bool,
    watches: std::collections::HashSet<String>,
    search: Option<String>,
    search_generation: u64,
    hits: usize,
    terminals: std::collections::HashMap<u64, u8>,
    closing: std::collections::VecDeque<u64>,
    opening: usize,
    // The Go reader can enqueue the first output before the start reply.
    // A None entry records a shell that exited before its reply arrived.
    early: std::collections::HashMap<u64, Option<u8>>,
}

const TERMINALS: usize = 6;
const CREDIT: u8 = 8;

impl Streams {
    // Tauri tasks can reach the writer out of order. Remember even a
    // cancellation that arrives before the corresponding start request.
    pub fn superseded_search(&mut self, op: &str, args: &Value) -> bool {
        if !matches!(op, "search" | "cancelSearch") {
            return false;
        }
        let Some(generation) = args["token"].as_str().and_then(|s| s.parse::<u64>().ok()) else {
            return false;
        };
        let stale = generation <= self.search_generation;
        self.search_generation = self.search_generation.max(generation);
        stale && op == "search"
    }

    pub fn request(&mut self, op: &str, args: &Value) {
        match op {
            "watch" => {
                self.watches = args["paths"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .take(65)
                    .map(str::to_owned)
                    .collect();
            }
            "git" => self.git = true,
            "search" => {
                self.search = args["token"].as_str().map(str::to_owned);
                self.hits = 0;
            }
            "cancelSearch" if self.search.as_deref() == args["token"].as_str() => {
                self.search = None
            }
            "termResume" | "termStart" => self.opening += 1,
            "termAck" | "termClose" => {
                if let Some(id) = args["terminal"].as_u64() {
                    if op == "termClose" {
                        if self.terminals.remove(&id).is_some() {
                            // A final event can arrive while another terminal
                            // is starting. It must not reserve the new slot.
                            if self.closing.len() == TERMINALS {
                                self.closing.pop_front();
                            }
                            self.closing.push_back(id);
                        }
                    } else if let Some(credit) = self.terminals.get_mut(&id) {
                        *credit = (*credit + 1).min(CREDIT);
                    }
                }
            }
            _ => (),
        }
    }

    pub fn terminal_reply(&mut self, result: Option<&Value>) -> bool {
        self.opening = self.opening.saturating_sub(1);
        let mut valid = true;
        if let Some(id) = result.and_then(|data| data["id"].as_u64()) {
            if self.terminals.contains_key(&id) || self.terminals.len() == TERMINALS {
                valid = false;
            } else if let Some(remaining) = self.early.remove(&id).unwrap_or(Some(CREDIT)) {
                self.terminals.insert(id, remaining);
            }
        }
        if self.opening == 0 {
            self.early.clear();
        }
        valid
    }

    fn terminal_event(&mut self, id: u64, exit: bool) -> bool {
        let credit = if let Some(credit) = self.terminals.get_mut(&id) {
            if exit {
                self.terminals.remove(&id);
                return true;
            }
            credit
        } else {
            let available = self.opening.min(TERMINALS - self.terminals.len());
            if id == 0
                || self.closing.contains(&id)
                || (!self.early.contains_key(&id) && self.early.len() >= available)
            {
                return false;
            }
            let slot = self.early.entry(id).or_insert(Some(CREDIT));
            if exit {
                return slot.take().is_some();
            }
            let Some(credit) = slot else { return false };
            credit
        };
        if *credit == 0 {
            return false;
        }
        *credit -= 1;
        true
    }

    pub fn accept(&mut self, name: &str, data: &Value) -> bool {
        match name {
            "terminal" | "termExit" => data["id"]
                .as_u64()
                .is_some_and(|id| self.terminal_event(id, name == "termExit")),
            "gitDirty" => self.git,
            "directories" => data
                .as_object()
                .is_some_and(|m| m.keys().any(|key| self.watches.contains(key))),
            "search"
                if self.search.is_some() && self.search.as_deref() == data["token"].as_str() =>
            {
                self.hits += data["items"].as_array().map_or(0, Vec::len);
                if data["done"] == true || self.hits > 1000 {
                    self.search = None;
                }
                self.hits <= 1000
            }
            _ => false,
        }
    }
}

pub fn event(name: &str, data: &Value, size: usize) -> bool {
    match name {
        "termExit" => size <= 128 && number(&data["id"], u32::MAX.into()),
        "terminal" => {
            size <= 12 << 10
                && number(&data["id"], u32::MAX.into())
                && number(&data["sequence"], MAX_SAFE)
                && data["truncated"].is_boolean()
                && bytes(&data["chunk"], 8192).is_some_and(|len| len > 0)
        }
        "directories" => {
            size <= 512 << 10
                && data.as_object().is_some_and(|m| {
                    m.len() <= 256 && m.iter().all(|(k, v)| directory(k) && v.is_boolean())
                })
        }
        "gitDirty" => data.is_null(),
        "search" => {
            size <= 512 << 10
                && keys(
                    data,
                    &[
                        "token", "done", "partial", "scanned", "skipped", "excluded", "items",
                    ],
                )
                && text(&data["token"], 64)
                && data["done"].is_boolean()
                && data["partial"].is_boolean()
                && ["scanned", "skipped", "excluded"]
                    .iter()
                    .all(|k| number(&data[*k], MAX_SAFE))
                && data["items"]
                    .as_array()
                    .is_some_and(|m| m.len() <= 32 && m.iter().all(hit))
        }
        _ => false,
    }
}

pub fn valid_retention(seconds: u64) -> bool {
    matches!(seconds, 1_800 | 28_800 | 604_800)
}

fn session(v: &Value) -> bool {
    keys(
        v,
        &["id", "generation", "root", "only", "remaining", "terminals"],
    ) && v["id"]
        .as_str()
        .is_some_and(|id| id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit()))
        && number(&v["generation"], MAX_SAFE)
        && v["generation"] != 0
        && v["root"].as_str().is_some_and(|s| {
            s.starts_with('/') && s.len() <= 4096 && !s.chars().any(char::is_control)
        })
        && (v["only"] == ""
            || v["only"]
                .as_str()
                .is_some_and(|s| file_name(s) && !s.chars().any(char::is_control)))
        && number(&v["remaining"], 604_800)
        && number(&v["terminals"], TERMINALS as u64)
}

pub fn reply(op: &str, v: &Value, size: usize) -> bool {
    match op {
        // Parsed separately. Only public fields from the handshake reach JS.
        "attach" => size <= 32 << 10 && v.is_object(),
        "sessions" => {
            size <= 2 << 20
                && keys(v, &["sessions", "partial"])
                && v["partial"].is_boolean()
                && v["sessions"]
                    .as_array()
                    .is_some_and(|items| items.len() <= 64 && items.iter().all(session))
        }
        "readSettings" | "saveSettings" => {
            size <= 32 << 10
                && keys(v, &["key", "version", "values"])
                && text(&v["key"], 105)
                && text(&v["version"], 64)
                && v["values"].is_object()
        }
        "browse" => {
            size <= 512 << 10
                && keys(v, &["dir", "file", "entries", "cursor", "skipped"])
                && v["dir"].as_str().is_some_and(|s| {
                    s.starts_with('/') && s.len() <= 4096 && !s.chars().any(char::is_control)
                })
                && (v["file"].is_null() || v["file"].as_str().is_some_and(file_name))
                && text(&v["cursor"], 64)
                && number(&v["skipped"], 1024)
                && v["entries"]
                    .as_array()
                    .is_some_and(|entries| entries.len() <= 256 && entries.iter().all(entry))
        }
        "list" => {
            size <= 512 << 10
                && text(&v["cursor"], 64)
                && number(&v["skipped"], 256)
                && v["entries"]
                    .as_array()
                    .is_some_and(|m| m.len() <= 256 && m.iter().all(entry))
        }
        "watch" => {
            size <= 512 << 10
                && v.as_array().is_some_and(|m| {
                    m.len() <= 256 && m.iter().all(|p| p.as_str().is_some_and(directory))
                })
        }
        "gitCommitFiles" => {
            size <= 2 << 20
                && keys(v, &["files", "base", "message", "partial"])
                && (v["base"] == "" || git_id(&v["base"]))
                && text(&v["message"], 8192)
                && v["partial"].is_boolean()
                && v["files"].as_object().is_some_and(|files| {
                    files.len() <= 2000
                        && files.iter().all(|(p, status)| {
                            relative(p)
                                && !p.split('/').any(|part| part.eq_ignore_ascii_case(".git"))
                                && matches!(status.as_str(), Some("A" | "M" | "D" | "T"))
                        })
                })
        }
        "gitDiff" => {
            size <= 2 << 20
                && keys(v, &["items"])
                && v["items"].as_array().is_some_and(|items| {
                    !items.is_empty() && items.len() <= 6 && items.iter().all(patch)
                })
        }
        "gitHistory" => {
            size <= 256 << 10
                && keys(v, &["cursor", "items", "upstream", "states", "partial"])
                && text(&v["cursor"], 48)
                && text(&v["upstream"], 512)
                && v["partial"].is_boolean()
                && v["states"].as_str().is_some_and(|s| {
                    s.len() <= 1000 && s.bytes().all(|b| matches!(b, b'P' | b'U' | b'?'))
                })
                && v["items"]
                    .as_array()
                    .is_some_and(|items| items.len() <= 50 && items.iter().all(commit))
        }
        "git" => {
            v["available"].is_boolean()
                && (v["partial"].is_null() || v["partial"].is_boolean())
                && (v["head"].is_null() || text(&v["head"], 4096))
                && (v["historyKey"].is_null() || text(&v["historyKey"], 600))
                && (v["revision"].is_null() || git_id(&v["revision"]))
                && (v["detached"].is_null() || v["detached"].is_boolean())
                && (v["files"].is_null()
                    || v["files"].as_object().is_some_and(|m| {
                        m.len() <= 2000
                            && m.iter().all(|(k, v)| {
                                relative(k)
                                    && v.as_str().is_some_and(|xy| {
                                        xy == "??"
                                            || (xy.len() == 2
                                                && xy.bytes().all(|c| b" ADMTU".contains(&c)))
                                    })
                            })
                    }))
                && (v["symlinks"].is_null()
                    || v["symlinks"].as_array().is_some_and(|links| {
                        links.len() <= 2000
                            && links.iter().all(|item| {
                                item.as_str()
                                    .is_some_and(|path| v["files"].get(path).is_some())
                            })
                    }))
        }
        "inspectEntry" | "rename" => {
            size <= 1024
                && keys(v, &["dir", "version", "count"])
                && v["dir"].is_boolean()
                && text(&v["version"], 256)
                && number(&v["count"], 4096)
                && v["count"] != 0
        }
        "open" => document(v),
        "read" => {
            size <= 360 << 10 && decimal(&v["offset"]) && bytes(&v["bytes"], 256 << 10).is_some()
        }
        "stat" | "save" => {
            size <= 1024
                && decimal(&v["size"])
                && text(&v["version"], 256)
                && (op == "stat" || text(&v["ending"], 16))
        }
        "findInFile" => {
            size <= 512
                && (number(&v["resume"], MAX_SAFE)
                    || v["match"] == -1
                    || (number(&v["match"], MAX_SAFE) && number(&v["length"], 16384)))
        }
        "termStart" | "termResume" => {
            size <= 16 << 10
                && text(&v["shell"], 4096)
                && number(&v["id"], u32::MAX.into())
                && v["id"] != 0
                && number(&v["sequence"], MAX_SAFE)
        }
        "ports" => {
            size <= 32 << 10
                && keys(v, &["ports", "partial"])
                && v["partial"].is_boolean()
                && v["ports"]
                    .as_array()
                    .is_some_and(|items| items.len() <= 256 && items.iter().all(listener))
        }
        "setRetention" => v.as_u64().is_some_and(valid_retention),
        "ping" | "detach" | "endSession" => v == true,
        "uploadBegin" | "uploadWrite" | "uploadFinish" | "uploadCancel" | "release" | "create"
        | "mkdir" | "delete" | "clearSearchCache" | "search" | "cancelSearch" | "termInput"
        | "termResize" | "termAck" | "termClose" => v.is_null(),
        _ => false,
    }
}

/// Decode only the wire compression, never a server-supplied image or URL.
/// The WebView receives exactly four bytes per pixel in a fixed-size canvas.
pub fn preview(v: &Value) -> Option<Value> {
    let w = v["width"].as_u64()?;
    let h = v["height"].as_u64()?;
    let ow = v["originalWidth"].as_u64()?;
    let oh = v["originalHeight"].as_u64()?;
    let format = v["format"].as_str()?;
    let pixels = v["pixels"].as_str()?;
    if !(1..=2048).contains(&w)
        || !(1..=2048).contains(&h)
        || w * h > 1 << 20
        || !(w..=32768).contains(&ow)
        || !(h..=32768).contains(&oh)
        || ow * oh > 16 << 20
        || !matches!(format, "png" | "jpeg" | "gif" | "webp" | "bmp")
        || pixels.len() > 6 << 20
    {
        return None;
    }
    let packed = STANDARD.decode(pixels).ok()?;
    let size = (w * h * 4) as usize;
    let mut unpacked = Vec::with_capacity(size + 1);
    let mut z = flate2::read::ZlibDecoder::new(packed.as_slice());
    z.by_ref()
        .take((size + 1) as u64)
        .read_to_end(&mut unpacked)
        .ok()?;
    if unpacked.len() != size || z.total_in() != packed.len() as u64 {
        return None;
    }
    Some(
        json!({"width":w,"height":h,"originalWidth":ow,"originalHeight":oh,"format":format,"rgba":STANDARD.encode(unpacked)}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn session_list_is_bounded_and_contains_no_credentials() {
        let row = json!({"id":"a".repeat(32), "root":"/src", "only":"", "generation":1,
            "remaining":604800, "terminals":6});
        let page = json!({"sessions":[row], "partial":false});
        assert!(reply("sessions", &page, 1024));
        assert!(!reply("sessions", &page, (2 << 20) + 1));
        assert!(!reply(
            "sessions",
            &json!({"sessions":vec![row; 65], "partial":true}),
            1024
        ));
        for (field, bad) in [
            ("ticket", json!("invalid")),
            ("id", json!("../other")),
            ("generation", json!(0)),
            ("root", json!("relative")),
            ("only", json!("../file")),
            ("terminals", json!(7)),
            ("remaining", json!(604801)),
            ("remaining", json!(-1)),
        ] {
            let mut invalid = page.clone();
            invalid["sessions"][0][field] = bad;
            assert!(!reply("sessions", &invalid, 1024), "{field}");
        }
    }

    #[test]
    fn picker_results_are_bounded_and_contain_only_remote_names() {
        let mut page = json!({"dir":"/home/pi","entries":[{"name":"project","dir":true}],"cursor":"1","skipped":0});
        assert!(reply("browse", &page, 256));
        assert!(!reply("browse", &page, (512 << 10) + 1));
        for name in ["..", "a/b", "\0"] {
            page["entries"][0]["name"] = json!(name);
            assert!(!reply("browse", &page, 256));
        }
        page["entries"] = json!(vec![json!({"name":"a"}); 257]);
        assert!(!reply("browse", &page, 256));
        page["entries"] = json!([]);
        page["dir"] = json!("relative");
        assert!(!reply("browse", &page, 256));
    }

    #[test]
    fn host_ports_are_numbers_with_literal_addresses() {
        let item = json!({"port":3000,"address":"127.0.0.1","own":true});
        let mut list = json!({"ports":[item],"partial":false});
        assert!(reply("ports", &list, 256));
        for (key, bad) in [
            ("port", json!(0)),
            ("port", json!(65536)),
            ("port", json!("3000")),
            ("address", json!("localhost")),
            ("address", json!("127.0.0.1:80")),
            ("own", json!(null)),
            ("command", json!("node")),
        ] {
            let mut broken = list.clone();
            broken["ports"][0][key] = bad;
            assert!(!reply("ports", &broken, 256), "{broken}");
        }
        list["ports"] = json!(vec![item; 257]);
        assert!(!reply("ports", &list, 256));
    }

    #[test]
    fn git_diffs_limit_paths_and_rendered_rows() {
        let mut summary =
            json!({"base":"","message":"First","partial":false,"files":{"src/main.rs":"A"}});
        assert!(reply("gitCommitFiles", &summary, 128));
        summary["files"]["../outside"] = json!("D");
        assert!(!reply("gitCommitFiles", &summary, 128));
        let side = json!({"mode":"100644","size":"42","format":"UTF-8 LF"});
        let mut data = json!({"items":[{"before":side,"after":side,"added":1,"removed":1,
            "coarse":false,"pages":1,"state":"text","hunks":[{"old":1,"new":1,"text":"-one\n+two\n\\\n"}]}]});
        assert!(reply("gitDiff", &data, 512));
        for bad in ["+x\n".repeat(401), "bad\n".into(), "+".repeat(81920) + "\n"] {
            data["items"][0]["hunks"][0]["text"] = json!(bad);
            assert!(!reply("gitDiff", &data, 100_000));
        }
    }

    #[test]
    fn git_history_rejects_invalid_rows_and_oversized_pages() {
        let entry =
            json!({"id":"a".repeat(40),"message":"Note","author":"A","parents":[],"time":23});
        let mut page = json!({"items":[entry],"cursor":"","states":"U","upstream":"origin/main","partial":false});
        assert!(reply("gitHistory", &page, 500));
        page["states"] = json!("X");
        assert!(!reply("gitHistory", &page, 500));
        page["states"] = json!("U".repeat(51));
        page["items"] = json!(vec![entry; 51]);
        assert!(!reply("gitHistory", &page, 1024));
    }

    #[test]
    fn git_link_labels_are_scoped_to_reported_changes() {
        let mut status =
            json!({"available": true, "files": {"latest":" T"}, "symlinks":["latest"]});
        assert!(reply("git", &status, 256));
        for bad in ["", "M", "é", "??M"] {
            let mut broken = status.clone();
            broken["files"]["latest"] = json!(bad);
            assert!(!reply("git", &broken, 256));
        }
        for bad in [
            json!(true),
            json!(["unknown"]),
            json!([{"target":"x"}]),
            json!(["../other"]),
        ] {
            status["symlinks"] = bad;
            assert!(!reply("git", &status, 256));
        }
    }

    #[test]
    fn cancellation_can_overtake_a_search_request() {
        let mut streams = Streams::default();
        let first = json!({"token":"9"});
        let second = json!({"token":"10"});
        assert!(!streams.superseded_search("cancelSearch", &first));
        assert!(streams.superseded_search("search", &first));
        assert!(!streams.superseded_search("search", &second));
        assert!(!streams.superseded_search("cancelSearch", &first));
        assert!(streams.superseded_search("search", &first));
        assert!(!streams.superseded_search("cancelSearch", &second));
        assert!(streams.superseded_search("search", &second));
    }

    #[test]
    fn stream_limits_are_owned_by_the_desktop() {
        let mut streams = Streams::default();
        let output = json!({"id":1,"sequence":1,"chunk":"YQ==","truncated":false});
        assert!(!streams.accept("terminal", &output));
        streams.request("termStart", &Value::Null);
        assert!(streams.terminal_reply(Some(&json!({"id":1}))));
        for _ in 0..8 {
            assert!(streams.accept("terminal", &output));
        }
        assert!(!streams.accept("terminal", &output));
        streams.request("termAck", &json!({"terminal":1}));
        assert!(streams.accept("terminal", &output));
        streams.request("search", &json!({"token":"current"}));
        assert!(!streams.accept("search", &json!({"token":"old","items":[]})));
        let done = json!({"token":"current","items":[],"done":true});
        assert!(streams.accept("search", &done));
        assert!(!streams.accept("search", &done));
        streams.request("watch", &json!({"paths":["src"]}));
        assert!(!streams.accept("directories", &json!({"doc":false})));
        assert!(streams.accept("directories", &json!({"src":false})));
    }

    #[test]
    fn overlapping_terminals_do_not_steal_credit_or_exit_events() {
        let mut streams = Streams::default();
        let a = json!({"id":10});
        let b = json!({"id":20});
        streams.request("termStart", &Value::Null);
        streams.request("termResume", &json!({"terminal":20}));
        for _ in 0..8 {
            assert!(streams.accept("terminal", &a));
        }
        assert!(streams.accept("terminal", &b));
        assert!(!streams.accept("terminal", &json!({"id":30})));
        assert!(streams.terminal_reply(Some(&b)));
        assert!(streams.terminal_reply(Some(&a)));
        streams.request("termAck", &json!({"terminal":20}));
        assert!(!streams.accept("terminal", &a));
        assert!(streams.accept("terminal", &b));
        streams.request("termClose", &json!({"terminal":10}));
        streams.request("termStart", &Value::Null);
        assert!(!streams.accept("termExit", &a));
        assert!(streams.accept("terminal", &json!({"id":30})));
        assert!(streams.terminal_reply(Some(&json!({"id":30}))));
        assert!(streams.accept("terminal", &b));
        assert!(streams.accept("termExit", &b));
        assert!(!streams.accept("termExit", &b));
        streams.request("termAck", &json!({"terminal":20}));
        assert!(!streams.accept("terminal", &b));
    }

    #[test]
    fn early_exit_or_failed_start_releases_the_subscription() {
        let mut streams = Streams::default();
        let a = json!({"id":1});
        streams.request("termStart", &Value::Null);
        assert!(streams.accept("termExit", &a));
        assert!(!streams.accept("termExit", &a));
        assert!(streams.terminal_reply(Some(&a)));
        assert!(!streams.accept("terminal", &a));
        streams.request("termStart", &Value::Null);
        assert!(streams.accept("terminal", &a));
        assert!(streams.terminal_reply(None));
        assert!(!streams.accept("terminal", &a));
        assert!(streams.early.is_empty() && streams.terminals.is_empty());
    }

    #[test]
    fn bounds_precede_parsing() {
        assert!(bounded_json(br#"{"data":"[[[\"}","x":42}"#));
        assert!(!bounded_json(&[b'['; 11]));
        assert!(!bounded_json(&[b','; 9000]));
    }
    #[test]
    fn only_workspace_data_crosses_the_bridge() {
        assert!(!event("disconnected", &Value::Null, 0));
        assert!(!event(
            "terminal",
            &json!({"id":1,"sequence":2,"truncated":false,"chunk":"---"}),
            90
        ));
        assert!(entry(&json!({"name":"project","dir":true})));
        assert!(entry(&json!({"name":"link","symlink":true,"blocked":true})));
        assert!(!entry(&json!({"name":"link","symlink":true})));
        assert!(!entry(&json!({"name":"link","dir":true,"blocked":true})));
        assert!(!entry(
            &json!({"name":"link","symlink":"path","blocked":true})
        ));
        assert!(!entry(&json!({"name":"invalid/path"})));
        assert!(!entry(&json!({"name":".."})));
        assert!(!reply(
            "read",
            &json!({"offset":"0","bytes":"invalid"}),
            100
        ));
        assert!(!reply("open", &json!({"mode":"viewer"}), 100));
    }
    #[test]
    fn log_hints_are_optional_booleans_for_text_viewers() {
        let mut doc = json!({"mode":"viewer","encoding":"UTF-8","reason":"Text","bom":0,
            "size":"104857600","version":"1","readonly":true});
        assert!(reply("open", &doc, 256));
        doc["logHint"] = json!(true);
        assert!(reply("open", &doc, 256));
        doc["mode"] = json!("hex");
        assert!(!reply("open", &doc, 256));
        doc["mode"] = json!("viewer");
        doc["logHint"] = json!("true");
        assert!(!reply("open", &doc, 256));
    }
    #[test]
    fn preview_accepts_only_exact_sized_pixels() {
        let mut image = json!({"width":1,"height":1,"originalWidth":1,"originalHeight":1,"format":"png","pixels":"eJxjYWZiBAAAIgAL"});
        assert_eq!(preview(&image).unwrap()["rgba"], "BAMCAQ==");
        image["format"] = json!("svg");
        assert!(preview(&image).is_none());
        image["format"] = json!("png");
        image["height"] = json!(2048);
        image["originalHeight"] = json!(2048);
        assert!(preview(&image).is_none());
        image["width"] = json!(u64::MAX);
        assert!(preview(&image).is_none());
    }
}
