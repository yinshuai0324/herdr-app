//! Runtime helpers for the local Ubuntu VM, macOS Keychain, and legacy workspace migration.

use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::Stdio;

const DETACHED: &str = "lan-workspace.detached-legacy";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Runtime {
    node: String,
    ubuntu: Option<String>,
    keychain: String,
}

impl Runtime {
    fn load() -> Result<Self, String> {
        let path = crate::mods::mods_dir().join("lan-workspace/runtime.json");
        std::fs::read(path).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .ok_or_else(|| "无法读取本机运行配置，请用「启动多点终端」打开。".into())
    }
}

pub(crate) fn mobile_relay(email: &str, base: &str) -> Option<std::process::Child> {
    let runtime = Runtime::load().ok()?;
    let vm = runtime.ubuntu?;
    let profile = crate::mods::app_dir();
    let socket = crate::account_profile::socket_dir(&profile).join("core.sock");
    // Never send a company access token to a program selected by editable mod settings.
    let bundle = crate::update::bundled_ubuntu()?;
    let keychain = bundle.parent()?.join("keychain");
    let node = bundle.join("node-runtime/bin/node");
    let script = bundle.join("mobile-relay.mjs");
    let runtime_root = crate::account_profile::base().join("runtime");
    let installed = Path::new(&vm).parent()?.parent()?;
    if installed.parent()? != runtime_root || installed.join("ubuntu/vm.mjs") != Path::new(&vm)
        || installed.join("ubuntu/node-runtime/bin/node") != Path::new(&runtime.node) {
        return None
    }
    let device_key = format!("{:x}", Sha256::digest(format!("duodian-mobile-v1\0{}\0{email}", profile.display())));
    crate::spawn::detached_command(&node).arg(script)
        .arg(profile).arg(&vm).arg(&runtime.node).arg(socket).arg(keychain).arg(device_key).arg(base)
        .env_remove("NODE_OPTIONS").stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().ok()
}

pub fn feedback_keychain(action: &str, secret: Option<&str>) -> Result<Option<Vec<u8>>, String> {
    profile_keychain(&Runtime::load()?.keychain, b"feishu-feedback:", action, secret)
}

pub(crate) fn company_keychain(action: &str, secret: Option<&str>) -> Result<Option<Vec<u8>>, String> {
    let helper = match crate::update::bundled_ubuntu().and_then(|dir| dir.parent().map(|p| p.join("keychain"))) {
        Some(helper) => helper.to_string_lossy().into_owned(),
        None => Runtime::load()?.keychain,
    };
    profile_keychain(&helper, b"duodian-company-login:", action, secret)
}

