//! Start an SSH terminal into a Mac project shared by the local SMB helper.

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::io::Write;
use std::path::Path;
use std::process::Stdio;

const HOSTS: &str = "lan-workspace.hosts";
const DETACHED: &str = "lan-workspace.detached-legacy";

#[derive(Deserialize)]
pub struct Host {
    pub id: String,
    pub name: String,
    pub directory: String,
    pub project: Option<String>,
    host: String,
    username: String,
    port: u16,
    remember: bool,
    credential: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Runtime {
    node: String,
    workspace: String,
    keychain: String,
    smb_server: String,
    state_dir: String,
}

impl Runtime {
    fn load() -> Result<Self, String> {
        let path = crate::mods::mods_dir().join("lan-workspace/runtime.json");
        std::fs::read(path).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .ok_or_else(|| "无法读取共享目录配置，请用「启动多点终端」打开。".into())
    }
}

#[derive(Deserialize)]
pub struct Address {
    host: String,
    username: String,
    port: u16,
}

#[derive(Deserialize)]
struct HostPin {
    fingerprint: String,
}

/// The secret is passed to the same Keychain helper used by the SSH terminal,
/// on stdin. Its arguments only contain the operation and an opaque account ID.
pub fn form_password(address: Address, credential: String, password: Option<String>) -> Result<(), String> {
    if !cfg!(target_os = "macos") || credential.is_empty() || credential.len() > 80 ||
        !credential.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-') ||
        address.host.is_empty() || address.host.len() > 256 ||
        !address.host.bytes().all(|byte| byte.is_ascii_alphanumeric() || b":.%_-".contains(&byte)) ||
        address.username.is_empty() || address.username.len() > 64 ||
        !address.username.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte)) ||
        address.port == 0
    {
        return Err("SSH 密码的主机信息无效。".into());
    }
    let runtime = Runtime::load()?;
    if !Path::new(&runtime.keychain).is_absolute() || !Path::new(&runtime.state_dir).is_absolute() {
        return Err("无法读取共享目录配置，请用「启动多点终端」打开。".into());
    }
    let endpoint = json!([address.host, address.port, address.username]).to_string();
    let key = format!("{:x}", Sha256::digest(endpoint));
    let identity = format!("{:x}", Sha256::digest(format!("form:{key}:{credential}")));
    let (action, secret) = if let Some(password) = password {
        let pin = std::path::PathBuf::from(&runtime.state_dir).join(format!("{key}.json"));
        let fingerprint = match std::fs::read(pin) {
            Ok(data) => Some(serde_json::from_slice::<HostPin>(&data).map_err(|_| "SSH 主机指纹记录无效。")?.fingerprint),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
            Err(_) => return Err("无法读取 SSH 主机指纹记录。".into()),
        };
        let secret = json!({"password": password, "fingerprint": fingerprint}).to_string();
        if password.is_empty() || secret.len() > 8192 {
            return Err("请输入有效长度的 SSH 密码。".into());
        }
        ("save", Some(secret))
    } else {
        ("forget", None)
    };
    keychain(&runtime.keychain, action, &identity, secret.as_deref()).map(|_| ())
}

pub fn feedback_keychain(action: &str, secret: Option<&str>) -> Result<Option<Vec<u8>>, String> {
    let runtime = Runtime::load()?;
    let profile = crate::mods::app_dir().canonicalize().map_err(|_| "找不到多点终端本机配置。")?;
    let mut account = Sha256::new();
    account.update(b"feishu-feedback:");
    account.update(profile.as_os_str().as_encoded_bytes());
    keychain(&runtime.keychain, action, &format!("{:x}", account.finalize()), secret)
}

pub(crate) fn keychain(path: &str, action: &str, account: &str, secret: Option<&str>) -> Result<Option<Vec<u8>>, String> {
    let error = || "macOS 钥匙串操作失败。请解锁钥匙串后重试。".to_owned();
    if !cfg!(target_os = "macos") || !Path::new(path).is_absolute() {
        return Err(error());
    }
    let mut child = crate::spawn::detached_command(path)
        .args([action, account])
        .stdin(if secret.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped()).stderr(Stdio::null())
        .spawn().map_err(|_| error())?;
    let wrote = match (secret, child.stdin.take()) {
        (Some(secret), Some(mut stdin)) => stdin.write_all(secret.as_bytes()).is_ok(),
        (None, _) => true,
        _ => false,
    };
    let output = child.wait_with_output().map_err(|_| error())?;
    match output.status.code() {
        Some(0) if wrote => Ok(Some(output.stdout)),
        Some(3) if action == "get" => Ok(None),
        _ => Err(error()),
    }
}

