"""On-demand Xfce desktop and Cindy installation in the current Ubuntu VM."""
import base64
import fcntl
import hashlib
import http.client
import json
import os
from pathlib import Path
import pwd
import re
import secrets
import shutil
import socket
import stat
import struct
import subprocess as sp
import sys
import tempfile
import time

UNIT = "duodian-desktop.service"
INSTALL = "duodian-desktop-install.service"
INSTALL_LOCK = Path("/run/duodian-desktop-install.lock")
PROGRESS = Path("/run/duodian-desktop-install.json")
AUTH_INSTALL = "duodian-desktop-auth.service"
AUTH_READY = Path("/run/duodian-desktop-auth.ready")
AUTH_RETRY = Path("/run/duodian-desktop-auth.retry")
AUTH_AGENT = "/usr/lib/policykit-1-gnome/polkit-gnome-authentication-agent-1"
AUTH_PACKAGES = ("pkexec", "polkitd", "policykit-1-gnome")
CINDY_INSTALL = "duodian-cindy-install.service"
CINDY_UNIT = "duodian-cindy.service"
CINDY_BIN = Path("/usr/bin/cindy")
CINDY_PROGRESS = Path("/run/duodian-cindy-install.json")
CINDY_RECEIPT = Path("/var/lib/duodian-cindy.json")
CINDY_BUILD_INFO = Path("/usr/lib/cindy/resources/linux-build-info")
CINDY_PACKAGE = re.compile(r"cindy(?:[-.][a-z0-9][a-z0-9.+-]*)?")
CINDY_HOST = "app-build-apk.oss-cn-shenzhen.aliyuncs.com"
CINDY_UPDATES = {"global": "hotfix.cindy.app", "cn": "hotfix.cindy.com.cn"}
CINDY_EDITIONS = {"global": "国际版", "cn": "大陆版"}
RUNTIME = Path("/run/user") / str(os.getuid())
ROOT = RUNTIME / "duodian-desktop"
RFB = ROOT / "rfb.sock"
DISPLAY = ":97"
SECRETS = "org.freedesktop.secrets"
SERVICE = "/org/freedesktop/secrets"
LOGIN = SERVICE + "/collection/login"
TOOLS = ("Xtigervnc", "xfce4-session", "xfwm4", "xfce4-panel", "xfdesktop", "thunar",
         "xfce4-terminal", "xauth", "xdpyinfo", "socat", "dbus-update-activation-environment",
         "gnome-keyring-daemon", "busctl")
PACKAGES = (
    "xfce4-session", "xfce4-panel", "xfce4-settings", "xfwm4", "xfdesktop4",
    "xfce4-appfinder", "xfce4-terminal", "thunar", "dbus-x11", "x11-xserver-utils",
    "xdg-user-dirs", "xdg-utils", "adwaita-icon-theme", "fonts-noto-cjk",
    "fonts-dejavu-core", "tigervnc-standalone-server", "xauth", "x11-utils",
    "socat", "epiphany-browser", "dbus-user-session", "gnome-keyring", "libsecret-1-0",
    *AUTH_PACKAGES,
)
QUIET = dict(stdout=sp.DEVNULL, stderr=sp.DEVNULL, stdin=sp.DEVNULL)


def run(*cmd, timeout=15):
    sp.run(cmd, check=True, timeout=timeout, **QUIET)


def service(unit, action):
    source = sys.orig_argv[sys.orig_argv.index("-c") + 1]
    user = ["--user"] if unit == UNIT else []
    # Keep dpkg-query format fields in the Python source literal.
    run("systemd-run", *user, "--collect", "--quiet", "--expand-environment=no", "--unit=" + unit,
        "--property=Type=exec", "--property=StandardOutput=null", "--property=StandardError=null",
        "/usr/bin/python3", "-I", "-c", source, action)


def active(unit):
    user = ["--user"] if unit in (UNIT, CINDY_UNIT) else []
    return sp.run(["systemctl", *user, "is-active", "--quiet", unit], timeout=5, **QUIET).returncode == 0


def installed():
    return all(shutil.which(tool, path="/usr/bin:/bin") for tool in TOOLS)


def progress(status, message, path=PROGRESS):
    # Store only fixed labels. Settings can be closed while apt is running.
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps(dict(status=status, message=message)))
    temp.chmod(0o644)
    temp.replace(path)


