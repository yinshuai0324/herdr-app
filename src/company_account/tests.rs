use super::*;
use serde_json::{Value, json};
use std::cell::RefCell;
use std::io::{BufRead, BufReader, Read};
use std::net::TcpListener;
use std::thread::{self, JoinHandle};

#[derive(Default)]
struct Memory(RefCell<Option<String>>);
impl Store for Memory {
    fn vm_user(&self, _email: &str, legacy: Option<&str>) -> Result<String, Error> {
        Ok(legacy.unwrap_or("fixture-guest").to_owned())
    }
    fn load(&self) -> Result<Option<Session>, Error> {
        Ok(self.0.borrow().as_ref().map(|v| serde_json::from_str(v).unwrap()))
    }
    fn save(&self, s: &Session) -> Result<(), Error> {
        *self.0.borrow_mut() = Some(serde_json::to_string(s).unwrap());
        Ok(())
    }
    fn forget(&self) -> Result<(), Error> { *self.0.borrow_mut() = None; Ok(()) }
}

fn tokens(access: &str, refresh: &str) -> Value {
    json!({"accessToken":access, "refreshToken":refresh, "expiresIn":7200, "user":{"email":"alice@example.com","username":null,"realName":null,"expireAt":null}})
}
fn config(version: &str) -> Value {
    json!({"configVersion":version,"serverTime":1,"user":{"email":"alice@example.com","username":"昵称"},"accounts":[{"sk":"unused-account-secret"}],
        "proxies":[{"id":"1","config":null},{"id":"2","host":"203.0.113.19","config":"mode: rule"},{"id":"3","config":"unused-yaml"}]})
}

struct Exchange<'a>(&'a str, &'a str, Value, Option<&'a str>, u16, i64, Value);
fn serve(exchanges: Vec<Exchange<'static>>) -> (String, JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let handle = thread::spawn(move || {
        for Exchange(method, path, body, bearer, status, code, data) in exchanges {
            let (mut conn, _) = listener.accept().unwrap();
            conn.set_read_timeout(Some(std::time::Duration::from_secs(5))).unwrap();
            let mut reader = BufReader::new(&conn);
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            assert_eq!(line.trim_end(), format!("{method} /{path} HTTP/1.1"));
            let mut length = 0;
            let mut auth = None;
            let mut content_type = None;
            loop {
                line.clear();
                assert!(reader.read_line(&mut line).unwrap() > 0);
                if line == "\r\n" { break }
                let (name, value) = line.split_once(':').unwrap();
                match name.to_ascii_lowercase().as_str() {
                    "authorization" => auth = Some(value.trim().to_owned()),
                    "content-length" => length = value.trim().parse().unwrap(),
                    "content-type" => content_type = Some(value.trim().to_owned()),
                    _ => {}
                }
            }
            assert_eq!(auth, bearer.map(|token| format!("Bearer {token}")));
            let mut bytes = vec![0; length];
            reader.read_exact(&mut bytes).unwrap();
            if method == "POST" {
                assert_eq!(content_type.as_deref(), Some("application/json"));
                assert_eq!(serde_json::from_slice::<Value>(&bytes).unwrap(), body);
            } else { assert!(bytes.is_empty()); }
            let result = if code == 0 { json!({"code":0,"data":data,"message":"ok"}) }
                         else { json!({"code":code,"message":"server-details-must-not-be-displayed"}) }.to_string();
            write!(conn, "HTTP/1.1 {status} Response\r\nCache-Control: no-store\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{result}", result.len()).unwrap();
        }
    });
    (base, handle)
}
fn get(token: &'static str, status: u16, code: i64, data: Value) -> Exchange<'static> {
    Exchange("GET","config",Value::Null,Some(token),status,code,data)
}
fn refresh(status: u16, code: i64, data: Value) -> Exchange<'static> {
    Exchange("POST","refresh",json!({"refreshToken":"r1"}),None,status,code,data)
}
fn saved() -> Memory { Memory(RefCell::new(Some(tokens("a1","r1").to_string()))) }

