//! The fork's signed macOS release channel. It never uses the upstream app feed.
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::Deserialize;
use std::path::{Path, PathBuf};
use std::process::Command;

mod feed;
use feed::Feed;

const BUNDLE: &str = "多点终端.app";
const IDENTIFIER: &str = "dev.herdr.lan.zh";
const PREVIEW_IDENTIFIER: &str = "dev.herdr.lan.zh.preview";
const CHANNEL: &str = "duodian-terminal";
const CONFIG: &str = "duodian-update.json";
const KEY: &str = "duodian-update.pem";

fn resources(root: &Path) -> PathBuf {
    root.join("Contents/Resources")
}

pub(super) fn is_install(root: &Path) -> bool {
    cfg!(target_os = "macos")
        && (root.file_name().is_some_and(|name| name == BUNDLE) || resources(root).join(CONFIG).is_file()
            || option_env!("DUODIAN_APP_VERSION").is_some())
}

#[derive(Deserialize, Eq, PartialEq)]
struct Settings {
    feed: String,
    #[serde(default)]
    preview: bool,
}

pub(super) struct Config {
    feed: Feed,
    key: Vec<u8>,
    preview: bool,
}

impl Config {
    fn load(root: &Path) -> Result<Self, String> {
        let resources = resources(root);
        let settings: Settings = serde_json::from_slice(&std::fs::read(resources.join(CONFIG)).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
        let feed = Feed::parse(&settings.feed).map_err(str::to_owned)?;
        let key = std::fs::read(resources.join(KEY)).map_err(|e| e.to_string())?;
        if key.is_empty() || key.len() > 8192 {
            return Err("多点终端更新公钥无效。".into());
        }
        Ok(Self { feed, key, preview: settings.preview })
    }

    fn verify_bundle(&self, app: &Path) -> Result<(), String> {
        super::run(Command::new("/usr/bin/codesign").args(["--verify", "--deep", "--strict"]).arg(app))?;
        let plist = app.join("Contents/Info.plist");
        let out = Command::new("/usr/bin/plutil").args(["-extract", "CFBundleIdentifier", "raw", "-o", "-"])
            .arg(&plist).output().map_err(|e| e.to_string())?;
        let identifier = if self.preview { PREVIEW_IDENTIFIER } else { IDENTIFIER };
        if !out.status.success() || String::from_utf8_lossy(&out.stdout).trim() != identifier {
            return Err("下载的软件包不是多点终端。".into());
        }
        let next = Self::load(app)?;
        if self.feed != next.feed || self.key != next.key || self.preview != next.preview {
            return Err("下载的软件包缺少匹配的多点终端更新或启动配置。".into());
        }
        let resources = resources(app);
        for file in [
            "duodian-launch.zsh", "lan-mod/main.js", "lan-mod/mod.json",
            "lan-runtime/ubuntu/firewall.tar.gz", "lan-runtime/ubuntu/mihomo-linux.gz", "lan-runtime/ubuntu/mihomo-guest.py", "lan-runtime/ubuntu/claude-environment.py",
            "lan-runtime/ubuntu/managed-network.mjs", "lan-runtime/ubuntu/kernels.json",
            "lan-runtime/ubuntu/mobile-relay.mjs", "lan-runtime/ubuntu/callback-forwards.mjs", "lan-runtime/ubuntu/live-share.mjs", "lan-runtime/ubuntu/directory-mappings.mjs", "lan-runtime/ubuntu/project-sftp.sb", "lan-runtime/ubuntu/sshfs.deb",
            "lan-runtime/ubuntu/account-store.mjs", "lan-runtime/ubuntu/identity.mjs", "lan-runtime/ubuntu/disk.mjs", "lan-runtime/ubuntu/memory.mjs", "lan-runtime/ubuntu/image-cache.mjs", "lan-runtime/ubuntu/image-update.mjs", "lan-runtime/ubuntu/ssh-access.mjs", "lan-runtime/ubuntu/ssh-agent.mjs", "lan-runtime/ubuntu/desktop-guest.py", "lan-runtime/ubuntu/vm.mjs", "lan-runtime/ubuntu/images.json", "lan-runtime/ubuntu/node-runtime/bin/node", "lan-runtime/ubuntu/lima/bin/limactl",
            "lan-runtime/keychain", "lan-runtime/keychain-source.sha256",
        ] {
            if !resources.join(file).is_file() {
                return Err(format!("下载的软件包缺少多点终端运行组件：{file}"));
            }
        }
        Ok(())
    }
}

pub(super) fn configured(root: &Path) -> bool {
    is_install(root) && Config::load(root).is_ok()
}

fn packaged(root: &Path) -> bool {
    is_install(root) && resources(root).join("duodian-launch.zsh").is_file()
}

pub(super) fn validate_stage(current: &Path, staged: &Path) -> Result<(), String> {
    Config::load(current)?.verify_bundle(staged)
}

#[derive(Deserialize)]
struct SignedRelease {
    payload: String,
    signature: String,
}

#[derive(Deserialize)]
struct Release {
    product: String,
    version: String,
    target: String,
    sha256: String,
}

fn curl() -> Command {
    let mut cmd = crate::spawn::command("/usr/bin/curl");
    cmd.args(["-fsSL", "--proto", "=https,file", "--proto-redir", "=https"]);
    cmd
}

fn valid_version(version: &str) -> bool {
    let parts: Vec<_> = version.split('.').collect();
    parts.len() == 3 && parts.iter().all(|part| {
        part.parse::<u64>().is_ok_and(|n| n.to_string() == *part)
    })
}

fn read_release(config: &Config, work: &Path) -> Result<Release, String> {
    let envelope = curl().args(["--connect-timeout", "6", "--max-time", "15", "--max-filesize", "65536"])
        .arg(config.feed.manifest_url())
        .output().map_err(|e| e.to_string())?;
    if !envelope.status.success() {
        return Err("无法读取多点终端更新源。".into());
    }
    let signed: SignedRelease = serde_json::from_slice(&envelope.stdout).map_err(|e| e.to_string())?;
    let payload = STANDARD.decode(signed.payload).map_err(|e| e.to_string())?;
    let signature = STANDARD.decode(signed.signature).map_err(|e| e.to_string())?;
    for (name, bytes) in [("payload", payload.as_slice()), ("signature", signature.as_slice()), ("public.pem", config.key.as_slice())] {
        std::fs::write(work.join(name), bytes).map_err(|e| e.to_string())?;
    }
    super::run(Command::new("/usr/bin/openssl").current_dir(work)
        .args(["dgst", "-sha256", "-verify", "public.pem", "-signature", "signature", "payload"]))
        .map_err(|_| "多点终端更新签名验证失败。".to_owned())?;
    serde_json::from_slice(&payload).map_err(|e| e.to_string())
}

pub(super) fn latest(root: &Path) -> Result<Option<super::AppRelease>, String> {
    let config = Config::load(root)?;
    let work = super::beside(root, ".feed");
    std::fs::create_dir_all(&work).map_err(|e| e.to_string())?;
    let result = read_release(&config, &work);
    let _ = std::fs::remove_dir_all(work);
    let release = result?;
    if release.product != CHANNEL || !valid_version(&release.version)
        || release.sha256.len() != 64 || !release.sha256.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Err("多点终端更新清单无效。".into());
    }
    if release.target != super::target() || !super::newer(&release.version, crate::APP_VERSION) {
        return Ok(None);
    }
    let url = config.feed.archive_url(&release.version, &release.target);
    Ok(Some(super::AppRelease { version: release.version, url, sha: release.sha256 }))
}

