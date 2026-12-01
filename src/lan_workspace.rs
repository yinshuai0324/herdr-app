//! Start an SSH terminal into a Mac project shared by the local SMB helper.

use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::io::Write;
use std::path::Path;
use std::process::Stdio;

const HOSTS: &str = "lan-workspace.hosts";

#[derive(Deserialize)]
pub struct Host {
    pub id: String,
    pub name: String,
    pub directory: String,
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

pub fn host(id: &str) -> Result<Host, String> {
    hosts().into_iter().find(|host| host.id == id)
        .ok_or_else(|| "找不到该公司内部主机。".into())
}

impl Host {
    pub fn launch(&self, argv: Option<Vec<String>>, task: Option<&str>) -> Result<Vec<String>, String> {
        let runtime = Runtime::load()?;
        if !cfg!(target_os = "macos") ||
            [&runtime.node, &runtime.workspace, &runtime.keychain, &runtime.smb_server, &runtime.state_dir, &self.directory]
                .iter().any(|path| !Path::new(path).is_absolute())
        {
            return Err("公司内部登录需要有效的 Mac 本机目录和运行配置。".into());
        }
        let mut remote = argv.unwrap_or_default();
        if !remote.is_empty() {
            remote.extend(task.map(str::trim).filter(|task| !task.is_empty()).map(str::to_owned));
            remote = crate::remote_shell::launch(remote);
        }
        let config: Value = json!({
            "host": self.host, "username": self.username, "port": self.port,
            "directory": self.directory, "remember": self.remember, "credential": self.credential, "argv": remote,
            "keychain": runtime.keychain, "smbServer": runtime.smb_server, "stateDir": runtime.state_dir,
        });
        Ok(vec![runtime.node, runtime.workspace, config.to_string()])
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{Model, Space};

    #[test]
    fn removed_company_hosts_only_close_their_own_workspaces() {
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
