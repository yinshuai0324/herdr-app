//! Resolve the workbench home before starting threads. The selector is only a
//! routing hint; onboarding still verifies the Keychain session and backend.
use serde::Deserialize;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

static BASE: OnceLock<PathBuf> = OnceLock::new();

pub(crate) fn base() -> PathBuf {
    BASE.get().cloned().unwrap_or_else(crate::mods::app_dir)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Registry { active: Option<String>, legacy_owner: Option<String> }

fn valid_guest(user: &str) -> bool {
    let bytes = user.as_bytes();
    (1..=32).contains(&bytes.len()) && (bytes[0].is_ascii_lowercase() || bytes[0] == b'_')
        && bytes.iter().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'-'))
        && !matches!(user, "root" | "duodian-mihomo" | "duodian-probe")
}

// Each email owns a separate disk. Its internal profile key stays stable,
// while the actual login on that disk can use the same short name as another VM.
pub(crate) fn guest_login(email: &str, profile: &str) -> String {
    use sha2::{Digest, Sha256};
    let hash = format!("{:x}", Sha256::digest(email.as_bytes()));
    if !profile.ends_with(&format!("-{}", &hash[..16])) {
        return profile.to_owned(); // Previously bound, explicitly named Linux account.
    }
    guest_from_email(email)
}

// Names already used by the Ubuntu base image or by this app's own guest services.
fn reserved(name: &str) -> bool {
    matches!(name, "daemon" | "bin" | "sys" | "sync" | "games" | "man" | "lp" | "mail" |
        "news" | "uucp" | "proxy" | "www-data" | "backup" | "list" | "irc" | "_apt" | "nobody" | "nogroup" |
        "dhcpcd" | "messagebus" | "sshd" | "pollinate" | "postgres" | "ubuntu" | "admin" | "sudo" | "adm" |
        "tty" | "disk" | "kmem" | "dialout" | "fax" | "voice" | "cdrom" | "floppy" | "tape" | "audio" | "dip" |
        "operator" | "src" | "shadow" | "utmp" | "video" | "sasl" | "plugdev" | "staff" | "users" | "input" |
        "sgx" | "kvm" | "render" | "lxd" | "_ssh" | "netdev") || name.starts_with("systemd-")
}

// The short Linux name this email always gets, avoiding those pre-existing
// system users and privileged groups in the Ubuntu base image.
fn guest_from_email(email: &str) -> String {
    let local = email.split('@').next().unwrap_or("");
    let name: String = local.chars().map(|c| if c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' { c } else { '-' })
        .take(32).collect();
    let name = name.trim_matches('-');
    if !valid_guest(name) || reserved(name) { "developer".into() } else { name.into() }
}

// The Linux account inside a delivered 开户 disk. The operator and the recipient
// run this on their own machine with the same login reply, so the packaged name
// usually already matches and the first boot needs no account rename.
pub(crate) fn guest_user(email: &str, username: Option<&str>) -> String {
    let name = username.unwrap_or("").trim();
    if valid_guest(name) && !reserved(name) { return name.to_owned() }
    guest_from_email(email)
}

// Called under company-login.lock, after /config confirms the account.
pub(crate) fn bind_email(base: &Path, email: &str, legacy: Option<&str>) -> std::io::Result<String> {
    use sha2::{Digest, Sha256};
    use std::{collections::BTreeMap, fs, io};
    let dir = base.join("ubuntu");
    fs::create_dir_all(&dir)?;
    let path = dir.join("email-profiles.json");
    let mut owners: BTreeMap<String, String> = match fs::read(&path) {
        Ok(raw) => serde_json::from_slice(&raw)?,
        Err(e) if e.kind() == io::ErrorKind::NotFound => BTreeMap::new(),
        Err(e) => return Err(e),
    };
    let key = format!("{:x}", Sha256::digest(email.as_bytes()));
    if let Some(name) = owners.get(&key) {
        if !valid_guest(name) { return Err(io::Error::other("无效的虚拟机账号记录")) }
        return Ok(name.clone());
    }
    let registry: Option<Registry> = match fs::read(dir.join("accounts.json")) {
        Ok(raw) => Some(serde_json::from_slice(&raw)?),
        Err(e) if e.kind() == io::ErrorKind::NotFound => None,
        Err(e) => return Err(e),
    };
    let bound = |name: &str| owners.values().any(|existing| existing == name);
    let name = if let Some(name) = legacy.filter(|n| valid_guest(n) && !bound(n)) {
        name.to_owned()
    } else {
        let local = email.split('@').next().unwrap_or("");
        let prefix = if valid_guest(local) { &local[..local.len().min(15)] } else { "user" };
        let name = format!("{prefix}-{}", &key[..16]);
        if bound(&name) || base.join("accounts").join(&name).try_exists()? || registry.as_ref()
            .is_some_and(|r| r.active.as_ref() == Some(&name) || r.legacy_owner.as_ref() == Some(&name)) {
            return Err(io::Error::other("虚拟机账号已被占用"));
        }
        name
    };
    owners.insert(key, name.clone());
    crate::persist::write_atomic(&path, serde_json::to_vec(&owners)?)?;
    Ok(name)
}

fn selected(base: &Path) -> PathBuf {
    let record = std::fs::read(base.join("ubuntu/accounts.json")).ok()
        .and_then(|b| serde_json::from_slice::<Registry>(&b).ok());
    if let Some(Registry { active: Some(user), legacy_owner }) = record {
        if valid_guest(&user) && legacy_owner.as_ref() != Some(&user) {
            return base.join("accounts").join(user);
        }
    }
    base.to_owned()
}

pub(crate) fn init() {
    if !cfg!(target_os = "macos") { return }
    let home = crate::mods::app_dir();
    // Commands started by a scoped workbench can inherit its environment.
    let root = std::env::var_os("DUODIAN_PROFILE_ROOT").map(PathBuf::from)
        .filter(|p| *p == home || home.parent() == Some(p.join("accounts").as_path())).unwrap_or(home);
    let root = root.canonicalize().unwrap_or(root);
    let chosen = selected(&root);
    let _ = BASE.set(root.clone());
    // Called from main before the GUI, executor and child processes exist.
    unsafe {
        std::env::set_var("DUODIAN_PROFILE_ROOT", root);
        std::env::set_var("HERDR_APP_HOME", chosen);
    }
}

pub(crate) fn socket_dir(profile: &Path) -> PathBuf {
    use sha2::{Digest, Sha256};
    let hash = format!("{:x}", Sha256::digest(profile.as_os_str().as_encoded_bytes()));
    PathBuf::from("/private/tmp").join(format!("herdr-lan-{}", &hash[..16]))
}

// Relaunch the same binary with the installation home (also works for a source
// preview). Wait for the old process to release its socket and finish saving.
pub(crate) fn reopen() -> Result<(), String> {
    use std::process::{Command, Stdio};
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let mut cmd = Command::new("/bin/sh");
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    cmd.args(["-c", "while kill -0 \"$1\" 2>/dev/null; do sleep 0.1; done; exec \"$2\"", "reopen-account"])
        .arg(std::process::id().to_string()).arg(exe).env("HERDR_APP_HOME", base())
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null())
        .spawn().map(|_| ()).map_err(|_| "无法打开该账号的工作区，请重新启动。".into())
}
