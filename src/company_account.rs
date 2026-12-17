//! Native client for the company login gateway. Responses and passwords stay in memory.
use serde::{Deserialize, Serialize};
use serde::de::DeserializeOwned;
use sha2::{Digest, Sha256};
use std::{io::Write, process::Stdio};

/// The only part of the authenticated session needed by the workbench.
pub(crate) struct SignedInUser {
    pub(crate) username: String,
    pub(crate) can_provision: bool,
    pub(crate) account_hash: String,
    pub(crate) delivery_pending: std::sync::Arc<std::sync::atomic::AtomicBool>,
    pub(crate) display_name: Option<String>,
    pub(crate) expected_ip: Option<std::net::IpAddr>,
}
impl gpui::Global for SignedInUser {}

/// Shared by every window. A new revision invalidates in-flight status probes.
#[derive(Default)]
pub(crate) struct ProxyReconnect {
    pub revision: u64,
    pub running: bool,
    pub error: Option<String>,
}
impl gpui::Global for ProxyReconnect {}

const BASE: &str = "https://public.duodian.cn/ys-account-hub-dkpv37/api/public/client";
const MAX_YAML: usize = 4 * 1024 * 1024;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Error {
    Invalid, Credentials, Disabled, Expired, Limited, Offline, Gateway, Response, Storage, Profile, GuestLogout,
}

