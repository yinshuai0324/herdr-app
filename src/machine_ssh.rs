//! Password opt-in for native Herdr Core machine connections on macOS.

use serde::Deserialize;
use serde_json::Value;
use std::collections::HashSet;

const SAVED: &str = "ssh-machine.passwords";

#[derive(Deserialize)]
pub struct Machine {
    id: String,
    name: String,
    target: String,
    #[serde(default)]
    via: bool,
    #[serde(default)]
    temporary: bool,
}

impl Machine {
    fn supported(&self) -> bool {
        !self.via && !self.temporary && !self.id.is_empty() && !self.name.is_empty() && !self.name.starts_with('-')
            && !self.target.is_empty() && !self.target.starts_with('-')
            && !self.target.chars().any(|c| c.is_control() || c.is_whitespace())
    }
}

pub fn available() -> bool {
    cfg!(target_os = "macos") && crate::lan_workspace::keychain_path().is_ok()
}

/// Try each saved credential once while the core is waiting for manual login.
/// Losing the network again or updating the credential permits a new attempt.
pub fn reconnect(machines: &Value, attempted: &mut HashSet<(String, String)>) -> Vec<Machine> {
    pending(machines, crate::mods::shared(SAVED).as_ref(), attempted)
}

fn pending(machines: &Value, saved: Option<&Value>, attempted: &mut HashSet<(String, String)>) -> Vec<Machine> {
    let Some(Value::Object(saved)) = saved else {
        attempted.clear();
        return Vec::new();
    };
    let mut waiting = HashSet::new();
    let mut todo = Vec::new();
    for row in machines["machines"].as_array().into_iter().flatten() {
        let Ok(machine) = serde_json::from_value::<Machine>(row.clone()) else { continue };
        let Some(entry) = saved.get(&machine.id) else { continue };
        if entry["target"] != machine.target || !machine.supported() { continue; }
        let Some(revision) = entry["revision"].as_str() else { continue };
        let key = (machine.id.clone(), revision.to_owned());
        if row["state"] == "needs_login" {
            waiting.insert(key.clone());
            if attempted.insert(key) { todo.push(machine); }
        } else if row["state"] == "connecting" {
            waiting.insert(key);
        }
    }
    attempted.retain(|key| waiting.contains(key));
    todo
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn retries_only_opted_in_password_hosts_and_preserves_native_authentication() {
        let saved = json!({
            "regular": {"target":"dev@known", "revision":"saved"},
            "via": {"target":"custom", "revision":"saved"},
            "changed-target": {"target":"other", "revision":"saved"}
        });
        let snapshot = |state| json!({"machines":[
            {"id":"regular","name":"known","target":"dev@known","state":state},
            {"id":"key-only","name":"key-only","target":"other","state":"needs_login"},
            {"id":"via","name":"via","target":"custom","state":"needs_login","via":true},
            {"id":"changed-target","name":"changed","target":"different","state":"needs_login"}
        ]});
        let mut attempted = HashSet::new();
        let mut check = |state| pending(&snapshot(state), Some(&saved), &mut attempted).into_iter()
            .map(|m| m.name).collect::<Vec<_>>();
        assert_eq!(check("needs_login"), ["known"]);
        assert!(check("connecting").is_empty());
        assert!(check("needs_login").is_empty());
        assert!(check("connected").is_empty());
        assert_eq!(check("needs_login"), ["known"]);
    }
}

#[cfg(not(target_os = "macos"))]
pub fn set(_machine: Machine, _password: Option<String>) -> Result<(), String> {
    Err("这台电脑不支持保存 SSH 密码。".into())
}

#[cfg(not(target_os = "macos"))]
pub fn login(_machine: Machine) -> Result<(), String> {
    Err("这台电脑不支持保存 SSH 密码。".into())
}

#[cfg(target_os = "macos")]
pub use mac::{login, set};