def status():
    try:
        job = json.loads(PROGRESS.read_text())
    except FileNotFoundError:
        job = {}
    if active(INSTALL):
        return job if job.get("status") == "installing" else dict(status="installing")
    if job.get("status") == "error":
        return job
    if installed():
        return dict(status="installed")
    return dict(status="missing")


def begin_install(mode="install"):
    # A named system service keeps the install alive across window/SSH closure.
    with INSTALL_LOCK.open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        current = status()
        if current["status"] in ("installed", "installing"):
            return current
        if active(CINDY_INSTALL):
            raise RuntimeError("正在处理 Cindy，请稍后重试。")
        if shutil.disk_usage("/").free < 2 * 1024**3:
            raise RuntimeError("虚拟磁盘剩余空间不足，请先预留 2 GiB。")
        progress("installing", "正在准备安装…")
        service(INSTALL, mode + "-worker")
        return dict(status="installing", message="正在准备安装…")


def apt_command():
    os.environ.update(DEBIAN_FRONTEND="noninteractive", NEEDRESTART_MODE="l")
    return ["apt-get", "-o", "Acquire::Retries=2", "-o", "Acquire::Languages=none",
            "-o", "Acquire::http::Timeout=30", "-o", "DPkg::Lock::Timeout=60"]


def begin_auth_repair():
    # Never turn a headless machine into a desktop or block existing viewers.
    with INSTALL_LOCK.open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if AUTH_READY.exists() or any(map(active, (INSTALL, CINDY_INSTALL, AUTH_INSTALL))):
            return
        if AUTH_RETRY.exists() and time.time() - AUTH_RETRY.stat().st_mtime < 300:
            return
        uid = int(os.environ["SUDO_UID"])
        if uid > 0:
            AUTH_RETRY.touch()
            if installed():
                service(AUTH_INSTALL, "auth-worker-" + str(uid))


def repair_auth(uid):
    # Add only the Ubuntu authorization packages. Never grant blanket access to
    # pkexec, change the user's password or restart a running desktop.
    if not all(map(package_version, AUTH_PACKAGES)):
        apt = apt_command()
        args = [*apt, "-y", "--no-remove", "--no-upgrade", "--no-install-recommends",
                "install", *AUTH_PACKAGES]
        try:
            run(*args, "--download-only", timeout=300)
        except sp.CalledProcessError:
            run(*apt, "update", timeout=600)
        run(*args, timeout=None)
    if not all(os.access(path, os.X_OK) for path in ("/usr/bin/pkexec", AUTH_AGENT)):
        raise RuntimeError("桌面授权组件未就绪。")
    run("systemctl", "start", "polkit.service")
    # Xfce autostarts the agent on future logins. Join an existing desktop
    # through its own systemd user manager, never as root.
    runtime = Path("/run/user") / str(uid)
    if (runtime / "duodian-desktop/rfb.sock").is_socket() and sp.run(
            ["pgrep", "-u", str(uid), "-f", "^" + AUTH_AGENT], timeout=5, **QUIET).returncode != 0:
        run("runuser", "-u", pwd.getpwuid(uid).pw_name, "--", "env", "XDG_RUNTIME_DIR=" + str(runtime),
            "systemd-run", "--user", "--collect", "--quiet", "--unit=duodian-polkit-agent",
            "--property=PartOf=" + UNIT, "--setenv=DISPLAY=" + DISPLAY,
            "--setenv=XAUTHORITY=" + str(runtime / "duodian-desktop/Xauthority"), AUTH_AGENT)
    AUTH_READY.touch()
    AUTH_RETRY.unlink(missing_ok=True)


# The account browser is the only desktop with a portable software layer.
# Only a dedicated root-owned apt download cache may leave it, before the
# first browser starts. The stream has no paths, commands or package names.
LAYER = Path("/var/lib/duodian-desktop-packages")
MAX_LAYER = 1536 * 1024 ** 2


def write_layer(archives, stream):
    files = sorted(archives.glob("*.deb"))
    if not 0 < len(files) <= 2048:
        raise RuntimeError("无可用桌面安装包")
    total = 8
    for path in files:
        info = path.lstat()
        total += 8 + info.st_size
        if not stat.S_ISREG(info.st_mode) or info.st_size == 0 or total > MAX_LAYER:
            raise RuntimeError("无效的桌面安装包")
        stream.write(struct.pack(">Q", info.st_size))
        with path.open("rb") as package:
            shutil.copyfileobj(package, stream)
    stream.write(bytes(8))