impl Error {
    pub(crate) fn message(self) -> &'static str {
        match self {
            Self::Invalid => "请输入有效的邮箱和 1–128 个字符的密码。",
            Self::Credentials => "邮箱或密码错误。",
            Self::Disabled => "账号已禁用或已过期，请联系管理员。",
            Self::Expired => "登录已失效，请重新登录。",
            Self::Limited => "账号已锁定或请求过于频繁，请稍后再试。",
            Self::Offline => "无法连接公司登录服务，请检查网络后重试。",
            Self::Gateway => "公司登录网关暂不可用，请稍后重试。",
            Self::Response => "公司服务返回的数据有误，请联系管理员。",
            Self::Storage => "无法访问登录钥匙串，请解锁后重试。",
            Self::Profile => "无法读取或保存此邮箱的虚拟环境绑定，请检查本机工作区配置。",
            Self::GuestLogout => "无法断开当前虚拟环境，请重试。",
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Session {
    access_token: String,
    refresh_token: String,
    expires_in: u64,
    user: User,
    // Only populated locally after the server recognizes a pre-email session.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    legacy_guest: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct User {
    email: Option<String>,
    #[serde(rename = "username", skip_serializing)]
    username: Option<String>,
    #[serde(rename = "realName", skip_serializing)]
    real_name: Option<String>,
}

fn canonical_email(value: &str) -> Option<String> {
    let value = value.trim();
    let (local, domain) = value.split_once('@')?;
    (!local.is_empty() && !domain.is_empty() && !domain.contains('@') &&
        !value.chars().any(|c| c.is_whitespace() || c.is_control())).then(|| value.to_lowercase())
}

impl User {
    fn email(&self) -> Result<String, Error> {
        self.email.as_deref().and_then(canonical_email).ok_or(Error::Response)
    }
}

impl Session {
    fn check(&self) -> Result<(), Error> {
        if self.refresh_token.is_empty() || self.expires_in == 0
            || self.access_token.is_empty() || !self.access_token.bytes().all(|b| b.is_ascii_graphic()) {
            return Err(Error::Response);
        }
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Config {
    config_version: String,
    #[serde(default)]
    vm_transfer_pending: bool,
    user: User,
    accounts: Option<Vec<Subscription>>,
    proxies: Option<Vec<Proxy>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Subscription {
    service_type: Option<String>,
    sk: Option<String>,
}

impl Subscription {
    fn claude_token(self) -> Option<String> {
        let service = self.service_type?.trim().to_ascii_lowercase();
        if !matches!(service.as_str(), "claude" | "claude code" | "claudecode" | "claude-code" | "claude_code") {
            return None;
        }
        self.sk.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty())
    }
}

#[derive(Deserialize)]
struct Proxy { id: String, host: Option<String>, config: Option<String> }

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Network {
    #[serde(skip)]
    email: String,
    #[serde(skip)]
    received_guest: String,
    #[serde(skip)]
    pub(crate) delivery_pending: std::sync::Arc<std::sync::atomic::AtomicBool>,
    pub(crate) username: String, // Stable profile key used by the existing account registry.
    pub(crate) guest_username: String,
    #[serde(skip)]
    pub(crate) display_name: Option<String>,
    // Configuration fingerprint. Gateway access and refresh tokens stay on the Mac.
    token: String,
    claude_oauth_token: Option<String>,
    proxy_yaml: String,
    pub(crate) expected_ip: Option<std::net::IpAddr>,
}

impl Config {
    fn network(self, session: &Session, store: &impl Store) -> Result<Network, Error> {
        let email = self.user.email()?;
        if email != session.user.email()? || self.config_version.trim().is_empty() {
            return Err(Error::Response);
        }
        let (id, host, yaml) = self.proxies.unwrap_or_default().into_iter().find_map(|proxy| {
            proxy.config.filter(|s| !s.trim().is_empty()).map(|yaml| (proxy.id, proxy.host, yaml))
        }).unwrap_or_default();
        if yaml.len() > MAX_YAML { return Err(Error::Response) }
        let claude_oauth_token = self.accounts.unwrap_or_default().into_iter().find_map(Subscription::claude_token);
        let identity = serde_json::to_vec(&(&session.access_token, self.config_version, id)).map_err(|_| Error::Response)?;
        let display_name = self.user.real_name.as_deref().map(str::trim).filter(|name| !name.is_empty()).map(str::to_owned);
        let username = store.vm_user(&email, session.legacy_guest.as_deref())?;
        let guest_username = crate::account_profile::guest_login(&email, &username);
        let received_guest = crate::account_profile::guest_user(&email, self.user.username.as_deref());
        Ok(Network { email, username, guest_username, received_guest, display_name, claude_oauth_token,
            delivery_pending: std::sync::Arc::new(self.vm_transfer_pending.into()),
            token: format!("{:x}", Sha256::digest(identity)), proxy_yaml: yaml,
            expected_ip: host.and_then(|ip| ip.trim().parse().ok()) })
    }
}

// The public client API has no immutable user ID. Bind access to the existing
// verified login email, never a local VM name or a display name alone.
fn is_operator(email: &str, name: Option<&str>) -> bool {
    name == Some("尹帅") && format!("{:x}", Sha256::digest(email.as_bytes()))
        == "9903a3b15ffb5a92ff7f42a15737c3a4d84c3f40605c4ea176c62766ddb5dbf8"
}

pub(crate) fn may_provision(cx: &gpui::App) -> bool {
    cfg!(target_os = "macos") && cx.try_global::<SignedInUser>().is_some_and(|u| u.can_provision)
}

pub(crate) fn received_state(cx: &gpui::App) -> Option<&'static str> {
    let user = cx.try_global::<SignedInUser>()?;
    if !cfg!(target_os = "macos") { return None }
    let inbox = crate::account_profile::base().join(format!("received-{}", user.account_hash));
    let local = inbox.join("imported/receipt.json").is_file() || inbox.join("account-browser.json").is_file();
    match (local, user.delivery_pending.load(std::sync::atomic::Ordering::Relaxed)) {
        (true, true) => Some("local-pending"),
        (true, false) => Some("local"),
        (false, true) => Some("pending"),
        (false, false) => None,
    }
}

impl Network {
    pub(crate) fn account_hash(&self) -> String {
        format!("{:x}", Sha256::digest(self.email.as_bytes()))
    }

    pub(crate) fn can_provision(&self) -> bool {
        is_operator(&self.email, self.display_name.as_deref())
    }

    fn claude_digest(&self) -> Option<[u8; 32]> {
        self.claude_oauth_token.as_ref().map(|sk| Sha256::digest(sk.as_bytes()).into())
    }

    // The authenticated workbench starts one watcher. Only the digest lives between checks.
    pub(crate) fn watch_claude_token(&self, cx: &gpui::App) {
        let (email, owner) = (self.email.clone(), self.username.clone());
        watch_mobile_access(email.clone(), owner.clone(), cx);
        let mut applied = self.claude_digest();
        let pending = self.delivery_pending.clone();
        let executor = cx.background_executor().clone();
        cx.background_executor().spawn(async move {
            let interval = std::time::Duration::from_secs(60);
            let mut next_refresh = std::time::Instant::now() + interval;
            let mut configuring = false;
            loop {
                executor.timer(std::time::Duration::from_secs(3)).await;
                let needs_account = crate::lan_workspace::image_needs_account();
                let new_image = needs_account && !configuring;
                configuring = needs_account;
                if !new_image && std::time::Instant::now() < next_refresh { continue }
                if matches!(refresh_claude_token(&email, &owner, &mut applied, needs_account, &pending),
                    Ok(false) | Err(Error::Expired | Error::Disabled)) { break }
                next_refresh = std::time::Instant::now() + interval;
            }
        }).detach();
    }
}

// Only the signed-in workbench may lease its own guest terminals to the relay.
fn watch_mobile_access(email: String, owner: String, cx: &gpui::App) {
    let executor = cx.background_executor().clone();
    cx.background_executor().spawn(async move {
        let dir = crate::mods::app_dir().join("ubuntu");
        let mut worker: Option<std::process::Child> = None;
        let mut lock = None;
        let mut next_check = std::time::Instant::now();
        loop {
            executor.timer(std::time::Duration::from_secs(2)).await;
            let enabled = std::fs::read(dir.join("mobile-access")).ok()
                .and_then(|b| serde_json::from_slice::<String>(&b).ok()).as_ref() == Some(&owner);
            if !enabled {
                if let Some(mut p) = worker.take() { drop(p.stdin.take()); let _ = p.wait(); }
                lock = None;
                next_check = std::time::Instant::now();
                continue
            }
            if std::time::Instant::now() < next_check { continue }
            next_check = std::time::Instant::now() + std::time::Duration::from_secs(10);
            if lock.is_none() {
                lock = std::fs::File::options().write(true).create(true).truncate(false)
                    .open(dir.join("mobile-relay.lock")).ok().filter(|f| f.try_lock().is_ok());
            }
            if lock.is_none() { continue }
            let session = Keychain.load().ok().flatten()
                .filter(|s| s.user.email().ok().as_ref() == Some(&email));
            let Some(session) = session else {
                if let Some(mut p) = worker.take() { drop(p.stdin.take()); let _ = p.wait(); }
                lock = None;
                continue
            };
            if worker.as_mut().is_some_and(|p| p.try_wait().ok().flatten().is_some()) { worker = None }
            if worker.is_none() { worker = crate::lan_workspace::mobile_relay(&email, BASE); }
            if let Some(pipe) = worker.as_mut().and_then(|p| p.stdin.as_mut()) {
                if writeln!(pipe, "{}", session.access_token).is_err() {
                    if let Some(mut p) = worker.take() { drop(p.stdin.take()); let _ = p.wait(); }
                }
            }
        }
    }).detach();
}

fn refresh_claude_token(email: &str, owner: &str, applied: &mut Option<[u8; 32]>, configure_image: bool,
    pending: &std::sync::atomic::AtomicBool) -> Result<bool, Error> {
    let _lock = session_lock()?;
    // A different profile may now own the installation's Keychain entry.
    if !Keychain.load()?.is_some_and(|s| s.user.email().ok().as_deref() == Some(email)) { return Ok(false) }
    let Some(config) = (Client { base: BASE }).configuration(&Keychain)? else { return Ok(false) };
    if config.username != owner || config.email != email { return Ok(false) }
    use std::sync::atomic::Ordering::Relaxed;
    pending.store(config.delivery_pending.load(Relaxed), Relaxed);
    let digest = config.claude_digest();
    if configure_image {
        let payload = serde_json::to_vec(&config).map_err(|_| Error::Response)?;
        let (progress, _) = std::sync::mpsc::channel();
        crate::lan_workspace::configure_proxy(&payload, progress).map_err(|_| Error::Profile)?;
        *applied = digest;
    } else if digest != *applied {
        let payload = serde_json::to_vec(&serde_json::json!({
            "username": owner, "guestUsername": config.guest_username, "claudeOauthToken": config.claude_oauth_token,
        })).map_err(|_| Error::Response)?;
        crate::lan_workspace::ubuntu_setup("claude-token", Some(&payload)).map_err(|_| Error::Profile)?;
        *applied = digest;
    }
    Ok(true)
}

trait Store {
    fn vm_user(&self, email: &str, legacy: Option<&str>) -> Result<String, Error>;
    fn load(&self) -> Result<Option<Session>, Error>;
    fn save(&self, session: &Session) -> Result<(), Error>;
    fn forget(&self) -> Result<(), Error>;
}

struct Keychain;

impl Store for Keychain {
    fn vm_user(&self, email: &str, legacy: Option<&str>) -> Result<String, Error> {
        crate::account_profile::bind_email(&crate::account_profile::base(), email, legacy).map_err(|_| Error::Profile)
    }
    fn load(&self) -> Result<Option<Session>, Error> {
        let bytes = crate::lan_workspace::company_keychain("get", None).map_err(|_| Error::Storage)?;
        bytes.map(|b| serde_json::from_slice(&b).map_err(|_| Error::Storage)).transpose()
    }

    fn save(&self, session: &Session) -> Result<(), Error> {
        let secret = serde_json::to_string(session).map_err(|_| Error::Storage)?;
        crate::lan_workspace::company_keychain("save", Some(&secret)).map(|_| ()).map_err(|_| Error::Storage)
    }

    fn forget(&self) -> Result<(), Error> {
        let preference = crate::mods::app_dir().join("ubuntu/mobile-access");
        match std::fs::remove_file(preference) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(Error::Storage),
            _ => {}
        }
        crate::lan_workspace::ubuntu_setup("logout", None).map_err(|_| Error::GuestLogout)?;
        crate::lan_workspace::company_keychain("forget", None).map(|_| ()).map_err(|_| Error::Storage)
    }
}

#[derive(Deserialize)]
struct Envelope {
    code: i64,
    #[serde(default)]
    data: Box<serde_json::value::RawValue>,
}

enum Request<'a> {
    Login(&'a str, &'a str),
    Refresh(&'a str),
    Config(&'a str),
}

struct Client<'a> { base: &'a str }

impl Client<'_> {
    fn request<T: DeserializeOwned>(&self, request: Request<'_>) -> Result<T, Error> {
        let (route, input, post) = match request {
            Request::Login(email, password) => ("login", serde_json::json!({ "email": email, "password": password }).to_string(), true),
            Request::Refresh(token) => ("refresh", serde_json::json!({ "refreshToken": token }).to_string(), true),
            Request::Config(token) => ("config", format!("Authorization: Bearer {token}\n"), false),
        };
        let mut command = crate::spawn::detached_command("/usr/bin/curl");
        let proto = if cfg!(test) && self.base.starts_with("http://127.0.0.1:") { "=http" } else { "=https" };
        command.args(["--disable", "--silent", "--proto", proto, "--connect-timeout", "8", "--max-time", "25",
            "--max-filesize", "16777216", "--header", "Accept: application/json", "--write-out", "\n%{http_code}"]);
        if post {
            command.args(["--header", "Content-Type: application/json", "--data-binary", "@-"]);
        } else {
            command.args(["--header", "@-"]);
        }
        let mut child = command.arg(format!("{}/{route}", self.base)).stdin(Stdio::piped())
            .stdout(Stdio::piped()).stderr(Stdio::null()).spawn().map_err(|_| Error::Offline)?;
        let sent = child.stdin.take().is_some_and(|mut pipe| pipe.write_all(input.as_bytes()).is_ok());
        let output = child.wait_with_output().map_err(|_| Error::Offline)?;
        if !sent || !output.status.success() { return Err(Error::Offline) }
        let split = output.stdout.iter().rposition(|b| *b == b'\n').ok_or(Error::Response)?;
        let raw = &output.stdout[..split];
        let status = &output.stdout[split + 1..];
        let http: u16 = std::str::from_utf8(status).ok().and_then(|v| v.parse().ok()).ok_or(Error::Response)?;
        if http == 404 || http >= 500 { return Err(Error::Gateway) }
        let envelope: Envelope = serde_json::from_slice(raw).map_err(|_| Error::Response)?;
        match envelope.code {
            0 if (200..300).contains(&http) => serde_json::from_str(envelope.data.get()).map_err(|_| Error::Response),
            4001 => Err(Error::Invalid),
            4010 => Err(Error::Credentials),
            4011 => Err(Error::Disabled),
            4012 => Err(Error::Expired),
            4029 => Err(Error::Limited),
            _ if http == 429 => Err(Error::Limited),
            _ => Err(Error::Gateway),
        }
    }

    fn authenticate(&self, email: &str, password: &str) -> Result<Session, Error> {
        let email = canonical_email(email).ok_or(Error::Invalid)?;
        if !(1..=128).contains(&password.chars().count()) { return Err(Error::Invalid) }
        let mut session: Session = self.request(Request::Login(&email, password))?;
        session.check()?;
        if session.user.email()? != email { return Err(Error::Response) }
        session.legacy_guest = None;
        Ok(session)
    }

    fn login(&self, store: &impl Store, email: &str, password: &str) -> Result<(), Error> {
        store.save(&self.authenticate(email, password)?)
    }

    // Deliberately omit subscriptions. The peer never gets a Keychain entry,
    // a workbench profile, or a credential injected in the guest.
    fn browser_grant(&self, email: &str, password: &str) -> Result<BrowserGrant, &'static str> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Reply { user: User, config_version: String, proxies: Option<Vec<Proxy>> }
        let peer = self.authenticate(email, password).map_err(Error::message)?;
        let reply: Reply = self.request(Request::Config(&peer.access_token)).map_err(Error::message)?;
        let identity = peer.user.email().map_err(Error::message)?;
        if reply.user.email().map_err(Error::message)? != identity || reply.config_version.trim().is_empty() {
            return Err(Error::Response.message());
        }
        let proxy = reply.proxies.unwrap_or_default().into_iter()
            .find(|p| p.config.as_ref().is_some_and(|s| !s.trim().is_empty()))
            .ok_or("该账号未分配网络代理，请联系管理员。")?;
        let expected_ip = proxy.host.and_then(|ip| ip.trim().parse().ok()).ok_or("该账号未分配有效的代理 IP。")?;
        let proxy_yaml = proxy.config.filter(|s| s.len() <= MAX_YAML).ok_or(Error::Response.message())?;
        Ok(BrowserGrant { owner: format!("{:x}", Sha256::digest(identity.as_bytes())), expected_ip, proxy_yaml,
            guest_user: crate::account_profile::guest_user(&identity, reply.user.username.as_deref()) })
    }