pub(crate) fn keychain_path() -> Result<String, String> {
    Runtime::load().map(|runtime| runtime.keychain)
}

pub fn target_id(target: &str) -> Option<&str> {
    target.strip_prefix("lan:")
}

pub fn available() -> bool {
    cfg!(target_os = "macos") && Runtime::load().is_ok()
}

fn hosts() -> Vec<Host> {
    let Some(Value::Array(rows)) = crate::mods::shared(HOSTS) else {
        return Vec::new();
    };
    rows.into_iter().filter_map(|row| serde_json::from_value(row).ok()).collect()
}

pub fn has_hosts() -> bool {
    !hosts().is_empty()
}

pub fn removed_workspaces(model: &crate::model::Model) -> Vec<String> {
    missing_workspaces(model, crate::mods::shared(HOSTS).as_ref())
}

fn missing_workspaces(model: &crate::model::Model, saved: Option<&Value>) -> Vec<String> {
    let Some(Value::Array(rows)) = saved else { return Vec::new() };
    let Some(ids) = rows.iter().map(|row| row["id"].as_str().filter(|id| !id.is_empty())).collect::<Option<HashSet<_>>>() else {
        return Vec::new();
    };
    model.spaces.iter()
        .filter(|space| space.lan_host().is_some_and(|id| !ids.contains(id)))
        .map(|space| space.id.clone())
        .collect()
}

// Keep layout and local PTYs on this Mac. Modern remote panes retain a session
// reference instead of an SSH viewer tied to the credentials being removed.
pub fn detach_viewers(space: &mut crate::model::Space) -> Vec<String> {
    use crate::layout::{Content, Kind};
    let mut viewers = Vec::new();
    let host = space.lan_host().map(str::to_owned);
    let Some(group) = space.rest.get("lanGroup").and_then(Value::as_str) else { return viewers };
    let Some(sessions) = space.rest.get("lanSessions").and_then(Value::as_object) else { return viewers };
    for tab in &mut space.tabs {
        let Some(tab_id) = tab.rest.get("lanTab").and_then(Value::as_str) else { continue };
        let managed: Vec<_> = tab.root.terminals().into_iter().filter_map(|pane| {
            let address = pane.terminal()?;
            let id = sessions.get(address)?.as_str()?;
            let session = Session { id: id.into(), group: group.into(), tab: tab_id.into(),
                space_name: space.name.clone(), tab_name: tab.name.clone() };
            (session.valid() && !pane.local_terminal).then(|| (pane.id.clone(), address.to_owned(), session))
        }).collect();
        for (pane, address, session) in managed {
            tab.root.find_mut(&pane).unwrap().kind = Kind::Block { content: Content::Mod {
                name: "lan-workspace".into(), props: json!({ "action": "resume", "hostId": host, "session": session }),
            }};
            viewers.push(address);
        }
    }
    viewers
}

pub fn pending_session(pane: &crate::layout::Node) -> Option<Session> {
    let crate::layout::Content::Mod { name, props } = pane.content()? else { return None };
    if name != "lan-workspace" || props["action"] != "resume" { return None; }
    serde_json::from_value::<Session>(props["session"].clone()).ok().filter(Session::valid)
}

pub fn archive_workspaces(model: &crate::model::Model) {
    if model.spaces.is_empty() { return; }
    let mut document: crate::mirror::Document = crate::mods::shared(DETACHED)
        .and_then(|data| serde_json::from_value(data).ok()).unwrap_or_default();
    document.spaces.extend(crate::mirror::Document::capture(model, None).spaces);
    crate::mods::set_shared(DETACHED.into(), json!(document));
}

pub fn archived_space_ids() -> HashSet<String> {
    crate::mods::shared(DETACHED).and_then(|d| d["spaces"].as_array().map(|rows| rows.iter()
        .filter_map(|s| s["id"].as_str().map(str::to_owned)).collect())).unwrap_or_default()
}

pub fn restore_workspaces(model: &mut crate::model::Model) -> Vec<String> {
    let Some(saved) = crate::mods::shared(DETACHED) else { return Vec::new() };
    let Ok(document) = serde_json::from_value::<crate::mirror::Document>(saved) else { return Vec::new() };
    let mut archived = crate::model::Model::default();
    document.replace(&mut archived, None);
    let hosts = hosts();
    let (restored, retained): (Vec<_>, Vec<_>) = archived.spaces.into_iter().partition(|space| {
        hosts.iter().filter(|host| space.lan_host() == Some(&host.id)).any(|host| {
            let key = space.rest.get("lanProject").and_then(Value::as_str);
            let same_directory = space.folder == host.directory ||
                std::fs::canonicalize(&space.folder).is_ok_and(|path| path == Path::new(&host.directory));
            same_directory && key.is_none_or(|key| host.project.as_deref() == Some(key))
        })
    });
    if restored.is_empty() { return Vec::new(); }
    let mut ids = Vec::new();
    for mut space in restored {
        if let Some(host) = hosts.iter().find(|host| Some(host.id.as_str()) == space.lan_host()) {
            space.folder.clone_from(&host.directory);
        }
        if model.space(&space.id).is_none() {
            ids.push(space.id.clone());
            model.spaces.push(space);
        }
    }
    model.order_spaces();
    archived.spaces = retained;
    crate::mods::set_shared(DETACHED.into(), json!(crate::mirror::Document::capture(&archived, None)));
    ids
}