def cache_names(lines):
    # Resolve filenames locally from authenticated APT indexes. A stale
    # version or a forged payload never enters APT's archive directory.
    fields = {}
    for line in lines:
        if line.strip():
            key, _, value = line.partition(": ")
            if key in ("Package", "Version", "Architecture", "SHA256"):
                fields[key] = value.strip()
            continue
        if len(fields) == 4:
            name = "{Package}_{Version}_{Architecture}.deb".format(**fields).replace(":", "%3a")
            if re.fullmatch(r"[a-z0-9][a-z0-9+.-]*_[\w+.%~-]+_(arm64|all)\.deb", name):
                yield fields["SHA256"], name
        fields.clear()


def read_layer(stream, archives, index):
    total = 8
    for count in range(2049):
        head = stream.read(8)
        size = int.from_bytes(head, "big")
        if len(head) != 8 or total + size > MAX_LAYER:
            break
        if size == 0:
            if count and not stream.read(1):
                return
            break
        total += size + 8
        with tempfile.TemporaryFile(dir=archives) as package:
            digest = hashlib.sha256()
            while size:
                chunk = stream.read(min(size, 1024 ** 2))
                if not chunk:
                    raise RuntimeError("安装包下载不完整")
                size -= len(chunk)
                package.write(chunk)
                digest.update(chunk)
            name = index.get(digest.hexdigest())
            if name and not (archives / name).exists():
                package.seek(0)
                with (archives / name).open("xb") as target:
                    shutil.copyfileobj(package, target)
    raise RuntimeError("安装包格式错误")


def install(mode="install"):
    apt = apt_command()
    stage = "更新 Ubuntu 软件索引"
    try:
        progress("installing", "正在更新 Ubuntu 软件索引…")
        run(*apt, "-o", "APT::Update::Error-Mode=any", "update", timeout=600)
        if mode in ("capture", "restore"):
            LAYER.mkdir(mode=0o700, exist_ok=True)
            archives = LAYER / "archives"
            archives.mkdir(mode=0o700, exist_ok=True)
            apt += ["-o", "Dir::Cache::archives=" + str(archives)]
            if mode == "restore":
                with sp.Popen(["apt-cache", "dumpavail"], stdout=sp.PIPE, text=True, errors="replace") as repo:
                    index = dict(cache_names(repo.stdout))
                    if repo.wait() or not index:
                        raise RuntimeError("无法核对桌面组件")
                with (LAYER / "received").open("rb") as stream:
                    read_layer(stream, archives, index)
        args = [*apt, "-y", "--no-remove", "--no-install-recommends", "install", *PACKAGES]
        stage = "下载桌面组件"
        progress("installing", "正在下载桌面组件…")
        run(*args, "--download-only", timeout=1800)
        if mode == "capture":
            with (LAYER / "pending").open("wb") as stream:
                write_layer(archives, stream)
            (LAYER / "pending").replace(LAYER / "ready")
        stage = "安装桌面组件"
        progress("installing", "正在安装桌面组件…")
        # Do not kill dpkg mid-transaction on slow disks.
        run(*args, timeout=None)
        if not installed():
            raise RuntimeError("桌面组件不完整。")
        if mode == "restore":
            shutil.rmtree(LAYER)
        PROGRESS.unlink(missing_ok=True)
    except (RuntimeError, sp.SubprocessError, OSError):
        progress("error", stage + "失败，请检查虚拟机网络和磁盘空间后重试。")
        raise


def package_version(package):
    result = sp.run(["dpkg-query", "-W", "-f=${db:Status-Status} ${Version}", package],
                    capture_output=True, text=True, timeout=8)
    if result.returncode == 0 and result.stdout.startswith("installed "):
        return result.stdout.split()[1]


def cindy_package():
    try:
        receipt = json.loads(CINDY_RECEIPT.read_text())
    except (FileNotFoundError, ValueError):
        receipt = {}
    if not isinstance(receipt, dict):
        receipt = {}
    package = receipt.get("package", "cindy")
    if not isinstance(package, str) or not CINDY_PACKAGE.fullmatch(package):
        raise RuntimeError("Cindy 安装记录无效。")
    version = package_version(package)
    if not version:
        return package, None, None
    # Both official packages are named cindy. Check the installed files first
    # so a manual installation or a same-version switch supersedes our receipt.
    edition = receipt.get("edition") if receipt.get("version") == version else None
    try:
        info = CINDY_BUILD_INFO.read_text().splitlines()
        if len(info) >= 4 and info[:3] == ["cindy-linux-v1", version, "arm64"]:
            edition = info[3]
    except (OSError, UnicodeError):
        pass
    return package, version, edition if edition in CINDY_EDITIONS else None