    fn configuration(&self, store: &impl Store) -> Result<Option<Network>, Error> {
        Ok(self.config_session(store)?.map(|(network, _)| network))
    }

    fn config_session(&self, store: &impl Store) -> Result<Option<(Network, Session)>, Error> {
        let Some(mut session) = store.load()? else { return Ok(None) };
        session.check()?;
        // Only the username in a previously saved pre-email Keychain entry
        // identifies an old VM. In v1.5 this field is a mutable display name.
        let legacy = if session.user.email.is_none() {
            session.user.username.clone()
        } else {
            session.user.email()?;
            session.legacy_guest.clone()
        };
        let fetch = |s: &Session| self.request::<Config>(Request::Config(&s.access_token));
        let result = match fetch(&session) {
            Err(Error::Expired) => (|| {
                let mut next: Session = self.request(Request::Refresh(&session.refresh_token))?;
                next.check()?;
                let email = next.user.email()?;
                if session.user.email.is_some() && session.user.email()? != email { return Err(Error::Response) }
                next.legacy_guest = legacy.clone();
                // Refresh rotates both tokens. Commit the pair before retrying the GET.
                store.save(&next)?;
                session = next;
                fetch(&session)
            })(),
            other => other,
        };
        if matches!(result, Err(Error::Expired | Error::Disabled)) { store.forget()? }
        let config = result?;
        if session.user.email.is_none() {
            session.user.email = Some(config.user.email()?);
            session.legacy_guest = legacy;
            store.save(&session)?;
        }
        Ok(Some((config.network(&session, store)?, session)))
    }