#[cfg(target_os = "macos")]
mod mac {
    use super::*;
    use serde_json::json;
    use sha2::{Digest, Sha256};
    use std::fs::{self, File};
    use std::io;
    use std::os::fd::FromRawFd;
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::process::CommandExt;
    use std::path::PathBuf;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    const SSH: &str = "/usr/bin/ssh";
    const OPTIONS: &[&str] = &["-o", "StrictHostKeyChecking=yes", "-o", "PreferredAuthentications=password",
        "-o", "NumberOfPasswordPrompts=1", "-o", "ConnectTimeout=8"];
    const ASKPASS: &str = r#"#!/bin/sh
[ "$#" = 1 ] && [ "$1" = "$DUODIAN_SSH_PROMPT" ] || exit 1
record=$("$DUODIAN_SSH_KEYCHAIN" get "$DUODIAN_SSH_ACCOUNT") || exit 1
binding=$(printf '%s' "$record" | /usr/bin/plutil -extract binding raw -o - -- -) || exit 1
[ "$binding" = "$DUODIAN_SSH_BINDING" ] || exit 1
printf '%s' "$record" | /usr/bin/plutil -extract password raw -o - -- -
"#;
    const SSH_LOGIN: &str = r#"#!/bin/sh
previous=
last=
for arg; do previous=$last; last=$arg; done
if [ "$previous" = "$DUODIAN_SSH_TARGET" ] && [ "$last" = exit ]; then
  export SSH_ASKPASS="$DUODIAN_SSH_ASKPASS" SSH_ASKPASS_REQUIRE=force
  exec /usr/bin/ssh -o StrictHostKeyChecking=yes -o PreferredAuthentications=password -o NumberOfPasswordPrompts=1 -o ConnectTimeout=8 "$@"
fi
# A ProxyJump may use a different user and host.
unset SSH_ASKPASS
export SSH_ASKPASS_REQUIRE=never
exec /usr/bin/ssh -o BatchMode=yes "$@"
"#;

    fn account(machine: &Machine) -> String {
        format!("{:x}", Sha256::digest(json!(["native-machine-ssh", crate::mods::app_dir(),
            machine.id, machine.target]).to_string()))
    }

    struct Credentials {
        helper: String,
        binding: String,
        prompt: String,
    }

    impl Credentials {
        fn for_machine(machine: &Machine) -> Result<Self, String> {
            if !machine.supported() { return Err("此主机不支持保存 SSH 密码。".into()); }
            let helper = crate::lan_workspace::keychain_path()?;
            let mut command = crate::spawn::command(SSH);
            command.args(["-G", "--", &machine.target]);
            let bytes = run(command, true)?;
            let options = String::from_utf8_lossy(&bytes);
            let get = |key| options.lines().filter_map(|line| line.split_once(' '))
                .find_map(|(name, value)| (name == key).then_some(value));
            let (Some(user), Some(host), Some(port)) = (get("user"), get("hostname"), get("port")) else {
                return Err("无法读取此主机的 SSH 配置。".into());
            };
            let binding = json!([user, host, port]).to_string();
            // OpenSSH's password authentication writes this exact prompt.
            let prompt = format!("{}@{}'s password: ", prefix(user, 30), prefix(host, 128));
            Ok(Self { helper, binding, prompt })
        }

        fn env(&self, command: &mut Command, account: &str) {
            command.env("DUODIAN_SSH_KEYCHAIN", &self.helper)
                .env("DUODIAN_SSH_ACCOUNT", account)
                .env("DUODIAN_SSH_BINDING", &self.binding)
                .env("DUODIAN_SSH_PROMPT", &self.prompt)
                .env("SSH_ASKPASS_REQUIRE", "force")
                .env("LC_ALL", "C");
        }
    }

    fn prefix(value: &str, limit: usize) -> &str {
        &value[..value.char_indices().take_while(|(i, c)| i + c.len_utf8() <= limit)
            .last().map_or(0, |(i, c)| i + c.len_utf8())]
    }

    pub fn set(machine: Machine, password: Option<String>) -> Result<(), String> {
        let helper = crate::lan_workspace::keychain_path()?;
        let account = account(&machine);
        let Some(password) = password else {
            return crate::lan_workspace::keychain(&helper, "forget", &account, None).map(|_| ());
        };
        if password.is_empty() || password.len() > 1024 || password.contains(['\r', '\n', '\0']) {
            return Err("请输入有效的 SSH 密码。".into());
        }
        let credentials = Credentials::for_machine(&machine)?;
        let bin = private_ssh()?;
        let mut nonce = [0u8; 16];
        // SAFETY: nonce provides 16 bytes of writable storage.
        unsafe { libc::arc4random_buf(nonce.as_mut_ptr().cast(), nonce.len()) };
        let pending = format!("{:x}", Sha256::digest(nonce));
        let record = json!({ "binding": credentials.binding, "password": password }).to_string();
        crate::lan_workspace::keychain(&helper, "save", &pending, Some(&record))?;
        let mut command = crate::spawn::command(SSH);
        command.args(OPTIONS).args(["-S", "none", "-o", "ControlMaster=no", "-o", "BatchMode=no",
                "-T", "--", &machine.target, "exit"])
            .env("SSH_ASKPASS", bin.join("askpass"));
        credentials.env(&mut command, &pending);
        let result = run(command, false).map_err(|_| "无法验证 SSH 密码。请核对密码，并确认此主机的公钥已在 SSH 中受信任。".to_owned());
        let _ = crate::lan_workspace::keychain(&helper, "forget", &pending, None);
        result?;
        crate::lan_workspace::keychain(&helper, "save", &account, Some(&record)).map(|_| ())
    }

