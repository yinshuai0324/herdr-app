"""Install and verify the Ubuntu VM's default-deny egress policy over Lima SSH."""
import gzip
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import pwd
import re
import secrets
import subprocess
import sys
import tempfile
import time

import yaml

ACCOUNT = "duodian-mihomo"
PROBE = "duodian-probe"
SERVICE = ACCOUNT + ".service"
WATCH = "duodian-proxy-watch.service"
GUARD = "duodian-egress.service"
BASE = Path("/etc/duodian-mihomo")
DATA = Path("/var/lib/duodian-mihomo")
LIB = Path("/usr/local/lib/duodian-egress")
NFT = LIB / "nft"
SCRIPT = LIB / "gate.py"
UNITS = Path("/etc/systemd/system")
RULES = BASE / "egress.nft"
CREDENTIAL = BASE / "config.cred"
RECEIPT = Path("/var/lib/duodian-account/network.sha256")
REASON = BASE / "offline-message"
CONFIG_ERROR = BASE / "config-error"
STATUS = Path("/run/duodian-network-status")
DEVICE = "duodian0"
EXPECTED = BASE / "expected-ip"
CHECK_IP = {4: "1.1.1.1", 6: "2606:4700:4700::1111"}
MISMATCH = "代理出口 IP 与账号分配的 IP 不一致，Ubuntu 已断网。"
OFFLINE = "代理尚未连通，Ubuntu 当前仅可离线使用。"
UNASSIGNED = "当前账号未分配代理 IP，请联系管理员。Ubuntu 可离线使用。"
SLICE = "duodianproxy.slice"
SERVICE_HOSTS = BASE / "proxy-hosts"
BAD_TUN = "服务端配置需启用 tun.enable 和 tun.auto-route，并将 tun.device 设为 duodian0。"
BAD_DNS = "服务端配置需启用 DNS 并监听 127.0.0.1:1053。"
NO_ENDPOINT = "无法解析服务端配置中的代理节点地址，虚拟机已断网。"
INVALID = "Mihomo 配置校验失败，请检查服务端下发的 YAML。"


def run(*args, **kwargs):
    return subprocess.run(args, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                          timeout=kwargs.pop("timeout", 80), **kwargs).stdout


def atomic(path, data, mode=0o600, gid=0):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as temp:
        try:
            os.fchown(temp.fileno(), 0, gid)
            os.fchmod(temp.fileno(), mode)
            temp.write(data)
            temp.flush()
            os.replace(temp.name, path)
        finally:
            Path(temp.name).unlink(missing_ok=True)


def binary(digest):
    if not re.fullmatch("[0-9a-f]{64}", digest):
        raise ValueError("内核校验值无效。")
    return Path("/usr/local/lib/duodian-mihomo") / digest


def install_kernel(digest):
    compressed = sys.stdin.buffer.read()
    if hashlib.sha256(compressed).hexdigest() != digest:
        raise ValueError("Mihomo 内核校验失败。")
    atomic(binary(digest), gzip.decompress(compressed), 0o755)


def read_config(raw):
    try:
        cfg = yaml.safe_load(raw)
        return cfg if isinstance(cfg, dict) else {}
    except (ValueError, TypeError, yaml.YAMLError):
        return {}


def bootstrap_nodes(cfg):
    # Read endpoint metadata for the closed firewall. Mihomo receives the
    # original document, including every rule, group, provider and TLS option.
    entries = list(cfg.get("proxies") or []) if isinstance(cfg.get("proxies"), list) else []
    providers = cfg.get("proxy-providers")
    for provider in providers.values() if isinstance(providers, dict) else ():
        if isinstance(provider, dict) and isinstance(provider.get("payload"), list):
            entries.extend(provider["payload"])
    for node in entries:
        if not isinstance(node, dict):
            continue
        host, port = node.get("server"), node.get("port")
        if isinstance(host, str) and re.fullmatch(r"[a-zA-Z0-9_.:%-]+", host) and type(port) is int and 0 < port <= 65535:
            yield host, port


def bootstrap_routes(cfg, addresses):
    endpoints, hosts = set(), set()
    configured = cfg.get("hosts") or {}
    for host, port in bootstrap_nodes(cfg):
        fixed = configured.get(host, []) if isinstance(configured, dict) else []
        fixed = fixed if isinstance(fixed, list) else [fixed]
        literal = expected_ip(host)
        ips = [literal] if literal else [ip for item in fixed if (ip := expected_ip(item))]
        if not ips:
            ips = [ip for item in addresses.get(host, []) if (ip := expected_ip(item))]
        for ip in ips:
            endpoints.add((str(ip), port))
            if not literal:
                hosts.add(f"{ip} {host}")
    return endpoints, sorted(hosts)