fn profile_keychain(helper: &str, scope: &[u8], action: &str, secret: Option<&str>) -> Result<Option<Vec<u8>>, String> {
    let profile = crate::account_profile::base().canonicalize().map_err(|_| "找不到多点终端本机配置。")?;
    let mut account = Sha256::new();
    account.update(scope);
    account.update(profile.as_os_str().as_encoded_bytes());
    keychain(helper, action, &format!("{:x}", account.finalize()), secret)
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

pub const UBUNTU: &str = "vm:ubuntu";

pub fn ubuntu_available() -> bool {
    cfg!(target_os = "macos") && Runtime::load().ok().and_then(|r| r.ubuntu)
        .is_some_and(|file| Path::new(&file).is_absolute() && Path::new(&file).is_file())
}

#[derive(Deserialize)]
struct ProxyGate { connected: bool, ip: Option<std::net::IpAddr>, error: Option<String> }

fn read_proxy_gate(args: &[&str]) -> Option<ProxyGate> {
    run_ubuntu_setup("proxy-status", args, None, None).ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
}

pub(crate) fn wait_for_proxy(assigned: std::net::IpAddr) -> Result<(), String> {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    loop {
        if let Some(gate) = read_proxy_gate(&[]) {
            if gate.connected && gate.ip == Some(assigned) { return Ok(()) }
            if let Some(error) = gate.error { return Err(error) }
        }
        if std::time::Instant::now() >= deadline { break }
        std::thread::sleep(std::time::Duration::from_secs(1));
    }
    Err(format!("代理出口 IP {assigned} 验证超时。"))
}

pub(crate) fn ubuntu_proxy_status(assigned: Option<std::net::IpAddr>, revision: u64) -> Value {
    // Only the status bar may multiplex. Startup and reconnect gates always use fresh SSH.
    let gate = read_proxy_gate(&["display", &revision.to_string()]);
    let status = match gate {
        Some(gate) if gate.ip != assigned => "代理配置不一致",
        Some(ProxyGate { connected: true, ip: Some(ip), .. }) =>
            return json!({ "connected": true, "label": format!("虚拟环境当前 IP：{ip}") }),
        Some(_) if assigned.is_none() => "未分配代理 IP",
        Some(_) => "代理离线",
        None => "代理状态未知",
    };
    let label = assigned.map_or_else(|| status.to_string(), |ip| format!("{status} · 分配 IP {ip}"));
    json!({ "connected": false, "label": label })
}

/// All windows share this launch. Keep the desktop work off the UI and proxy
/// polling threads, and never reopen Cindy after the user closes it.
pub(crate) fn restore_cindy_once(cx: &gpui::App) {
    static RESTORE: std::sync::Once = std::sync::Once::new();
    RESTORE.call_once(|| {
        cx.background_executor().spawn(async {
            if let Err(error) = run_ubuntu_setup("desktop", &["start-cindy"], None, None) {
                tracing::warn!("Cindy post-update startup: {error}");
            }
        }).detach();
    });
}

/// Enterprise login uses the bundled helper; only unpackaged development uses the staged runtime.
pub(crate) fn ubuntu_setup(action: &str, private_input: Option<&[u8]>) -> Result<(), String> {
    run_ubuntu_setup(action, &[], private_input, None).map(drop)
}

pub(crate) fn select_profile(account: &[u8]) -> Result<bool, String> {
    let raw = run_ubuntu_setup("select-account", &[], Some(account), None)?;
    let chosen: std::path::PathBuf = serde_json::from_slice(&raw).map_err(|_| "无法识别当前账号的工作区。")?;
    Ok(chosen == crate::mods::app_dir().canonicalize().map_err(|_| "找不到当前工作区。")?)
}

pub(crate) fn boot_for_account(profile: &str, guest: &str) -> Result<(), String> {
    run_ubuntu_setup("boot", &[profile, guest], None, None).map(drop)
}

pub(crate) const WAIT_FOR_PROXY: &str = "等待虚拟环境配置锁";

fn proxy_operation(code: &str) -> Option<&'static str> {
    Some(match code {
        "guest-connect" => "连接虚拟机",
        "claude-token" => "设置 Claude 登录凭据",
        "firewall-check" => "检查网络保护组件",
        "firewall-install" => "安装网络保护组件",
        "firewall-verify" => "验证虚拟机防火墙",
        "assignment-check" => "核对账号分配的出口 IP",
        "node-resolve" => "解析代理节点地址",
        "config-check" => "检查已有代理配置",
        "proxy-prepare" => "准备代理服务",
        "kernel-install" => "安装代理内核",
        "proxy-apply" => "应用代理配置",
        _ => return None,
    })
}

pub(crate) fn configure_proxy(account: &[u8], progress: std::sync::mpsc::Sender<&'static str>) -> Result<(), String> {
    run_ubuntu_setup("account-proxy", &[], Some(account), Some(progress)).map(drop)
}

pub(crate) fn ubuntu_put_image(path: &Path) -> Result<String, String> {
    let raw = run_ubuntu_setup("paste-image", &[path.to_str().ok_or("无法读取图片路径。")?], None, None)?;
    serde_json::from_slice(&raw).map_err(|_| "未收到虚拟机内的图片路径。".into())
}