#[test]
fn delivery_requires_the_active_owner_refreshes_and_excludes_subscription_secrets() {
    let mut data = config("v2");
    data["vmTransferPending"] = true.into();
    data["user"]["username"] = "alice-dev".into();
    let (base, handle) = serve(vec![
        get("a1", 401, 4012, Value::Null), refresh(200, 0, tokens("a2", "r2")),
        get("a2", 200, 0, data.clone()), get("a2", 200, 0, data.clone()),
        get("a2", 200, 0, data.clone()), get("a2", 200, 0, data),
    ]);
    let client = Client { base: &base };
    let store = saved();
    let net = client.configuration(&store).unwrap().unwrap();
    assert!(net.delivery_pending.load(std::sync::atomic::Ordering::Relaxed));
    let actor = net.account_hash();
    assert!(client.transfer(&store, &actor, false).is_err());
    assert!(client.transfer(&store, "someone-else", true).is_err());
    let request = client.transfer(&store, &actor, true).unwrap();
    assert_eq!(request, json!({"base":base, "accessToken":"a2", "owner":actor, "guestUser":"alice-dev",
        "expectedIp":"203.0.113.19", "proxyYaml":"mode: rule"}));
    handle.join().unwrap();
}

#[test]
fn login_rotation_and_config_changes_use_the_documented_http_contract() {
    let (base, server) = serve(vec![
        Exchange("POST", "login", json!({"email":"alice@example.com","password":" p@ss "}), None, 200,0,tokens("a1","r1")),
        get("a1",200,0,config("v1")), get("a1",401,4012,Value::Null),
        refresh(200,0,tokens("a2","r2")), get("a2",200,0,config("v1")),
        get("a2",200,0,config("v1")), get("a2",200,0,config("v2")),
    ]);
    let client = Client { base: &base };
    let store = Memory::default();
    assert!(client.configuration(&store).unwrap().is_none());
    client.login(&store, " ALICE@Example.COM ", " p@ss ").unwrap();
    let first = client.configuration(&store).unwrap().unwrap();
    assert_eq!(first.proxy_yaml, "mode: rule");
    assert_eq!(first.expected_ip.unwrap().to_string(), "203.0.113.19");
    let rotated = client.configuration(&store).unwrap().unwrap();
    assert_ne!(rotated.token, first.token);
    assert_eq!(client.configuration(&store).unwrap().unwrap().token, rotated.token);
    assert_ne!(client.configuration(&store).unwrap().unwrap().token, rotated.token);
    let session = store.load().unwrap().unwrap();
    assert_eq!((session.access_token.as_str(), session.refresh_token.as_str()), ("a2","r2"));
    assert!(!store.0.borrow().as_ref().unwrap().contains("mode:"));
    assert!(!serde_json::to_string(&rotated).unwrap().contains("unused-account-secret"));
    server.join().unwrap();
}

#[test]
fn only_the_assigned_claude_sk_reaches_the_guest_on_login_rotation_and_revocation() {
    let mut exchanges = Vec::new();
    for sk in [Some("fixture-old"), Some("fixture-new"), None] {
        let mut data = config("same-version");
        data["accounts"] = json!([
            {"name":"Claude","serviceType":"ChatGPT","sk":"foreign-secret"},
            {"serviceType":"Claude","sk":"  "},
            {"serviceType":"Claude Code","password":"unrelated-password","sk":sk}
        ]);
        exchanges.push(get("a1", 200, 0, data));
    }
    let (base, server) = serve(exchanges);
    let store = saved();
    let client = Client { base: &base };
    let mut previous = None;
    for expected in [Some("fixture-old"), Some("fixture-new"), None] {
        let network = client.configuration(&store).unwrap().unwrap();
        assert_ne!(network.claude_digest(), previous);
        previous = network.claude_digest();
        let payload = serde_json::to_value(&network).unwrap();
        assert_eq!(payload["claudeOauthToken"], json!(expected));
        for other in ["foreign-secret", "unrelated-password", "accessToken", "refreshToken"] {
            assert!(!payload.to_string().contains(other));
        }
        assert!(!store.0.borrow().as_ref().unwrap().contains("fixture-"));
    }
    server.join().unwrap();
}

#[test]
fn title_uses_only_the_real_name_from_the_current_configuration() {
    let mut login = tokens("a1", "r1");
    login["user"]["realName"] = json!("旧姓名");
    let session: Session = serde_json::from_value(login).unwrap();
    let network_for = |user: Value| {
        let mut cfg = config("v1");
        cfg["user"] = user;
        serde_json::from_value::<Config>(cfg).unwrap().network(&session, &Memory::default())
    };
    let named = network_for(json!({"email":"Alice@Example.com","username":"不同的显示名","realName":" 张三 "})).unwrap();
    assert_eq!(named.display_name.as_deref(), Some("张三"));
    assert_eq!(named.username, "fixture-guest");
    assert!(!serde_json::to_string(&named).unwrap().contains("张三"));
    assert!(!serde_json::to_string(&session).unwrap().contains("旧姓名"));
    assert!(matches!(network_for(json!({"email":"other@example.com","username":"alice", "realName":"张三"})), Err(Error::Response)));
    for user in [json!({"email":"alice@example.com","username":null}), json!({"email":"alice@example.com","username":"昵称","realName":"  "}),
                 json!({"username":"alice","email":"alice@example.com","realName":null})] {
        assert!(network_for(user).unwrap().display_name.is_none());
    }
}