def template_error(cfg):
    if not cfg:
        return INVALID
    tun, dns = cfg.get("tun"), cfg.get("dns")
    if not isinstance(tun, dict) or tun.get("enable") is not True or tun.get("device") != DEVICE or tun.get("auto-route") is not True:
        return BAD_TUN
    if not isinstance(dns, dict) or dns.get("enable") is not True or dns.get("listen") not in ("127.0.0.1:1053", "0.0.0.0:1053", ":1053"):
        return BAD_DNS
    return None


def rules(endpoints, version=4):
    routes = json.loads(run("ip", "-j", "-4", "route", "show", "table", "main", "default"))
    gateways = {"255.255.255.255"} | {str(ipaddress.IPv4Address(r["gateway"])) for r in routes if "gateway" in r}
    dhcp = ", ".join(sorted(gateways))
    # A single nft transaction replaces our table. Other firewall tables are untouched.
    uid = pwd.getpwnam(ACCOUNT).pw_uid
    probe = pwd.getpwnam(PROBE).pw_uid
    upstream = []
    for addr_version, family in [(4, "ip"), (6, "ip6")]:
        pairs = [f"{ip} . {port}" for ip, port in sorted(endpoints) if ipaddress.ip_address(ip).version == addr_version]
        if pairs:
            upstream.append(f"meta skuid {uid} meta l4proto {{ tcp, udp }} {family} daddr . th dport "
                            + "{ " + ", ".join(pairs) + " } ct mark set 0xd01 accept")
    protocol = "ip" if version == 4 else "ip6"
    family = "ipv4" if version == 4 else "ipv6"
    # Quiesce installs a table with no upstreams. Even a final in-flight result
    # from the old watchdog must not be able to grant tunnel or DNS access.
    def via_proxy(rule):
        return rule if endpoints else ""

    return f"""add table inet duodian
delete table inet duodian
table inet duodian {{
  set online {{ type ifname; flags timeout; timeout 18s; }}
  set dns_online {{ type inet_service; flags timeout; timeout 18s; }}
  set verified_marks {{ type mark; flags timeout; timeout 18s; }}
  chain output {{
    type filter hook output priority filter; policy drop;
    oifname "lo" meta l4proto {{ tcp, udp }} th dport 1053 jump dns_access
    oifname "lo" accept
    ct direction reply tcp sport 22 accept
    ip daddr {{ {dhcp} }} udp sport 68 udp dport 67 accept
    ip6 daddr {{ fe80::/10, ff02::1:2 }} udp sport 546 udp dport 547 accept
    ip6 hoplimit 255 icmpv6 type {{ nd-neighbor-solicit, nd-neighbor-advert, nd-router-solicit }} accept
    {chr(10).join(upstream)}
    {via_proxy(f'meta skuid {uid} meta l4proto {{ tcp, udp }} ct direction original ct mark set 0xd03 ct mark @verified_marks accept')}
    {via_proxy(f'oifname "{DEVICE}" meta skuid {probe} {protocol} daddr {CHECK_IP[version]} tcp dport 443 ct mark set 0xd02 accept')}
    {via_proxy(f'meta nfproto {family} oifname @online accept')}
  }}
  chain dns_access {{
    {via_proxy('th dport @dns_online return')}
    drop
  }}
  chain input {{
    type filter hook input priority filter; policy drop;
    {via_proxy(f'iifname "lo" ct direction original socket cgroupv2 level 1 "{SLICE}" jump local_proxy')}
    iifname "lo" accept
    {via_proxy(f'meta nfproto {family} iifname @online accept')}
    ct direction reply ct mark {{ 0xd01, 0xd02 }} accept
    {via_proxy('ct direction reply ct mark @verified_marks accept')}
    tcp dport 22 accept
    udp sport 67 udp dport 68 accept
    udp sport 547 udp dport 546 accept
    ip6 hoplimit 255 icmpv6 type {{ nd-neighbor-solicit, nd-neighbor-advert, nd-router-advert }} accept
  }}
  chain local_proxy {{
    {via_proxy('ct mark set 0xd03 ct mark @verified_marks accept')}
    drop
  }}
  chain forward {{
    type filter hook forward priority filter; policy drop;
    {via_proxy(f'meta nfproto {family} oifname @online accept')}
    {via_proxy(f'meta nfproto {family} iifname @online ct state established,related accept')}
  }}
}}
""".encode()