    fn transfer(&self, store: &impl Store, actor: &str, receiving: bool) -> Result<serde_json::Value, &'static str> {
        let (net, session) = self.config_session(store).map_err(Error::message)?.ok_or(Error::Expired.message())?;
        if net.account_hash() != actor || (!receiving && !net.can_provision()) {
            return Err("当前账号无权执行该操作。");
        }
        // Only the bundled helper gets this in-memory request. No refresh
        // tokens, subscriptions or operator proxy details travel with it.
        let mut request = serde_json::json!({
            "base": self.base, "owner": actor, "accessToken": session.access_token,
        });
        if receiving {
            let ip = net.expected_ip.filter(|_| !net.proxy_yaml.trim().is_empty())
                .ok_or("当前账号未分配有效的代理 IP，请联系管理员。")?;
            request["expectedIp"] = serde_json::json!(ip);
            request["proxyYaml"] = net.proxy_yaml.into();
            // Keychain sessions intentionally omit username. Use the verified
            // config response, as we do for browser_grant.
            request["guestUser"] = net.received_guest.into();
        }
        Ok(request)
    }
}

pub(crate) fn transfer_request(actor: &str, receiving: bool) -> Result<serde_json::Value, &'static str> {
    let _lock = session_lock().map_err(Error::message)?;
    Client { base: BASE }.transfer(&Keychain, actor, receiving)
}

