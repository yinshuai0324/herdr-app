"""On-demand Xfce desktop for the current account's Ubuntu VM."""
import fcntl
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess as sp
import sys
import time

UNIT = "duodian-desktop.service"
INSTALL = "duodian-desktop-install.service"
PROGRESS = Path("/run/duodian-desktop-install.json")
ROOT = Path("/run/user") / str(os.getuid()) / "duodian-desktop"
RFB = ROOT / "rfb.sock"
DISPLAY = ":97"
TOOLS = ("Xtigervnc", "xfce4-session", "xfwm4", "xfce4-panel", "xfdesktop", "thunar",
         "xfce4-terminal", "xauth", "xdpyinfo", "socat", "dbus-run-session")
PACKAGES = (
    "xfce4-session", "xfce4-panel", "xfce4-settings", "xfwm4", "xfdesktop4",
    "xfce4-appfinder", "xfce4-terminal", "thunar", "dbus-x11", "x11-xserver-utils",
    "xdg-user-dirs", "xdg-utils", "adwaita-icon-theme", "fonts-noto-cjk",
    "fonts-dejavu-core", "tigervnc-standalone-server", "xauth", "x11-utils",
    "socat", "epiphany-browser",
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
    # Leave application selection and installation entirely to the user.
    desktop = sp.Popen(["/bin/sh", "-ec", """
      if test -r /etc/profile.d/duodian-network.sh; then . /etc/profile.d/duodian-network.sh; fi
      exec dbus-run-session -- /usr/bin/xfce4-session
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