def nft(script):
    run(NFT, "-f", "-", input=script.encode())


def refresh(open_gate):
    batch = "flush set inet duodian online\nflush set inet duodian dns_online\nflush set inet duodian verified_marks\n"
    if open_gate:
        batch += f'add element inet duodian online {{ "{DEVICE}" timeout 18s }}\n'
        batch += "add element inet duodian dns_online { 1053 timeout 18s }\n"
        batch += "add element inet duodian verified_marks { 0xd03 timeout 18s }\n"
    nft(batch)


def status(online, reason=None):
    msg = "" if online else reason or (REASON.read_text() if REASON.exists() else OFFLINE)
    if not STATUS.exists() or STATUS.read_text() != msg:
        atomic(STATUS, msg.encode(), 0o644)


def expected_ip(value):
    try:
        return ipaddress.ip_address(value) if isinstance(value, str) and "%" not in value else None
    except ValueError:
        return None


def observed_ip(raw, host):
    body, _, http_status = raw.decode("ascii").rpartition("\n")
    fields = [line.partition("=") for line in body.splitlines()]
    def values(key):
        return [value for name, equals, value in fields if name == key and equals]
    ips = values("ip")
    if http_status == "200" and values("h") == [host] and len(ips) == 1:
        return expected_ip(ips[0])
    return None


def check(expected):
    # Only the dedicated UID can reach this exact TUN destination while offline.
    # Using an IP/--resolve also avoids needing DNS before verification.
    probe = pwd.getpwnam(PROBE)
    host = "1.1.1.1" if expected.version == 4 else "one.one.one.one"
    pin = [] if expected.version == 4 else ["--resolve", f"{host}:443:[{CHECK_IP[6]}]"]
    raw = run("setpriv", "--reuid", str(probe.pw_uid), "--regid", str(probe.pw_gid),
              "--clear-groups", "--no-new-privs", "curl", "--disable", "--noproxy", "*", "--proto", "=https",
              f"--ipv{expected.version}", *pin, "--silent", "--fail", "--max-time", "5", "--max-filesize", "4096",
              "--header", "Cache-Control: no-cache", "--write-out", "\n%{http_code}",
              "https://" + host + "/cdn-cgi/trace?check=" + secrets.token_hex(12), timeout=8)
    return observed_ip(raw, host)


def watch():
    while True:
        expected = actual = None
        try:
            expected = expected_ip(EXPECTED.read_text())
            if expected is not None:
                actual = check(expected)
        except (OSError, ValueError, subprocess.SubprocessError):
            pass
        online = actual is not None and actual == expected
        refresh(online)
        status(online, MISMATCH if actual is not None and not online else None)
        time.sleep(5)


def boot_guard():
    run(NFT, "-f", RULES)
    for fam in ("-4", "-6"):
        # The SSH server is Lima's control and local folder transport.
        for priority, match in [(4, ["ipproto", "tcp", "sport", "22"]),
                                (6, ["uidrange", "{0}-{0}".format(pwd.getpwnam(ACCOUNT).pw_uid)])]:
            if not run("ip", fam, "rule", "show", "pref", str(priority)).strip():
                run("ip", fam, "rule", "add", "pref", str(priority), *match, "lookup", "main")
    # The indices are private to our cloud-init bootstrap. Leave unrelated
    # IPsec policy intact, including on already-provisioned instances.
    for fam, direction, indices in [
        ("-4", "out", (0xda0001, 0xda0009, 0xda0011, 0xda0041)),
        ("-6", "out", (0xda0019, 0xda0021, 0xda0029, 0xda0031, 0xda0039, 0xda0049)),
        ("-4", "fwd", (0xda0052,)), ("-6", "fwd", (0xda005a,)),
    ]:
        for index in indices:
            selector = ["dir", direction, "index", hex(index)]
            if subprocess.run(["ip", fam, "xfrm", "policy", "get", *selector], capture_output=True).returncode == 0:
                run("ip", fam, "xfrm", "policy", "delete", *selector)
    status(False)