pub fn host(id: &str) -> Result<Host, String> {
    hosts().into_iter().find(|host| host.id == id)
        .ok_or_else(|| "找不到该公司内部主机。".into())
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub id: String,
    pub group: String,
    pub tab: String,
    pub space_name: String,
    pub tab_name: String,
}

fn valid_id(id: &str) -> bool {
    id.len() == 24 && id.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

pub fn fresh_id() -> String {
    use std::hash::{BuildHasher, Hasher};

    let random = || std::collections::hash_map::RandomState::new().build_hasher().finish();
    format!("{:016x}{:08x}", random(), random() as u32)
}

impl Session {
    pub fn new(group: String, tab: String, space_name: &str, tab_name: &str) -> Self {
        Self {
            id: fresh_id(),
            group,
            tab,
            space_name: space_name.chars().take(200).collect(),
            tab_name: tab_name.chars().take(200).collect(),
        }
    }

    pub fn valid(&self) -> bool {
        [&self.id, &self.group, &self.tab].iter().all(|id| valid_id(id))
            && self.space_name.len() <= 800 && self.tab_name.len() <= 800
    }
}

fn is_workspace_runtime(script: &str, current: &str, managed: &Path) -> bool {
    if script == current { return true; }
    let path = Path::new(script);
    let Some(parent) = path.parent().filter(|parent| parent.parent() == Some(managed)) else { return false };
    let version = parent.file_name().and_then(|name| name.to_str()).and_then(|name| name.strip_prefix("release-"));
    path.file_name().is_some_and(|name| name == "workspace.mjs") &&
        version.is_some_and(|version| {
            let parts: Vec<_> = version.split('.').collect();
            parts.len() == 3 && parts.iter().all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
        })
}

/// Explicit close marks the local viewer before hc sends its normal hangup.
pub fn request_terminal_close(record: &Value) -> Result<(), std::io::Error> {
    let Some(argv) = record["argv"].as_array() else { return Ok(()) };
    let Ok(runtime) = Runtime::load() else { return Ok(()) };
    let Some(config) = argv.get(2).and_then(Value::as_str).and_then(|text| serde_json::from_str::<Value>(text).ok()) else { return Ok(()) };
    let managed = crate::mods::app_dir().join("runtime");
    let script = argv.get(1).and_then(Value::as_str).unwrap_or_default();
    if !is_workspace_runtime(script, &runtime.workspace, &managed) || config["stateDir"].as_str() != Some(&runtime.state_dir) {
        return Ok(());
    }
    let Some(id) = config["session"]["id"].as_str().filter(|id| valid_id(id)) else { return Ok(()) };
    let dir = Path::new(&runtime.state_dir).join("close");
    std::fs::create_dir_all(&dir)?;
    std::fs::File::create(dir.join(id)).map(|_| ())
}

pub fn other_directories(host: &Host) -> Vec<String> {
    hosts().into_iter().filter(|h| h.id != host.id && h.host == host.host && h.username == host.username && h.port == host.port)
        .map(|h| h.directory).collect()
}

pub fn discover(host: Host, password: Option<String>, fingerprint: Option<String>, other_directories: Vec<String>) -> Result<Value, String> {
    let runtime = Runtime::load()?;
    let mut config = host.config(&runtime)?;
    config["otherDirectories"] = json!(other_directories);
    let input = json!({ "config": config, "credentials": { "password": password, "fingerprint": fingerprint } });
    let error = || "无法检查远端会话，请重试。".to_owned();
    let mut child = crate::spawn::detached_command(&runtime.node)
        .args([&runtime.workspace, "--discover"])
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null())
        .spawn().map_err(|_| error())?;
    child.stdin.take().ok_or_else(error)?.write_all(input.to_string().as_bytes()).map_err(|_| error())?;
    let output = child.wait_with_output().map_err(|_| error())?;
    if !output.status.success() {
        return Err(error());
    }
    let mut value: Value = serde_json::from_slice(&output.stdout).map_err(|_| error())?;
    if let Some(rows) = value.get_mut("sessions").and_then(Value::as_array_mut) {
        rows.retain(|row| serde_json::from_value::<Session>(row.clone()).is_ok_and(|session| session.valid()));
    }
    Ok(value)
}