def cindy_status():
    try:
        job = json.loads(CINDY_PROGRESS.read_text())
    except FileNotFoundError:
        job = {}
    if active(CINDY_INSTALL):
        return job if job.get("status") in ("installing", "uninstalling") else dict(status="installing", message="正在完成操作…")
    if job.get("status") in ("installing", "uninstalling"):
        job = dict(status="error", message="操作已中断，请重试。")
    _, version, edition = cindy_package()
    if not version:
        return job if job.get("status") == "error" else dict(status="missing")
    message = f"已安装{CINDY_EDITIONS.get(edition, '')} {version}"
    if job.get("status") == "error":
        message += " · " + job["message"]
    elif job.get("status") == "current" and job.get("message") == version:
        message += " · 已是最新版"
    return dict(status="installed", edition=edition, message=message)


def begin_cindy(edition):
    with INSTALL_LOCK.open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if status()["status"] != "installed":
            raise RuntimeError("请先完成桌面环境安装。")
        if active(CINDY_INSTALL):
            return cindy_status()
        if active(AUTH_INSTALL):
            raise RuntimeError("正在补齐桌面授权组件，请稍后重试。")
        if edition == "uninstall":
            _, version, _ = cindy_package()
            if not version:
                return dict(status="missing")
            message = "正在卸载 Cindy…"
            progress("uninstalling", message, CINDY_PROGRESS)
            service(CINDY_INSTALL, "cindy-remove-worker")
            return dict(status="uninstalling", message=message)
        if sp.check_output(["dpkg", "--print-architecture"], text=True, timeout=5).strip() != "arm64":
            raise RuntimeError("Cindy 安装包仅支持 ARM64 虚拟机。")
        if edition == "update":
            _, version, installed_edition = cindy_package()
            if not version or not installed_edition:
                raise RuntimeError("无法识别已安装的 Cindy 版本。")
            message = "正在检查 Cindy 更新…"
            progress("installing", message, CINDY_PROGRESS)
            service(CINDY_INSTALL, f"cindy-update-{installed_edition}-{int(os.environ['SUDO_UID'])}")
            return dict(status="installing", message=message)
        message = f"正在准备安装{CINDY_EDITIONS[edition]}…"
        progress("installing", message, CINDY_PROGRESS)
        service(CINDY_INSTALL, "cindy-worker-" + edition)
        return dict(status="installing", message=message)


def uninstall_cindy():
    try:
        package, version, _ = cindy_package()
        if version:
            # Remove only this package. Don't purge settings or autoremove dependencies.
            run("dpkg", "--remove", package, timeout=None)
            if package_version(package):
                raise RuntimeError("Cindy 仍处于已安装状态。")
        CINDY_RECEIPT.unlink(missing_ok=True)
        CINDY_PROGRESS.unlink(missing_ok=True)
    except (RuntimeError, sp.SubprocessError, OSError):
        progress("error", "卸载 Cindy 失败，请稍后重试。", CINDY_PROGRESS)
        raise


def cindy_release(edition):
    # Pin both the manifest and the artifact to this edition's official host.
    connection = http.client.HTTPSConnection(CINDY_UPDATES[edition], timeout=30)
    try:
        connection.request("GET", "/cindy/manifest-linux-arm64.json", headers={"Cache-Control": "no-cache"})
        with connection.getresponse() as response:
            if response.status != 200:
                raise RuntimeError("无法获取 Cindy 版本信息，请稍后重试。")
            data = response.read(65537)
        if len(data) > 65536:
            raise ValueError()
        app = json.loads(data)["app"]
        version, item = app["version"], app["installer"]
        if (not re.fullmatch(r"[0-9]{1,8}(?:\.[0-9]{1,8}){2}", version)
                or item["file"] != f"app/linux-arm64/cindy-{version}-arm64.deb"
                or not re.fullmatch("[a-f0-9]{64}", item["sha256"])
                or type(item["size"]) is not int or not 0 < item["size"] <= 1024**3):
            raise ValueError()
        return version, item
    except (TypeError, KeyError, ValueError) as error:
        raise RuntimeError("Cindy 更新信息无效。") from error
    finally:
        connection.close()