// Multiple launches can reach the login window before the workbench owns its
// control socket. Serialize refresh + Keychain replacement across those launches.
fn session_lock() -> Result<std::fs::File, Error> {
    let file = std::fs::File::options().read(true).write(true).create(true).truncate(false)
        .open(crate::account_profile::base().join("company-login.lock")).map_err(|_| Error::Storage)?;
    file.lock().map_err(|_| Error::Storage)?;
    Ok(file)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BrowserGrant {
    owner: String,
    pub expected_ip: std::net::IpAddr,
    proxy_yaml: String,
    // The Linux account the delivered disk boots as, taken from the recipient's
    // own login reply so the imported VM usually needs no first-boot rename.
    guest_user: String,
}

pub(crate) fn browser_grant(email: &str, password: &str) -> Result<BrowserGrant, &'static str> {
    let client = Client { base: BASE };
    // Check the operator again before using the temporary login. No change
    // to the operator's VM or stored credentials on a failed check.
    let session = {
        let _lock = session_lock().map_err(Error::message)?;
        Keychain.load().map_err(Error::message)?.ok_or(Error::Expired.message())?
    };
    session.check().map_err(Error::message)?;
    #[derive(Deserialize)]
    struct Operator { user: User }
    let current: Operator = client.request(Request::Config(&session.access_token)).map_err(Error::message)?;
    let primary = session.user.email().map_err(Error::message)?;
    if current.user.email().map_err(Error::message)? != primary
        || !is_operator(&primary, current.user.real_name.as_deref().map(str::trim)) {
        return Err("当前账号无权使用开户虚拟机。");
    }
    client.browser_grant(email, password)
}