def unit(kernel):
    return f"""[Unit]
Description=Duodian Ubuntu proxy
Requires={GUARD}
After={GUARD} network-online.target
Wants=network-online.target
[Service]
User={ACCOUNT}
Group={ACCOUNT}
Slice={SLICE}
BindReadOnlyPaths={SERVICE_HOSTS}:/etc/hosts
UMask=0077
# The Lima NIC can be IPv4-only while the assigned proxy carries guest IPv6.
Environment=SKIP_SYSTEM_IPV6_CHECK=true
AmbientCapabilities=CAP_NET_ADMIN CAP_NET_RAW
CapabilityBoundingSet=CAP_NET_ADMIN CAP_NET_RAW
NoNewPrivileges=yes
ProtectHome=yes
ProtectSystem=strict
PrivateTmp=yes
StateDirectory={ACCOUNT}
WorkingDirectory={DATA}
LoadCredentialEncrypted=config.yaml:{CREDENTIAL}
ExecStart={kernel} -d {DATA} -f %d/config.yaml
StandardOutput=null
StandardError=null
Restart=on-failure
RestartSec=2s
[Install]
WantedBy=multi-user.target
""".encode()


def activate_guard():
    # networkd Requires this unit. Restarting it tears down the provisioning SSH.
    if subprocess.run(["systemctl", "is-active", "--quiet", GUARD], timeout=10).returncode == 0:
        boot_guard()
    else:
        run("systemctl", "start", GUARD)


def initialize():
    source = sys.stdin.buffer.read()
    LIB.mkdir(parents=True, exist_ok=True)
    # This directory belongs to this product. Do not replace system packages.
    with tempfile.TemporaryDirectory() as tmp:
        run("tar", "-xz", "-C", tmp, input=source)
        for package in Path(tmp).glob("*.deb"):
            run("dpkg-deb", "-x", package, LIB)
    atomic(NFT, b'#!/bin/sh\nexport LD_LIBRARY_PATH="$(dirname "$0")/usr/lib/$(uname -m)-linux-gnu"\nexec "$(dirname "$0")/usr/sbin/nft" "$@"\n', 0o755)
    run("systemd-sysusers", "-", input=f'u {ACCOUNT} - "Duodian proxy"\nu {PROBE} - "Duodian network check"\n'.encode())
    BASE.mkdir(mode=0o750, exist_ok=True)
    os.chown(BASE, 0, pwd.getpwnam(ACCOUNT).pw_gid)
    # Invoked with python -c; the code itself contains no account data.
    code = sys.orig_argv[sys.orig_argv.index("-c") + 1].encode()
    atomic(SCRIPT, code, 0o755)
    atomic(RULES, rules(set()))
    atomic(UNITS / SLICE, b"[Unit]\nDescription=Duodian proxy sockets\nDefaultDependencies=no\n[Slice]\n", 0o644)
    atomic(UNITS / GUARD, f"""[Unit]
Description=Duodian VM egress firewall
DefaultDependencies=no
Requires={SLICE}
After=local-fs.target systemd-modules-load.service {SLICE}
Before=network-pre.target
Wants=network-pre.target
[Service]
Type=oneshot
ExecStart=/usr/bin/python3 {SCRIPT} boot-guard
RemainAfterExit=yes
[Install]
WantedBy=sysinit.target
""".encode(), 0o644)
    atomic(UNITS / "systemd-networkd.service.d/90-duodian-egress.conf",
           f"[Unit]\nRequires={GUARD}\nAfter={GUARD}\n".encode(), 0o644)
    atomic(UNITS / WATCH, f"""[Unit]
Description=Verify the assigned proxy from the guest
Requires={GUARD}
After={GUARD} {SERVICE}
[Service]
ExecStart=/usr/bin/python3 {SCRIPT} watch
ExecStopPost=/usr/bin/python3 {SCRIPT} close
Restart=always
RestartSec=2
[Install]
WantedBy=multi-user.target
""".encode(), 0o644)
    run("systemctl", "daemon-reload")
    run("systemctl", "enable", GUARD)
    run("systemctl", "start", SLICE)
    activate_guard()
    # A previous release may have left its direct-mode proxy running.
    stop_proxy()
    RECEIPT.unlink(missing_ok=True)
    atomic(LIB / "revision", hashlib.sha256(code).hexdigest().encode())


def stop_proxy():
    atomic(RULES, rules(set()))
    run(NFT, "-f", RULES)
    for service in (WATCH, SERVICE):
        if (UNITS / service).exists():
            run("systemctl", "disable", "--now", service)
    (BASE / "config.yaml").unlink(missing_ok=True)  # Plaintext file from older installations.
    CREDENTIAL.unlink(missing_ok=True)
    CONFIG_ERROR.unlink(missing_ok=True)
    refresh(False)
    status(False)