def cached_cindy(uid, dest, release):
    # Read as the desktop user, not root. Only use a bounded private copy
    # authenticated against the current official manifest, never a live path.
    if not uid:
        return False
    account = pwd.getpwuid(uid)
    src = Path(account.pw_dir) / ".config/Cindy/updates" / Path(release["file"]).name
    with dest.open("xb") as output:
        try:
            result = sp.run(["/usr/bin/head", "-c", str(release["size"] + 1), "--", src],
                            user=uid, group=account.pw_gid, extra_groups=[], stdin=sp.DEVNULL,
                            stdout=output, stderr=sp.DEVNULL, timeout=30)
        except sp.TimeoutExpired:
            result = None
    if result and not result.returncode and dest.stat().st_size == release["size"]:
        digest = hashlib.sha256()
        with dest.open("rb") as source:
            while chunk := source.read(512 * 1024):
                digest.update(chunk)
        if digest.hexdigest() == release["sha256"]:
            return True
    dest.unlink()
    return False


def download_cindy(edition, dest, release=None):
    # Never follow redirects or accept an address from a mod or clipboard.
    host = CINDY_UPDATES[edition] if release else CINDY_HOST
    path = "/cindy/" + release["file"] if release else f"/c/other/cindy-{edition}-arm64.deb"
    connection = http.client.HTTPSConnection(host, timeout=45)
    try:
        connection.request("GET", path, headers={"Cache-Control": "no-cache"})
        with connection.getresponse() as response:
            if response.status == 404 and not release:
                raise RuntimeError(f"{CINDY_EDITIONS[edition]}安装包尚未上传。")
            if response.status != 200:
                raise RuntimeError(f"下载安装包失败（HTTP {response.status}），请稍后重试。")
            total = response.length
            if not total or (release and total != release["size"]):
                raise RuntimeError("安装包大小校验失败，请重试。")
            if total >= shutil.disk_usage(dest.parent).free:
                raise RuntimeError("虚拟磁盘剩余空间不足。")
            checksum = hashlib.sha256() if release else hashlib.md5(usedforsecurity=False)
            received, last = 0, 0
            with dest.open("xb") as output:
                while chunk := response.read(512 * 1024):
                    output.write(chunk)
                    checksum.update(chunk)
                    received += len(chunk)
                    if time.monotonic() - last >= 1:
                        progress("installing", f"正在下载{CINDY_EDITIONS[edition]} · {received * 100 // total}%", CINDY_PROGRESS)
                        last = time.monotonic()
            md5 = response.getheader("Content-MD5")
            if release and checksum.hexdigest() != release["sha256"]:
                raise RuntimeError("Cindy 更新包 SHA-256 校验失败。")
            if received != total or (not release and md5 and md5 != base64.b64encode(checksum.digest()).decode()):
                raise RuntimeError("安装包下载不完整，请重试。")
    finally:
        connection.close()


def install_cindy(edition, update=False, uid=None):
    name = CINDY_EDITIONS[edition]
    stage = "检查 Cindy 更新"
    try:
        release = None
        if update:
            previous = cindy_package()
            if previous[2] != edition:
                raise RuntimeError("Cindy 版本已变化，请重新检查。")
            target, release = cindy_release(edition)
            if previous[1] == target:
                progress("current", target, CINDY_PROGRESS)
                return
            try:
                run("dpkg", "--compare-versions", target, "gt", previous[1])
            except sp.CalledProcessError as error:
                raise RuntimeError("官方版本低于已安装版本，已保留当前版本。") from error
        stage = "下载" + name
        with tempfile.TemporaryDirectory(prefix="duodian-cindy-", dir="/var/tmp") as folder:
            deb = Path(folder) / "cindy.deb"
            if release:
                progress("installing", "正在校验已下载的更新包…", CINDY_PROGRESS)
            if not release or not cached_cindy(uid, deb, release):
                progress("installing", f"正在{stage}…", CINDY_PROGRESS)
                download_cindy(edition, deb, release)
            stage = "校验" + name + "安装包"
            progress("installing", f"正在{stage}…", CINDY_PROGRESS)
            def field(key):
                return sp.check_output(["dpkg-deb", "-f", deb, key], text=True, timeout=20).strip()
            package, version = field("Package"), field("Version")
            if update and (version != target or package != previous[0] or cindy_package() != previous):
                raise RuntimeError("Cindy 安装版本已改变或更新包不匹配，请重新检查。")
            if not CINDY_PACKAGE.fullmatch(package) or not version or field("Architecture") != "arm64":
                raise RuntimeError("安装包不匹配，请上传 Cindy 的 ARM64 版 .deb 文件。")
            # Give _apt read-only access to this one package. Both the file
            # and its temporary parent remain owned by root.
            deb.chmod(0o644)
            deb.parent.chmod(0o755)
            stage = "安装" + name
            progress("installing", f"正在{stage}及依赖…", CINDY_PROGRESS)
            # The two editions share a package name but ship independently.
            # APT refuses -y when the selected edition has a lower version.
            apt = [*apt_command(), "-y", "--no-remove", "--reinstall"]
            current = package_version(package)
            if not update and current and current != version and sp.run(
                    ["dpkg", "--compare-versions", current, "gt", version], timeout=5, **QUIET).returncode == 0:
                apt.append("--allow-downgrades")
            run(*apt, "install", str(deb), timeout=None)
            if package_version(package) != version:
                raise RuntimeError("未检测到目标版本，请检查安装包后重试。")
            temp = CINDY_RECEIPT.with_suffix(".tmp")
            temp.write_text(json.dumps(dict(edition=edition, package=package, version=version)))
            temp.chmod(0o644)
            temp.replace(CINDY_RECEIPT)
            CINDY_PROGRESS.unlink(missing_ok=True)
    except (RuntimeError, sp.SubprocessError, http.client.HTTPException, OSError) as error:
        message = str(error) if isinstance(error, RuntimeError) else stage + "失败，请检查网络、磁盘空间和软件依赖后重试。"
        progress("error", message, CINDY_PROGRESS)
        raise