#[test]
fn old_sessions_bind_the_proven_email_to_the_original_vm_even_after_token_rotation() {
    for rotate in [false, true] {
        let mut old = tokens("a1", "r1");
        old["user"] = json!({"username":"previous_guest"});
        let store = Memory(RefCell::new(Some(old.to_string())));
        let exchanges = if rotate {
            vec![get("a1",401,4012,Value::Null), refresh(200,0,tokens("a2","r2")),
                get("a2",503,5000,Value::Null), get("a2",200,0,config("v2"))]
        } else { vec![get("a1",200,0,config("v1"))] };
        let (base, server) = serve(exchanges);
        let client = Client { base:&base };
        if rotate { assert_eq!(client.configuration(&store).err(), Some(Error::Gateway)); }
        let network = client.configuration(&store).unwrap().unwrap();
        assert_eq!(network.email, "alice@example.com");
        assert_eq!(network.username, "previous_guest");
        assert_eq!(store.load().unwrap().unwrap().user.email().unwrap(), network.email);
        server.join().unwrap();
    }
}

#[test]
fn login_and_refresh_require_the_same_email_even_if_display_names_match() {
    for user in [json!({"email":"bob@example.com","username":"alice"}), json!({"username":"alice"}), json!({"email":null})] {
        let mut untrusted = tokens("other-access", "other-refresh");
        untrusted["user"] = user;
        let (base, server) = serve(vec![
            Exchange("POST","login", json!({"email":"alice@example.com","password":"pw"}), None,200,0,untrusted.clone()),
            get("a1",401,4012,Value::Null), refresh(200,0,untrusted),
        ]);
        let client = Client { base:&base };
        let store = saved();
        assert_eq!(client.login(&store, "alice@example.com", "pw"), Err(Error::Response));
        assert_eq!(client.configuration(&store).err(), Some(Error::Response));
        assert_eq!(store.load().unwrap().unwrap().access_token, "a1");
        server.join().unwrap();
    }
}

#[test]
fn vm_bindings_survive_logout_and_do_not_claim_another_emails_workspace() {
    let base = crate::test_tmp().join(format!("v15-email-profiles-{}", std::process::id()));
    std::fs::create_dir(&base).unwrap();
    let bind = |email, legacy| crate::account_profile::bind_email(&base, email, legacy).unwrap();
    assert_eq!(bind("sam@a.example", Some("old_guest")), "old_guest");
    assert_eq!(bind("sam@a.example", None), "old_guest");
    let other = bind("sam@b.example", Some("old_guest"));
    assert_ne!(other, "old_guest");
    assert_eq!(bind("sam@b.example", None), other);
    let third = bind("sam@c.example", None);
    assert_ne!(third, other);
    use crate::account_profile::guest_login;
    assert_eq!(guest_login("sam@a.example", "old_guest"), "old_guest");
    assert_eq!(guest_login("sam@b.example", &other), "sam");
    assert_eq!(guest_login("sam@c.example", &third), "sam");
    // The name carried into a delivered 开户 disk: the login reply when it is a safe
    // Linux account, otherwise the same email-derived name on both machines.
    use crate::account_profile::guest_user;
    assert_eq!(guest_user("sam@b.example", Some("zhang-san")), "zhang-san");
    for name in [Some(" 张三 "), Some("Root"), Some("ubuntu"), Some(""), None] {
        assert_eq!(guest_user("sam@b.example", name), "sam");
    }
    for (email, expected) in [("longer-than-fifteen-letters@a.example", "longer-than-fifteen-letters"),
        ("sam.lee@a.example", "sam-lee"), ("root@a.example", "developer")] {
        assert_eq!(guest_login(email, &bind(email, None)), expected);
    }
    let generated = bind("名字+test@example.com", Some("../bad"));
    assert!(generated.starts_with("user-") && generated.len() <= 32);
    std::fs::remove_dir_all(base).unwrap();
}

