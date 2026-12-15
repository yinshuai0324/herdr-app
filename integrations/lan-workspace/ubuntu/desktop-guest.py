"""On-demand Xfce desktop for the current account's Ubuntu VM."""
import fcntl
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import stat
import struct
import subprocess as sp
import sys
import time

UNIT = "duodian-desktop.service"
INSTALL = "duodian-desktop-install.service"
PROGRESS = Path("/run/duodian-desktop-install.json")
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
)
QUIET = dict(stdout=sp.DEVNULL, stderr=sp.DEVNULL, stdin=sp.DEVNULL)


def run(*cmd, timeout=15):
    sp.run(cmd, check=True, timeout=timeout, **QUIET)


def service(unit, action):
    source = sys.orig_argv[sys.orig_argv.index("-c") + 1]
    user = ["--user"] if unit == UNIT else []
    run("systemd-run", *user, "--collect", "--quiet", "--unit=" + unit,
        "--property=Type=exec", "--property=StandardOutput=null", "--property=StandardError=null",
        "/usr/bin/python3", "-I", "-c", source, action)


def active(unit):
    user = ["--user"] if unit == UNIT else []
    return sp.run(["systemctl", *user, "is-active", "--quiet", unit], timeout=5, **QUIET).returncode == 0


def installed():
    return all(shutil.which(tool, path="/usr/bin:/bin") for tool in TOOLS)


def progress(status, message):
    # Store only fixed labels. Settings can be closed while apt is running.
    temp = PROGRESS.with_suffix(".tmp")
    temp.write_text(json.dumps(dict(status=status, message=message)))
    temp.chmod(0o644)
    temp.replace(PROGRESS)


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


def begin_install():
    # A named system service keeps the install alive across window/SSH closure.
    with open("/run/duodian-desktop-install.lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        current = status()
        if current["status"] in ("installed", "installing"):
            return current
        if shutil.disk_usage("/").free < 2 * 1024**3:
            raise RuntimeError("虚拟磁盘剩余空间不足，请先预留 2 GiB。")
        progress("installing", "正在准备安装…")
        service(INSTALL, "install-worker")
        return dict(status="installing", message="正在准备安装…")


def install():
    os.environ.update(DEBIAN_FRONTEND="noninteractive", NEEDRESTART_MODE="l")
    apt = ["apt-get", "-o", "Acquire::Retries=2", "-o", "Acquire::Languages=none",
           "-o", "Acquire::http::Timeout=30", "-o", "DPkg::Lock::Timeout=60"]
    stage = "更新 Ubuntu 软件索引"
    try:
        progress("installing", "正在更新 Ubuntu 软件索引…")
        run(*apt, "-o", "APT::Update::Error-Mode=any", "update", timeout=600)
        args = [*apt, "-y", "--no-remove", "--no-install-recommends", "install", *PACKAGES]
        stage = "下载桌面组件"
        progress("installing", "正在下载桌面组件…")
        run(*args, "--download-only", timeout=1800)
        stage = "安装桌面组件"
        progress("installing", "正在安装桌面组件…")
        # Do not kill dpkg mid-transaction on slow disks.
        run(*args, timeout=None)
        if not installed():
            raise RuntimeError("桌面组件不完整。")
        PROGRESS.unlink(missing_ok=True)
    except (RuntimeError, sp.SubprocessError, OSError):
        progress("error", stage + "失败，请检查虚拟机网络和磁盘空间后重试。")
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
    return bus("get-property", SECRETS, LOGIN, "org.freedesktop.Secret.Collection", "Locked")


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


def session():
    # Only a private Unix socket is exposed to the SSH viewer, never a TCP port.
    os.environ.update(DISPLAY=DISPLAY, XAUTHORITY=str(ROOT / "Xauthority"),
                      XDG_SESSION_TYPE="x11", XDG_CURRENT_DESKTOP="XFCE")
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
    # Only publish display settings to activated apps, never the whole SSH environment.
    run("dbus-update-activation-environment", "--systemd", "DISPLAY", "XAUTHORITY",
        "XDG_SESSION_TYPE", "XDG_CURRENT_DESKTOP", "GNOME_KEYRING_CONTROL")
    # Leave application selection and installation entirely to the user.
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
        if action == "install":
            print(json.dumps(begin_install()))
            return
        if action == "install-worker":
            install()
            return
        raise RuntimeError("请使用当前虚拟机用户打开桌面。")
    if action == "status":
        print(json.dumps(status()))
        return
    desktop_bus()
    if action == "session":
        session()
        return
    ROOT.mkdir(mode=0o700, exist_ok=True)
    with (ROOT / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if action == "stop":
            if active(UNIT):
                run("systemctl", "--user", "stop", UNIT, timeout=35)
            return
        if action != "open":
            raise RuntimeError("未知的桌面操作。")
        if status()["status"] != "installed":
            raise RuntimeError("请先在「设置 → 虚拟机」完成桌面环境安装。")
        if not active(UNIT):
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
                print("ready")
                return
            time.sleep(.1)
        raise RuntimeError("等待桌面启动超时，请重试。")


if __name__ == "__main__":
    try:
        main(sys.argv[1])
    except (RuntimeError, OSError, sp.SubprocessError) as error:
        sys.exit(str(error) if isinstance(error, RuntimeError) else "虚拟机桌面服务未就绪，请重试。")
