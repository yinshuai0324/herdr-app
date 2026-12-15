"""On-demand X11 clipboard peer for a single Duodian desktop viewer.

Runs as the desktop user over a private SSH channel. The only unsolicited
X events we watch are ownership changes, never clipboard contents.
"""
import ctypes as c
import os
from pathlib import Path
import shutil
import signal
import stat
import struct
import subprocess
import sys
import tempfile
import time
from urllib.parse import unquote, urlsplit

LIMIT = 32 * 1024 * 1024
MAX_FILES = 32
PNG = b"\x89PNG\r\n\x1a\n"
GNOME = b"x-special/gnome-copied-files"
URIS = b"text/uri-list"
RUNTIME = Path("/run/user") / str(os.getuid()) / "duodian-desktop"


def send(data):
    if len(data) > LIMIT:
        data = b"large"
    sys.stdout.buffer.write(struct.pack(">I", len(data)) + data)
    sys.stdout.buffer.flush()


def unpack_files(data):
    files = []
    while data:
        n, size = struct.unpack_from(">HI", data)
        name = bytes(data[6:6+n]).decode()
        if (not name or name in (".", "..") or "/" in name or "\0" in name or
                len(files) >= MAX_FILES or 6+n+size > len(data)):
            raise ValueError()
        files.append((name, data[6+n:6+n+size]))
        data = data[6+n+size:]
    if not files:
        raise ValueError()
    return files


def stage_files(data):
    files = unpack_files(memoryview(data))
    folder = Path(tempfile.mkdtemp(dir=RUNTIME, prefix="paste-"))
    paths = []
    try:
        for name, content in files:
            dest = folder / name
            with dest.open("xb") as out:
                out.write(content)
            paths.append(dest.as_uri().encode())
    except Exception:
        shutil.rmtree(folder, ignore_errors=True)
        raise
    # File managers read URLs asynchronously after the paste shortcut.
    # The runtime dir is also cleared on shutdown.
    for old in RUNTIME.glob("paste-*"):
        try:
            if time.time() - old.lstat().st_mtime > 3600:
                shutil.rmtree(old, ignore_errors=True)
        except FileNotFoundError:
            pass
    return {URIS: b"\r\n".join(paths) + b"\r\n", GNOME: b"copy\n" + b"\n".join(paths)}


def pack_files(data):
    packet = bytearray(b"F")
    paths = [p for p in data.decode().splitlines() if p and not p.startswith("#")]
    if not 1 <= len(paths) <= MAX_FILES:
        return b"files"
    for uri in paths:
        url = urlsplit(uri)
        path = Path(unquote(url.path, errors="strict"))
        if url.scheme != "file" or url.netloc not in ("", "localhost") or not path.is_absolute():
            return b"files"
        name = path.name.encode()
        if not stat.S_ISREG(path.lstat().st_mode) or len(name) > 255:
            return b"files"
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW), "rb") as f:
            info = os.fstat(f.fileno())
            if not stat.S_ISREG(info.st_mode):
                return b"files"
            room = LIMIT - len(packet) - 6 - len(name)
            if info.st_size > room:
                return b"large"
            content = f.read(room + 1)
            if len(content) > room:
                return b"large"
            packet.extend(struct.pack(">HI", len(name), len(content)) + name)
            packet.extend(content)
    return packet


def terminal_focused():
    def xprop(*args):
        return subprocess.check_output(["/usr/bin/xprop", *args], timeout=1, stderr=subprocess.DEVNULL)
    # Xfwm may append a second, zero XID on 64-bit systems.
    window = xprop("-root", "_NET_ACTIVE_WINDOW").split(b",", 1)[0].split()[-1]
    if not window.startswith(b"0x") or not int(window, 16):
        return False
    name = xprop("-id", window, "WM_CLASS").lower()
    return any(x in name for x in (b"terminal", b"xterm", b"tilix", b"kitty", b"alacritty", b"wezterm", b"konsole"))


# Use the GTK runtime already installed with Xfce (no xclip, daemon or
# PyGObject introspection packages required on existing Ubuntu images).
P, I, S = c.c_void_p, c.c_int, c.c_char_p


class Target(c.Structure):
    _fields_ = [("name", S), ("flags", c.c_uint), ("info", c.c_uint)]