fn run_ubuntu_setup(action: &str, args: &[&str], private_input: Option<&[u8]>,
    progress: Option<std::sync::mpsc::Sender<&'static str>>) -> Result<Vec<u8>, String> {
    let (node, script) = if let Some(dir) = crate::update::bundled_ubuntu() {
        (dir.join("node-runtime/bin/node"), dir.join("vm.mjs"))
    } else {
        let runtime = Runtime::load()?;
        (runtime.node.into(), runtime.ubuntu.ok_or("缺少 Ubuntu 运行组件。")?.into())
    };
    let mut child = crate::spawn::detached_command(&node)
        .arg(script).arg(crate::mods::app_dir()).arg(action).args(args)
        .env_remove("NODE_OPTIONS")
        .stdin(if private_input.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped()).stderr(if progress.is_some() { Stdio::null() } else { Stdio::piped() }).spawn()
        .map_err(|_| "无法启动 Ubuntu 运行组件。")?;
    let wrote = match (private_input, child.stdin.take()) {
        (Some(input), Some(mut pipe)) => pipe.write_all(input).is_ok(),
        (None, _) => true,
        _ => false,
    };
    if let Some(progress) = progress {
        let mut operation = WAIT_FOR_PROXY;
        for line in BufReader::new(child.stdout.take().expect("piped helper stdout")).lines().map_while(Result::ok) {
            if let Some(label) = proxy_operation(&line) {
                operation = label;
                let _ = progress.send(label);
            }
        }
        return match child.wait().ok().and_then(|status| status.code()) {
            Some(0) if wrote => Ok(Vec::new()),
            Some(75) => Err("另一项虚拟环境操作仍在进行，请稍后重试。".into()),
            Some(124) => Err(format!("{operation}超时，请重试。")),
            _ => Err(format!("{operation}失败，请重试。")),
        }
    }
    let result = child.wait_with_output().map_err(|_| "无法获取 Ubuntu 运行状态。")?;
    if wrote && result.status.success() { return Ok(result.stdout) }
    if action == "select-account" { return Err("无法选择此账号的虚拟环境，请检查账号名称和已有虚拟机状态后重试。".into()) }
    if private_input.is_some() { return Err("代理配置失败，请重试或联系管理员检查下发的配置。".into()) }
    let message = String::from_utf8_lossy(&result.stderr);
    Err(message.lines().rev().find(|line| !line.trim().is_empty()).unwrap_or("环境准备失败，请重试。").chars().take(240).collect())
}

/// Only the signed runtime decides which account's SSH configuration to use.
pub(crate) fn vm_desktop(operation: &str) -> Result<Value, String> {
    let reply = run_ubuntu_setup("desktop", &[operation], None, None)?;
    serde_json::from_slice(&reply).map_err(|_| "无法读取虚拟机桌面状态。".to_owned())
}

pub(crate) fn image_needs_account() -> bool {
    std::fs::read(crate::mods::app_dir().join("ubuntu/state.json")).ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .is_some_and(|state| state["imageConfigPending"] == true)
}

pub fn ubuntu_ready() -> bool {
    std::fs::read(crate::mods::app_dir().join("ubuntu/state.json")).ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .is_some_and(|state| state["ready"] == true)
}

fn ubuntu_launcher(action: &str, folder: &str) -> Result<Vec<String>, String> {
    if !ubuntu_ready() { return Err("请先完成 Ubuntu 初始化。".into()) }
    let runtime = Runtime::load()?;
    let script = runtime.ubuntu.ok_or("缺少 Ubuntu 运行组件。")?;
    let profile = crate::mods::app_dir().to_string_lossy().into_owned();
    Ok(vec![runtime.node, script, profile, action.into(), folder.into()])
}

pub(crate) fn reopened_ubuntu_terminal(folder: &str) -> Result<Vec<String>, String> {
    ubuntu_launcher("reopen-shell", folder)
}

// A pane and its old terminal must both match the pre-shutdown checkpoint.
// hc may have already aged out a finished terminal when the app reopens.
pub(crate) fn memory_restart_closed(entry: &Value, address: &str, record: Option<&Value>) -> bool {
    if entry["terminal"].as_str() != Some(address) { return false }
    let Some(since) = entry["since"].as_u64() else { return false };
    let Some(record) = record else { return true };
    let Some(at) = record["finished_ms"].as_u64() else { return false };
    if record["reason"] != "exited" || at < since { return false }
    // A guest shell can exit cleanly during shutdown. SSH can also report a
    // transport failure a little after Lima returns from its stop command.
    entry["until"].as_u64().is_none_or(|until|
        at <= until || (record["exit_code"] == 255 && at <= until.saturating_add(30_000)))
}

pub fn ubuntu_terminal(folder: &str, argv: Option<Vec<String>>, task: Option<&str>) -> Result<Vec<String>, String> {
    let mut launch = ubuntu_launcher("shell", folder)?;
    if let Some(mut argv) = argv.filter(|v| !v.is_empty()) {
        argv.extend(task.filter(|s| !s.trim().is_empty()).map(str::to_owned));
        launch.extend(crate::remote_shell::launch(argv));
    }
    Ok(launch)
}