def apply(digest, fingerprint):
    if not re.fullmatch("[a-f0-9]{64}", fingerprint):
        raise ValueError("代理配置标识无效。")
    payload = json.load(sys.stdin)
    RECEIPT.unlink(missing_ok=True)
    stop_proxy()
    expected = expected_ip(payload.get("expectedIp"))
    raw = payload["yaml"].encode("utf-8")
    cfg = read_config(raw)
    endpoints, hosts = bootstrap_routes(cfg, payload["addresses"])
    atomic(EXPECTED, str(expected).encode() if expected else b"")
    if not expected or not raw.strip():
        message = UNASSIGNED
    else:
        message = template_error(cfg) or (OFFLINE if endpoints else NO_ENDPOINT)
    atomic(REASON, message.encode())
    if message not in (OFFLINE, UNASSIGNED):
        atomic(CONFIG_ERROR, message.encode())
    status(False)
    gid = pwd.getpwnam(ACCOUNT).pw_gid
    atomic(Path("/etc/profile.d/duodian-network.sh"), b"unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY all_proxy ALL_PROXY\n", 0o644)
    Path("/etc/apt/apt.conf.d/90duodian-proxy").unlink(missing_ok=True)
    if message == OFFLINE:
        kernel = binary(digest)
        DATA.mkdir(mode=0o700, exist_ok=True)
        os.chown(DATA, pwd.getpwnam(ACCOUNT).pw_uid, gid)
        try:
            run("runuser", "-u", ACCOUNT, "--", kernel, "-t", "-d", DATA, "-f", "-", input=raw)
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
            atomic(CONFIG_ERROR, INVALID.encode())
            atomic(REASON, INVALID.encode())
            status(False)
            return  # Offline. Re-validate the configuration on next login.
        atomic(CREDENTIAL, run("systemd-creds", "encrypt", "--with-key=host", "--name=config.yaml", "-", "-", input=raw))
        # Only this service sees the bootstrap names resolved by the Mac. The
        # account YAML stays byte-for-byte intact, including comments and BOM.
        atomic(SERVICE_HOSTS, Path("/etc/hosts").read_bytes() + b"\n" + "\n".join(hosts).encode() + b"\n", 0o644)
        atomic(UNITS / SERVICE, unit(kernel), 0o644)
        atomic(RULES, rules(endpoints, expected.version))
        run(NFT, "-f", RULES)
        atomic(Path("/etc/systemd/resolved.conf.d/80-duodian-mihomo.conf"),
               b"[Resolve]\nDNS=127.0.0.1:1053\nFallbackDNS=\nDomains=~.\n", 0o644)
        run("systemctl", "daemon-reload")
        run("systemctl", "restart", "systemd-resolved")
        run("systemctl", "enable", "--now", SERVICE, WATCH)
    if message in (OFFLINE, UNASSIGNED):
        atomic(RECEIPT, fingerprint.encode())


def ensure():
    run("systemctl", "start", GUARD)
    try:
        run(NFT, "list", "set", "inet", "duodian", "online")
    except subprocess.CalledProcessError:
        boot_guard()
        run(NFT, "list", "set", "inet", "duodian", "online")
    if (UNITS / WATCH).exists() and subprocess.run(["systemctl", "is-enabled", "--quiet", WATCH]).returncode == 0:
        run("systemctl", "start", WATCH)
    # Offline is a valid shell state. Failure to verify the firewall is not.


def main():
    action = sys.argv[1]
    if action == "hosts":
        print(json.dumps(sorted({host for host, _ in bootstrap_nodes(read_config(sys.stdin.buffer.read()))})))
    elif action == "receipt":
        print(RECEIPT.read_text().strip() if RECEIPT.exists() else "")
    elif action == "align":
        value = expected_ip(json.load(sys.stdin))
        stored = expected_ip(EXPECTED.read_text()) if EXPECTED.exists() else None
        if stored != value:
            RECEIPT.unlink(missing_ok=True)
            stop_proxy()
    elif action == "quiesce":
        RECEIPT.unlink(missing_ok=True)
        stop_proxy()
    elif action == "install":
        install_kernel(sys.argv[2])
    elif action == "initialize":
        initialize()
    elif action == "apply":
        apply(*sys.argv[2:])
    elif action == "ensure":
        ensure()
    elif action == "boot-guard":
        boot_guard()
    elif action == "watch":
        watch()
    elif action == "close":
        refresh(False)
        status(False)
    else:
        raise ValueError("未知的网络配置操作。")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, subprocess.SubprocessError, StopIteration) as error:
        print("Ubuntu 网络保护设置失败。", file=sys.stderr)
        sys.exit(1)