pub(super) fn unpack(root: &Path, release: &super::AppRelease, work: &Path, updater: &super::Updater) -> Result<PathBuf, String> {
    let config = Config::load(root)?;
    let tarball = work.join("app.tar.gz");
    updater.state.lock().unwrap().progress = Some(super::TransferProgress::Downloading {
        version: release.version.clone(), archive: tarball.clone(),
    });
    super::run(curl().args(["--connect-timeout", "10", "--speed-limit", "1", "--speed-time", "30",
        "--max-time", "600", "--max-filesize", "536870912", "-o"]).arg(&tarball).arg(&release.url))
        .map_err(|e| format!("更新包下载失败：{e}"))?;
    updater.state.lock().unwrap().progress = Some(super::TransferProgress::Verifying { version: release.version.clone() });
    let bytes = std::fs::read(&tarball).map_err(|e| e.to_string())?;
    if super::sha256(&bytes) != release.sha.to_ascii_lowercase() {
        return Err("多点终端安装包校验失败。".into());
    }
    super::run(Command::new("/usr/bin/tar").arg("-xzf").arg(&tarball).arg("-C").arg(work))?;
    let app = work.join(BUNDLE);
    config.verify_bundle(&app)?;
    Ok(app)
}

/// Keep the existing profile when LaunchServices opens a replaced bundle.
pub fn init_duodian_home() {
    let Some(root) = super::root().filter(|root| packaged(root)) else { return };
    if std::env::var_os("HERDR_APP_HOME").is_some_and(|value| !value.is_empty()) { return; }
    let support = crate::mods::home().join("Library/Application Support");
    let profile = if Config::load(&root).is_ok_and(|config| config.preview) {
        support.join("Duodian Preview")
    } else {
        root.parent().filter(|parent| parent.join("core-config").is_dir())
            .map(Path::to_path_buf).unwrap_or_else(|| support.join("Herdr LAN Workspace"))
    };
    // SAFETY: called once before any app threads start.
    unsafe { std::env::set_var("HERDR_APP_HOME", profile) };
}