pub(crate) fn login(email: &str, password: &str) -> Result<(), Error> {
    let _lock = session_lock()?;
    Client { base: BASE }.login(&Keychain, email, password)
}
pub(crate) fn configuration() -> Result<Option<Network>, Error> {
    let _lock = session_lock()?;
    Client { base: BASE }.configuration(&Keychain)
}
fn replace_proxy_while_offline<T>(
    disconnect: impl Fn() -> Result<(), String>,
    fetch: impl FnOnce() -> Result<T, String>,
    activate: impl FnOnce(T) -> Result<(), String>,
) -> Result<(), String> {
    disconnect()?;
    let config = fetch()?;
    if let Err(error) = activate(config) {
        // A failed activation may have started the new service or its watchdog.
        disconnect()?;
        return Err(error);
    }
    Ok(())
}

/// The Mac can fetch a fresh assignment while the guest is offline.
pub(crate) fn reconnect_proxy(owner: &str, assigned: &mut Option<std::net::IpAddr>) -> Result<(), String> {
    use crate::lan_workspace::{configure_proxy, ubuntu_setup, wait_for_proxy};
    let _lock = session_lock().map_err(Error::message)?;
    replace_proxy_while_offline(
        || ubuntu_setup("disconnect-proxy", None)
            .map_err(|_| "无法确认虚拟机已断网，请检查虚拟机状态后重试。".to_owned()),
        || (Client { base: BASE }).configuration(&Keychain).map_err(|e| e.message().to_owned())?
            .ok_or_else(|| Error::Expired.message().to_owned()),
        |config| {
            if config.username != owner { return Err("登录账号已改变，请重新登录。".into()) }
            *assigned = config.expected_ip;
            let ip = config.expected_ip.ok_or("当前账号未分配代理 IP，请联系管理员。")?;
            // Only network settings belong to this operation. Login and the
            // existing token watcher manage the guest's Claude credential.
            let payload = serde_json::to_vec(&serde_json::json!({
                "username": owner, "guestUsername": config.guest_username, "token": config.token,
                "proxyYaml": config.proxy_yaml, "expectedIp": ip,
            })).map_err(|_| Error::Response.message())?;
            let (progress, _) = std::sync::mpsc::channel();
            // Quiescing invalidates the receipt even when /config is unchanged.
            configure_proxy(&payload, progress)?;
            wait_for_proxy(ip)
        },
    )
}

pub(crate) fn configure_login(network: &Network, progress: std::sync::mpsc::Sender<&'static str>) -> Result<(), String> {
    let _lock = session_lock().map_err(Error::message)?;
    let payload = serde_json::to_vec(network).map_err(|_| Error::Response.message())?;
    crate::lan_workspace::configure_proxy(&payload, progress)
}

pub(crate) fn select_profile(network: &Network) -> Result<bool, String> {
    let _lock = session_lock().map_err(|e| e.message())?;
    let session = Keychain.load().map_err(|e| e.message())?;
    if !session.is_some_and(|s| s.user.email().ok().as_ref() == Some(&network.email)) {
        return Err("登录账号已改变，请重试。".into());
    }
    let proof = serde_json::to_vec(&serde_json::json!({"username":network.username,"token":network.token}))
        .map_err(|_| Error::Response.message())?;
    crate::lan_workspace::select_profile(&proof)
}

pub(crate) fn logout() -> Result<(), Error> {
    let _lock = session_lock()?;
    Keychain.forget()
}

#[cfg(test)]
mod tests;