/// The VM helper resolves the source shell's live guest cwd, which the Mac core
/// cannot see in its local SSH process. Keep that lookup off the GUI thread.
pub fn ubuntu_split(project: &str, source_local: bool, source: &str, target_local: bool, argv: Option<Vec<String>>) -> Result<Vec<String>, String> {
    let mut launch = ubuntu_launcher("split-shell", project)?;
    launch.extend([if source_local { "host" } else { "guest" }.into(), source.into(),
        if target_local { "host" } else { "guest" }.into()]);
    if let Some(cmd) = argv.filter(|cmd| !cmd.is_empty()) {
        launch.extend(if target_local { cmd } else { crate::remote_shell::launch(cmd) });
    }
    Ok(launch)
}

pub fn removed_workspaces(model: &crate::model::Model) -> Vec<String> {
    model.spaces.iter().filter(|space| space.lan_host().is_some()).map(|space| space.id.clone()).collect()
}

// A company workspace ran its SSH viewers in the local core. Detaching those
// clients leaves the remote hc sessions and any explicit local splits alive.
pub fn legacy_viewers(space: &crate::model::Space) -> impl Iterator<Item = &str> {
    space.tabs.iter().flat_map(|tab| tab.root.terminals()).filter(|pane| !pane.local_terminal)
        .filter_map(|pane| pane.terminal()).filter(|addr| !addr.contains('/'))
}

// A recovered layout may refer to a local shell or a terminal ID that has been reused.
pub fn is_legacy_viewer(record: &Value, space: &str, runtime: &Path) -> bool {
    let Some(script) = record["argv"][1].as_str().map(Path::new) else { return false };
    let Some(dir) = script.parent() else { return false };
    record["labels"]["herdr.space"].as_str() == Some(space)
        && script.file_name().is_some_and(|name| name == "workspace.mjs")
        && (dir == runtime || dir.parent() == Some(runtime)
            && dir.file_name().and_then(|name| name.to_str()).is_some_and(|name| name.starts_with("release-")))
}

pub fn archive_workspaces(model: &crate::model::Model) {
    if model.spaces.is_empty() { return; }
    let mut document: crate::mirror::Document = crate::mods::shared(DETACHED)
        .and_then(|data| serde_json::from_value(data).ok()).unwrap_or_default();
    document.spaces.retain(|entry| model.space(&entry.id).is_none());
    document.spaces.extend(crate::mirror::Document::capture(model, None).spaces);
    crate::mods::set_shared(DETACHED.into(), json!(document));
}

pub fn archived_space_ids() -> HashSet<String> {
    crate::mods::shared(DETACHED).and_then(|d| d["spaces"].as_array().map(|rows| rows.iter()
        .filter_map(|s| s["id"].as_str().map(str::to_owned)).collect())).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    #[test]
    fn memory_restart_matches_the_old_terminal_and_shutdown_time() {
        let entry = serde_json::json!({"terminal":"t2","since":100,"until":200});
        let exit = |at, code| serde_json::json!({"reason":"exited","finished_ms":at,"exit_code":code});
        assert!(super::memory_restart_closed(&entry, "t2", Some(&exit(120, 255))));
        assert!(super::memory_restart_closed(&entry, "t2", None));
        assert!(!super::memory_restart_closed(&entry, "t5", Some(&exit(120, 255))));
        assert!(!super::memory_restart_closed(&entry, "t2", Some(&exit(99, 255))));
        assert!(!super::memory_restart_closed(&entry, "t2", Some(&exit(60000, 255))));
        assert!(super::memory_restart_closed(&entry, "t2", Some(&exit(120, 0))));
        assert!(!super::memory_restart_closed(&entry, "t2", Some(&exit(201, 0))));
    }

    use super::*;

    #[test]
    fn migration_only_detaches_a_viewer_from_its_original_workspace_and_profile() {
        let runtime = Path::new("/profile/runtime");
        let record = |script: &str| json!({
            "argv": ["/bin/node", script],
            "labels": {"herdr.space": "project"}
        });
        let viewer = record("/profile/runtime/release-0.1.18/workspace.mjs");
        assert!(is_legacy_viewer(&viewer, "project", runtime));
        assert!(!is_legacy_viewer(&viewer, "other", runtime));
        assert!(!is_legacy_viewer(&record("/project/workspace.mjs"), "project", runtime));
        assert!(!is_legacy_viewer(&record("/profile/runtime/ubuntu/vm.mjs"), "project", runtime));
    }
}