pub fn prepare_duodian_launch() -> Result<(), String> {
    let root = super::root().filter(|root| packaged(root));
    let profile = crate::mods::app_dir();
    let base = crate::account_profile::base();
    if root.is_none() && (!cfg!(target_os = "macos") || !base.join("mods/lan-workspace/runtime.json").is_file()) {
        return Ok(())
    }
    std::fs::create_dir_all(&profile).map_err(|e| e.to_string())?;
    let profile = profile.canonicalize().map_err(|e| e.to_string())?;
    let socket_dir = crate::account_profile::socket_dir(&profile);
    let session = socket_dir.file_name().expect("socket directory has a name");
    // SAFETY: the app has not started the core or any app threads.
    unsafe {
        std::env::set_var("HC_SESSION", session);
        std::env::set_var("HC_SOCKET", socket_dir.join("core.sock"));
        std::env::set_var("XDG_CONFIG_HOME", profile.join("core-config"));
        std::env::set_var("XDG_STATE_HOME", profile.join("core-state"));
        std::env::set_var("HERDR_TELEMETRY", "off");
    }
    if let Some(root) = root {
        return super::run(Command::new("/bin/zsh").arg(resources(&root).join("duodian-launch.zsh"))
            .arg(profile).arg(socket_dir).arg(base));
    }
    #[cfg(target_os = "macos")]
    {
        // Source previews stage these same three files at the installation root.
        use std::os::unix::fs::{DirBuilderExt, MetadataExt};
        let mut dirs = std::fs::DirBuilder::new();
        dirs.recursive(true).mode(0o700);
        dirs.create(&socket_dir).map_err(|e| e.to_string())?;
        let meta = socket_dir.symlink_metadata().map_err(|e| e.to_string())?;
        if !meta.is_dir() || meta.uid() != unsafe { libc::geteuid() } || meta.mode() & 0o077 != 0 {
            return Err("无法打开此账号的工作台连接目录。".into());
        }
        let module = Path::new("mods/lan-workspace");
        for dir in [profile.join(module), profile.join("core-config"), profile.join("core-state")] {
            dirs.create(dir).map_err(|e| e.to_string())?;
        }
        if profile != base {
            for file in ["main.js", "mod.json", "runtime.json"] {
                let path = module.join(file);
                std::fs::copy(base.join(&path), profile.join(path)).map_err(|e| e.to_string())?;
            }
        }
    }
    Ok(())
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    use crate::update::{Action, UpdateMode, Updater};
    use serde_json::json;

    #[test]
    fn notify_offers_signed_release_before_fetching_archive() {
        let work = std::env::temp_dir().join(format!("duodian-notify-{}", std::process::id()));
        let app = work.join(BUNDLE);
        let feed = work.join("feed");
        let version = "99.0.0";
        let target = crate::update::target();
        std::fs::create_dir_all(resources(&app)).unwrap();
        let archive_dir = feed.join("app").join(version);
        std::fs::create_dir_all(&archive_dir).unwrap();
        let settings = json!({"feed": format!("file://{}", feed.display())});
        std::fs::write(resources(&app).join(CONFIG), settings.to_string()).unwrap();
        let openssl = |args: &[&str]| {
            let output = Command::new("/usr/bin/openssl").current_dir(&work).args(args).output().unwrap();
            assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
            output.stdout
        };
        openssl(&["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", "test-key"]);
        std::fs::write(resources(&app).join(KEY), openssl(&["pkey", "-in", "test-key", "-pubout"])).unwrap();
        let payload = json!({"product":CHANNEL,"version":version,"target":target,"sha256":"0".repeat(64)}).to_string();
        std::fs::write(work.join("payload"), &payload).unwrap();
        let signature = openssl(&["dgst", "-sha256", "-sign", "test-key", "payload"]);
        let manifest = feed.join("app/latest.json");
        let envelope = |payload: &str| json!({"payload": STANDARD.encode(payload), "signature": STANDARD.encode(&signature)}).to_string();
        std::fs::write(&manifest, envelope(&payload)).unwrap();

        let updater = Updater::default();
        updater.set_mode(UpdateMode::Notify);
        updater.state.lock().unwrap().checks = true;
        updater.check_app(&app, "file:///unused").unwrap();
        {
            let state = updater.state.lock().unwrap();
            assert_eq!(state.available_for_notification(), Some(version));
            assert!(!state.downloading && state.ready.is_none());
        }
        // The archive didn't exist during the check. A later download must verify it.
        std::fs::write(archive_dir.join(format!("duodian-{target}.tar.gz")), b"corrupt archive").unwrap();
        updater.download().unwrap();
        let Action::Download(release) = updater.next_action(std::time::Instant::now()) else { panic!("expected download") };
        assert_eq!(updater.stage(&app, "file:///unused", release, true).unwrap_err(), "多点终端安装包校验失败。");
        {
            let state = updater.state.lock().unwrap();
            assert!(!state.downloading && state.progress.is_none() && state.ready.is_none());
        }
        std::fs::write(&manifest, envelope(&payload.replace(version, "99.0.1"))).unwrap();
        assert_eq!(updater.check_app(&app, "file:///unused").unwrap_err(), "多点终端更新签名验证失败。");
        std::fs::remove_dir_all(work).unwrap();
    }
}