class Clipboard:
    def __init__(self):
        gtk = c.CDLL("libgtk-3.so.0")

        def bind(name, result, *args):
            fn = getattr(gtk, name)
            fn.restype = result
            fn.argtypes = args
            return fn

        if not bind("gtk_init_check", I, P, P)(None, None):
            raise RuntimeError()
        self.atom = bind("gdk_atom_intern", P, S, I)
        self.clip = bind("gtk_clipboard_get", P, P)(self.atom(b"CLIPBOARD", 0))
        self.read = bind("gtk_clipboard_wait_for_contents", P, P, P)
        self.length = bind("gtk_selection_data_get_length", I, P)
        self.bytes = bind("gtk_selection_data_get_data", P, P)
        self.free = bind("gtk_selection_data_free", None, P)
        self.set = bind("gtk_selection_data_set", None, P, P, I, S, I)
        self.offer = bind("gtk_clipboard_set_with_data", I, P, P, I, P, P, P)
        self.pending = bind("gtk_events_pending", I)
        self.iterate = bind("gtk_main_iteration_do", I, I)
        self.serve = bind("gtk_main", None)
        self.watch = bind("g_unix_fd_add", c.c_uint, I, I, P, P)
        self.flush = bind("gdk_flush", None)
        self.targets = {}
        self.changed = False
        self.on_change = c.CFUNCTYPE(None, P, P, P)(self.owner_changed)
        self.on_read = c.CFUNCTYPE(None, P, P, c.c_uint, P)(self.provide)
        self.on_clear = c.CFUNCTYPE(None, P, P)(lambda *_: self.targets.clear())
        bind("g_signal_connect_data", c.c_ulong, P, S, P, P, P, I)(
            self.clip, b"owner-change", self.on_change, None, None, 0)

    def owner_changed(self, *_):
        self.changed = True

    def provide(self, clip, selection, index, _):
        target = list(self.targets)[index]
        data = self.targets[target]
        self.set(selection, self.atom(target, 0), 8, data, len(data))

    def put(self, kind, body):
        if kind == b"T" and body and b"\0" not in body:
            body.decode()
            targets = {key: body for key in (b"UTF8_STRING", b"text/plain;charset=utf-8", b"text/plain")}
        elif kind == b"I" and body.startswith(PNG):
            targets = {b"image/png": body}
        elif kind == b"F":
            targets = stage_files(body)
        else:
            raise ValueError()
        entries = (Target * len(targets))(*(Target(key, 0, i) for i, key in enumerate(targets)))
        if not self.offer(self.clip, entries, len(entries), self.on_read, self.on_clear, None):
            raise RuntimeError()
        self.targets = targets
        self.flush()

    def get(self):
        for target in (GNOME, URIS, b"image/png", b"UTF8_STRING", b"text/plain;charset=utf-8", b"text/plain"):
            selection = self.read(self.clip, self.atom(target, 0))
            if not selection:
                continue
            try:
                size = self.length(selection)
                if size <= 0:
                    continue
                if size >= LIMIT:
                    return b"large"
                data = c.string_at(self.bytes(selection), size)
            finally:
                self.free(selection)
            if target == GNOME:
                return pack_files(data.partition(b"\n")[2])
            if target == URIS:
                # Browsers also advertise link copies as URI lists. Let their
                # plain-text representation win unless these are file URLs.
                if not data.lstrip().startswith(b"file:"):
                    continue
                return pack_files(data)
            if target == b"image/png":
                return b"I" + data
            return b"T" + data.rstrip(b"\0")
        return b"empty"

    def request(self, *_):
        # A stuck X selection owner must not block the desktop or its SSH stream.
        signal.alarm(15)
        header = sys.stdin.buffer.read(4)
        if not header:
            os._exit(0)
        try:
            size, = struct.unpack(">I", header)
            if not 0 < size <= LIMIT:
                os._exit(1)
            packet = sys.stdin.buffer.read(size)
            if len(packet) != size:
                os._exit(1)
            shortcut = b"S" if terminal_focused() else b"K"
            if packet == b"C":
                # Arm before the Mac sends Ctrl+C. A failed copy must never
                # replace the Mac pasteboard with an old guest selection.
                while self.pending():
                    self.iterate(0)
                self.changed = False
                send(shortcut)
                end = time.monotonic() + 2
                while not self.changed and time.monotonic() < end:
                    self.iterate(0)
                    time.sleep(.01)
                send(self.get() if self.changed else b"empty")
            else:
                self.put(packet[:1], packet[1:])
                send(shortcut)
        except Exception:
            send(b"failed")
        finally:
            signal.alarm(0)
        return 1

    def run(self):
        callback = c.CFUNCTYPE(I, I, I, P)(self.request)
        self.watch(0, 1 | 8 | 16, callback, None)
        self.serve()


def main(display):
    os.umask(0o077)
    os.environ.update(DISPLAY=display, XAUTHORITY=str(RUNTIME / "Xauthority"), GDK_BACKEND="x11",
                      NO_AT_BRIDGE="1", LC_ALL="C.UTF-8")
    Clipboard().run()


if __name__ == "__main__":
    main(":97")