#[test]
fn rejected_and_revoked_sessions_clear_both_tokens_transient_failures_keep_them() {
    for (responses, error, keep) in [
        (vec![get("a1",403,4011,Value::Null)], Error::Disabled, false),
        (vec![get("a1",401,4012,Value::Null),refresh(401,4012,Value::Null)], Error::Expired,false),
        (vec![get("a1",401,4012,Value::Null),refresh(200,0,tokens("a2","r2")),get("a2",401,4012,Value::Null)], Error::Expired,false),
        (vec![get("a1",401,4012,Value::Null),refresh(403,4011,Value::Null)], Error::Disabled,false),
        (vec![get("a1",404,404,Value::Null)], Error::Gateway,true),
    ] {
        let (base, handle) = serve(responses);
        let store = saved();
        assert_eq!(Client{base:&base}.configuration(&store).err(), Some(error));
        assert_eq!(store.load().unwrap().is_some(), keep);
        handle.join().unwrap();
    }
}

#[test]
fn invalid_credentials_deny_login_but_an_authenticated_account_can_work_offline() {
    let input = json!({"email":"alice@example.com","password":"abc"});
    for (status,code,error) in [(400,4001,Error::Invalid),(401,4010,Error::Credentials),(403,4011,Error::Disabled),(429,4029,Error::Limited)] {
        let (base, handle) = serve(vec![Exchange("POST","login",input.clone(),None,status,code,Value::Null)]);
        let store = Memory::default();
        assert_eq!(Client{base:&base}.login(&store,"alice@example.com","abc"),Err(error));
        assert!(store.load().unwrap().is_none());
        handle.join().unwrap();
    }
    for proxies in [None, Some(Value::Null), Some(json!([])), Some(json!([{"id":"1","config":null}]))] {
        let mut response = config("v1");
        if let Some(proxies) = proxies {
            response["proxies"] = proxies;
        } else {
            response.as_object_mut().unwrap().remove("proxies");
        }
        let (base, handle) = serve(vec![get("a1", 200, 0, response)]);
        let network = Client { base: &base }.configuration(&saved()).unwrap().unwrap();
        assert!(network.proxy_yaml.is_empty());
        handle.join().unwrap();
    }
}

#[test]
fn reconnect_never_fetches_before_disconnect_and_closes_again_after_activation_failure() {
    for (fail, expected) in [
        ("disconnect", vec!["disconnect"]),
        ("fetch", vec!["disconnect", "fetch"]),
        ("activate", vec!["disconnect", "fetch", "activate", "disconnect"]),
        ("", vec!["disconnect", "fetch", "activate"]),
    ] {
        let steps = RefCell::new(vec![]);
        let step = |name| {
            steps.borrow_mut().push(name);
            if name == fail { Err("failed".to_owned()) } else { Ok(()) }
        };
        let result = replace_proxy_while_offline(|| step("disconnect"), || step("fetch"), |()| step("activate"));
        assert_eq!(result.is_ok(), fail.is_empty());
        assert_eq!(steps.into_inner(), expected);
    }
}

#[test]
fn provisioning_never_grants_by_display_name_or_email_prefix() {
    assert!(!is_operator("other@example.com", Some("尹帅")));
    assert!(!is_operator("yinshuai@example.com", Some("尹帅")));
    assert!(!is_operator("yinshuai", None));
}

#[test]
fn temporary_login_only_returns_a_validated_network_grant() {
    for variant in ["ok", "login-name", "display-name", "wrong-account", "no-ip", "no-yaml"] {
        let mut cfg = config("1");
        cfg["accounts"] = json!([{"serviceType":"Claude","sk":"not-for-the-guest","password":"private"}]);
        match variant {
            "login-name" => cfg["user"]["username"] = json!("zhang-san"),
            "display-name" => cfg["user"]["username"] = json!("张三"),
            "wrong-account" => cfg["user"]["email"] = json!("other@example.com"),
            "no-ip" => cfg["proxies"][1]["host"] = json!("not-an-ip"),
            "no-yaml" => cfg["proxies"] = json!([]),
            _ => {}
        }
        let (base, server) = serve(vec![
            Exchange("POST", "login", json!({"email":"alice@example.com","password":"test"}), None, 200, 0, tokens("temporary", "rotation")),
            Exchange("GET", "config", Value::Null, Some("temporary"), 200, 0, cfg),
        ]);
        let result = Client { base: &base }.browser_grant("ALICE@example.com", "test");
        server.join().unwrap();
        if !matches!(variant, "ok" | "login-name" | "display-name") {
            assert!(result.is_err(), "{variant}");
            continue
        }
        assert_eq!(serde_json::to_value(result.unwrap()).unwrap(), json!({
            "owner": format!("{:x}",Sha256::digest(b"alice@example.com")),
            "expectedIp":"203.0.113.19","proxyYaml":"mode: rule",
            "guestUser": if variant == "login-name" { "zhang-san" } else { "alice" }
        }));
    }
}