def desktop_bus():
    # SSH and systemd can have different environments. Xfce and all activated
    # applications must use the same user bus as the Secret Service.
    os.environ.update(XDG_RUNTIME_DIR=str(RUNTIME), DBUS_SESSION_BUS_ADDRESS="unix:path=" + str(RUNTIME / "bus"),
                      GNOME_KEYRING_CONTROL=str(RUNTIME / "keyring"))


def bus(*args):
    reply = sp.check_output(["busctl", "--user", "--json=short", "--timeout=4s", *args],
                            stderr=sp.DEVNULL, timeout=5)
    if reply.strip():
        return json.loads(reply)["data"]


def default_collection():
    return bus("call", SECRETS, SERVICE, "org.freedesktop.Secret.Service", "ReadAlias", "s", "default")[0]


def locked():
    # On a cold start the login collection may be listed just before its
    # D-Bus properties are available. Retry only the read, never the unlock.
    args = ("get-property", SECRETS, LOGIN, "org.freedesktop.Secret.Collection", "Locked")
    for delay in (.1, .25, .5):
        try:
            return bus(*args)
        except sp.CalledProcessError:
            time.sleep(delay)
    return bus(*args)


def unlock_login(password):
    # Use GNOME Keyring's PAM login operation on the running daemon. Running
    # another daemon with --unlock can leave the actual D-Bus owner locked.
    path = RUNTIME / "keyring/control"
    info = path.lstat()
    if not stat.S_ISSOCK(info.st_mode) or info.st_uid != os.getuid():
        raise RuntimeError("无法确认桌面密钥环服务的身份。")
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
        client.settimeout(5)
        client.connect(str(path))
        _, uid, _ = struct.unpack("3i", client.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
        if uid != os.getuid():
            raise RuntimeError("桌面密钥环服务不属于当前用户。")
        # GNOME gkd-control: credentials byte, frame size, OP_UNLOCK, string length.
        client.sendall(bytes(1))
        client.sendall(struct.pack("!III", 12 + len(password), 1, len(password)) + password)
        if client.recv(8, socket.MSG_WAITALL) != struct.pack("!II", 8, 0):
            raise RuntimeError("无法解锁桌面密钥环，已保留原有凭据。")


def prepare_keyring():
    data = Path.home() / ".local/share"
    marker = data / "duodian-desktop/managed-login-v1"
    default = default_collection()
    if default not in ("/", LOGIN):
        return
    collections = bus("get-property", SECRETS, SERVICE, "org.freedesktop.Secret.Service", "Collections")
    managed = marker.is_file()
    if not managed:
        # Leave existing user-created keyrings (including locked ones) to
        # the native desktop prompter. Never reset them or change their alias.
        if default != "/" or set(collections) - {SERVICE + "/collection/session"} or any(
                (data / "keyrings").glob("*.keyring")):
            return
    if LOGIN not in collections or locked():
        password = sys.stdin.buffer.read(65)
        if not password:
            return "unlock-keyring" if managed else "create-keyring"
        if len(password) != 64 or not all(c in b"0123456789abcdef" for c in password):
            raise RuntimeError("桌面密钥环密钥无效。")
        if not managed:
            marker.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            marker.touch(mode=0o600, exist_ok=False)
        unlock_login(password)
        if locked() is not False:
            raise RuntimeError("桌面密钥环仍处于锁定状态。")
    if default_collection() == "/":
        bus("call", SECRETS, SERVICE, "org.freedesktop.Secret.Service", "SetAlias", "so", "default", LOGIN)
    if default_collection() != LOGIN:
        raise RuntimeError("无法确认桌面的默认密钥环。")


def display_env():
    return dict(DISPLAY=DISPLAY, XAUTHORITY=str(ROOT / "Xauthority"),
                XDG_SESSION_TYPE="x11", XDG_CURRENT_DESKTOP="XFCE")


def cindy_running():
    if active(CINDY_UNIT):
        return True
    # Include launches from the Xfce menu, even if apt replaced the binary.
    executable = str(CINDY_BIN.resolve())
    for process in Path("/proc").iterdir():
        if not process.name.isdigit():
            continue
        try:
            if process.stat().st_uid == os.getuid() and os.readlink(process / "exe").removesuffix(" (deleted)") == executable:
                return True
        except OSError:
            continue  # Process exited or belongs to a protected session.
    return False


def start_cindy():
    # The VNC socket is created before Xfce's window manager owns the display.
    env = display_env()
    deadline = time.monotonic() + 12
    while time.monotonic() < deadline:
        wm = sp.run(["xprop", "-root", "_NET_SUPPORTING_WM_CHECK"], env={**os.environ, **env},
                    stdout=sp.PIPE, stderr=sp.DEVNULL, timeout=2)
        if wm.returncode == 0 and b"0x" in wm.stdout:
            break
        time.sleep(.2)
    else:
        raise RuntimeError("等待 Xfce 桌面就绪超时。")
    if cindy_running():
        return
    run("systemd-run", "--user", "--collect", "--quiet", "--unit=" + CINDY_UNIT,
        "--property=Type=exec", "--property=PartOf=" + UNIT,
        "--property=StandardOutput=null", "--property=StandardError=null",
        "--property=UnsetEnvironment=http_proxy https_proxy HTTP_PROXY HTTPS_PROXY all_proxy ALL_PROXY",
        "--working-directory=" + str(Path.home()),
        *("--setenv=" + key + "=" + value for key, value in env.items()), str(CINDY_BIN))


def session(browser=False):
    # Only a private Unix socket is exposed to the SSH viewer, never a TCP port.
    os.environ.update(display_env())
    os.chdir(Path.home())
    RFB.unlink(missing_ok=True)
    authority = ROOT / "Xauthority"
    authority.touch(mode=0o600)
    run("xauth", "add", DISPLAY, ".", secrets.token_hex(16))
    server = sp.Popen(["Xtigervnc", DISPLAY, "-geometry", "1360x850", "-depth", "24",
                       "-auth", authority, "-nolisten", "tcp", "-rfbport", "-1",
                       "-rfbunixpath", RFB, "-rfbunixmode", "0600", "-SecurityTypes", "None",
                       "-AlwaysShared", "-AcceptCutText=0", "-SendCutText=0", "-Desktop", "Ubuntu"])
    for _ in range(100):
        if server.poll() is not None:
            raise RuntimeError("无法启动虚拟显示器。")
        if RFB.is_socket() and sp.run(["xdpyinfo"], timeout=2, **QUIET).returncode == 0:
            break
        time.sleep(.1)
    else:
        raise RuntimeError("虚拟显示器启动超时。")
    if browser:
        # Never start the workbench desktop or unlock a persistent keyring here.
        # The browser keeps its profile in this guest home: the whole disk is what
        # the recipient imports, so the sessions opened here travel with it.
        client = sp.Popen(["dbus-run-session", "--", "/bin/sh", "-ec", """
            xfwm4 --compositor=off &
            exec /usr/bin/epiphany about:blank
        """])
        while client.poll() is None and server.poll() is None:
            time.sleep(.5)
        return
    # Only publish display settings to activated apps, never the whole SSH environment.
    run("dbus-update-activation-environment", "--systemd", "DISPLAY", "XAUTHORITY",
        "XDG_SESSION_TYPE", "XDG_CURRENT_DESKTOP", "GNOME_KEYRING_CONTROL")
    # Opening the viewer alone never starts additional applications.
    desktop = sp.Popen(["/bin/sh", "-ec", """
      if test -r /etc/profile.d/duodian-network.sh; then . /etc/profile.d/duodian-network.sh; fi
      exec /usr/bin/xfce4-session
    """])
    while desktop.poll() is None:
        if server.poll() is not None:
            raise RuntimeError("虚拟显示器异常退出。")
        time.sleep(1)


def main(action):
    os.umask(0o077)
    if os.getuid() == 0:
        if action == "repair-auth":
            begin_auth_repair()
            return
        if re.fullmatch(r"auth-worker-[1-9][0-9]*", action):
            repair_auth(int(action.split("-")[-1]))
            return
        if action == "export-layer":
            with (LAYER / "ready").open("rb") as layer:
                shutil.copyfileobj(layer, sys.stdout.buffer)
            return
        if action == "restore" and status()["status"] not in ("installed", "installing"):
            LAYER.mkdir(mode=0o700, exist_ok=True)
            with (LAYER / "received").open("wb") as layer:
                shutil.copyfileobj(sys.stdin.buffer, layer)
            if (LAYER / "received").stat().st_size > MAX_LAYER:
                raise RuntimeError("桌面安装包过大")
        if action in ("install", "capture", "restore"):
            print(json.dumps(begin_install(action)))
            return
        if action in ("install-worker", "capture-worker", "restore-worker"):
            install(action.removesuffix("-worker"))
            return
        if action in ("uninstall-cindy", "update-cindy"):
            print(json.dumps(dict(status="installed", cindy=begin_cindy(action.split("-")[0]))))
            return
        if action == "cindy-remove-worker":
            uninstall_cindy()
            return
        for edition in CINDY_EDITIONS:
            if re.fullmatch(f"cindy-update-{edition}-[1-9][0-9]*", action):
                install_cindy(edition, update=True, uid=int(action.split("-")[-1]))
                return
            if action == "install-cindy-" + edition:
                print(json.dumps(dict(status="installed", cindy=begin_cindy(edition))))
                return
            if action == "cindy-worker-" + edition:
                install_cindy(edition)
                return
        raise RuntimeError("请使用当前虚拟机用户打开桌面。")
    if action == "status":
        desktop = status()
        if desktop["status"] == "installed":
            desktop["cindy"] = cindy_status()
        print(json.dumps(desktop))
        return
    desktop_bus()
    if action in ("session", "browser-session"):
        session(browser=action == "browser-session")
        return
    ROOT.mkdir(mode=0o700, exist_ok=True)
    with (ROOT / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if action == "browser":
            if active(UNIT) or not installed() or not os.access("/usr/bin/epiphany", os.X_OK):
                raise RuntimeError("无法启动开户浏览器。")
            RFB.unlink(missing_ok=True)
            service(UNIT, "browser-session")
        if action not in ("open", "start-cindy", "browser", "received"):
            raise RuntimeError("未知的桌面操作。")
        if action == "start-cindy" and (
                not os.access(CINDY_BIN, os.X_OK) or active(CINDY_INSTALL) or not cindy_package()[1]
                or not installed() or cindy_running()):
            print("skipped")
            return
        if status()["status"] != "installed":
            raise RuntimeError("请先在「设置 → 虚拟机」完成桌面环境安装。")
        # A newly delivered desktop has its own empty home. Let desktop
        # applications ask its owner to set up their own keyring on demand.
        if action == "received" and not active(UNIT):
            RFB.unlink(missing_ok=True)
            service(UNIT, "session")
        if action not in ("browser", "received") and not active(UNIT):
            try:
                run("systemctl", "--user", "start", "gnome-keyring-daemon.service", timeout=6)
                request = prepare_keyring()
            except (OSError, sp.SubprocessError, ValueError, KeyError, IndexError) as error:
                raise RuntimeError("无法连接桌面密钥环，请检查用户会话后重试。") from error
            if request:
                print(request)
                return
            RFB.unlink(missing_ok=True)
            service(UNIT, "session")
        for _ in range(120):
            if not active(UNIT):
                raise RuntimeError("桌面已退出，请重新连接。")
            if RFB.is_socket():
                if action == "browser":
                    time.sleep(2)
                    if not active(UNIT):
                        raise RuntimeError("开户浏览器已退出。")
                if action == "start-cindy":
                    start_cindy()
                print("ready")
                return
            time.sleep(.1)
        raise RuntimeError("等待桌面启动超时，请重试。")


if __name__ == "__main__":
    try:
        main(sys.argv[1])
    except (RuntimeError, OSError, sp.SubprocessError) as error:
        sys.exit(str(error) if isinstance(error, RuntimeError) else "虚拟机桌面服务未就绪，请重试。")