    fn private_ssh() -> Result<PathBuf, String> {
        static BIN: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _lock = BIN.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let bin = crate::mods::app_dir().join("runtime/ssh-password-bin");
        fs::create_dir_all(&bin).and_then(|()| fs::set_permissions(&bin, fs::Permissions::from_mode(0o700)))
            .map_err(|e| e.to_string())?;
        for (name, script) in [("ssh", SSH_LOGIN), ("askpass", ASKPASS)] {
            let path = bin.join(name);
            if fs::read(&path).ok().as_deref() != Some(script.as_bytes()) {
                crate::persist::write_atomic(&path, script).map_err(|e| e.to_string())?;
            }
            fs::set_permissions(path, fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?;
        }
        Ok(bin)
    }

    pub fn login(machine: Machine) -> Result<(), String> {
        let credentials = Credentials::for_machine(&machine)?;
        let bin = private_ssh()?;
        let path = std::env::join_paths(std::iter::once(bin.clone())
            .chain(std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())))
            .map_err(|e| e.to_string())?;
        let (_master, tty) = pty()?;
        let mut command = crate::spawn::command(crate::core_bin::path());
        command.args(["machine", "login", &machine.name, "--json"])
            .env("PATH", path)
            .env_remove("HC_SSH")
            .env("DUODIAN_SSH_TARGET", &machine.target)
            .env("DUODIAN_SSH_ASKPASS", bin.join("askpass"));
        credentials.env(&mut command, &account(&machine));
        command.stdin(tty.try_clone().map_err(|e| e.to_string())?).stderr(tty);
        run_with_stdio(command, false).map(|_| ())
    }

    fn pty() -> Result<(File, File), String> {
        let (mut master, mut slave) = (-1, -1);
        // SAFETY: openpty fills the two file descriptors when successful.
        if unsafe { libc::openpty(&mut master, &mut slave, std::ptr::null_mut(),
            std::ptr::null_mut(), std::ptr::null_mut()) } != 0
        {
            return Err(io::Error::last_os_error().to_string());
        }
        // SAFETY: these are newly owned descriptors. Only the explicit
        // stdin/stderr copies belong in the login subprocess.
        unsafe {
            libc::fcntl(master, libc::F_SETFD, libc::FD_CLOEXEC);
            libc::fcntl(slave, libc::F_SETFD, libc::FD_CLOEXEC);
            Ok((File::from_raw_fd(master), File::from_raw_fd(slave)))
        }
    }

    fn run(mut cmd: Command, capture: bool) -> Result<Vec<u8>, String> {
        cmd.stdin(Stdio::null()).stderr(Stdio::null());
        run_with_stdio(cmd, capture)
    }

    fn run_with_stdio(mut cmd: Command, capture: bool) -> Result<Vec<u8>, String> {
        cmd.stdout(if capture { Stdio::piped() } else { Stdio::null() }).process_group(0);
        let mut child = cmd.spawn().map_err(|e| e.to_string())?;
        let output = child.stdout.take().map(|mut stdout| std::thread::spawn(move || {
            use std::io::Read;
            let mut bytes = Vec::new();
            let _ = (&mut stdout).take(128 * 1024).read_to_end(&mut bytes);
            bytes
        }));
        let until = Instant::now() + Duration::from_secs(24);
        loop {
            match child.try_wait().map_err(|e| e.to_string())? {
                Some(status) if status.success() => return Ok(output.and_then(|reader| reader.join().ok()).unwrap_or_default()),
                Some(_) => return Err("SSH 登录失败。".into()),
                None if Instant::now() < until => std::thread::sleep(Duration::from_millis(50)),
                None => {
                    // SAFETY: kill only the process group created for this command.
                    unsafe { libc::kill(-(child.id() as libc::pid_t), libc::SIGKILL) };
                    let _ = child.wait();
                    return Err("SSH 登录超时。".into());
                }
            }
        }
    }
}