impl Host {
    pub fn launch(&self, mut argv: Vec<String>, task: Option<&str>, session: &Session, resume: bool) -> Result<Vec<String>, String> {
        let runtime = Runtime::load()?;
        let mut config = self.config(&runtime)?;
        if !argv.is_empty() {
            argv.extend(task.map(str::trim).filter(|task| !task.is_empty()).map(str::to_owned));
            argv = crate::remote_shell::launch(argv);
        }
        config["argv"] = json!(argv);
        config["session"] = json!(session);
        config["resume"] = json!(resume);
        Ok(vec![runtime.node, runtime.workspace, config.to_string()])
    }

    fn config(&self, runtime: &Runtime) -> Result<Value, String> {
        if !cfg!(target_os = "macos") ||
            [&runtime.node, &runtime.workspace, &runtime.keychain, &runtime.smb_server, &runtime.state_dir, &self.directory]
                .iter().any(|path| !Path::new(path).is_absolute())
        {
            return Err("公司内部登录需要有效的 Mac 本机目录和运行配置。".into());
        }
        Ok(json!({
            "host": self.host, "username": self.username, "port": self.port,
            "directory": self.directory, "project": self.project, "remember": self.remember, "credential": self.credential,
            "keychain": runtime.keychain, "smbServer": runtime.smb_server, "stateDir": runtime.state_dir,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{Model, Space};

    #[test]
    fn recognizes_an_existing_company_viewer_after_updating_the_app() {
        let managed = Path::new("/profile/runtime");
        let current = "/profile/runtime/release-0.1.47/workspace.mjs";
        assert!(is_workspace_runtime(current, current, managed));
        assert!(is_workspace_runtime("/profile/runtime/release-0.1.46/workspace.mjs", current, managed));
        assert!(!is_workspace_runtime("/tmp/release-0.1.46/workspace.mjs", current, managed));
        assert!(!is_workspace_runtime("/profile/runtime/release-0.1.46/other.mjs", current, managed));
    }

    #[test]
    fn detached_mixed_tab_preserves_local_terminals_and_remote_session_identity() {
        use crate::{layout::Axis, mirror::Document, model::Tab};
        let mut model = Model::default();
        model.add_space("space", "project", "/project", Tab::new("tab", "build", "remote", "t1"));
        let mut local = crate::model::pane("local", "t2");
        local.local_terminal = true;
        model.split_with("remote", Axis::Column, local);
        let session = Session::new(fresh_id(), fresh_id(), "project", "build");
        let space = model.space_mut("space").unwrap();
        space.rest.insert("lanHost".into(), json!("host"));
        space.rest.insert("lanGroup".into(), json!(session.group));
        space.rest.insert("lanSessions".into(), json!({"t1": session.id}));
        space.tabs[0].rest.insert("lanTab".into(), json!(session.tab));
        assert_eq!(detach_viewers(space), ["t1"]);
        assert!(detach_viewers(space).is_empty());

        let mut restored = Model::default();
        Document::capture(&model, None).replace(&mut restored, None);
        let panes = restored.tab("tab").unwrap().root.panes();
        assert_eq!(panes[0].id, "remote");
        assert_eq!(pending_session(panes[0]).unwrap().id, session.id);
        assert_eq!(panes[1].terminal(), Some("t2"));
        assert!(panes[1].local_terminal);
    }

    #[test]
    fn removed_company_hosts_only_detach_their_own_workspaces() {
        let space = |id: &str, host: Option<&str>, machine: Option<&str>| Space {
            id: id.to_owned(),
            name: id.to_owned(),
            folder: "/project".into(),
            machine: machine.map(str::to_owned),
            tabs: Vec::new(),
            active: None,
            rest: host.map(|id| [("lanHost".to_owned(), json!(id))].into_iter().collect()).unwrap_or_default(),
        };
        let mut model = Model::default();
        model.spaces = vec![
            space("local", None, None), space("regular-ssh", Some("removed"), Some("remote")),
            space("same-host-first", Some("removed"), None), space("same-host-second", Some("removed"), None),
            space("other-host", Some("kept"), None),
        ];
        assert_eq!(missing_workspaces(&model, Some(&json!([{"id":"kept"}]))), ["same-host-first", "same-host-second"]);
        assert_eq!(missing_workspaces(&model, Some(&json!([]))), ["same-host-first", "same-host-second", "other-host"]);
        assert!(missing_workspaces(&model, None).is_empty());
        assert!(missing_workspaces(&model, Some(&json!([{"name":"damaged"}]))).is_empty());
    }
}
