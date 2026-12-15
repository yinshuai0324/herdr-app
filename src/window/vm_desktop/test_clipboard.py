"""Run with python3 test_clipboard.py on Ubuntu. Never uses the login display."""
import base64
import os
from pathlib import Path
import secrets
import select
import struct
import subprocess as sp
import sys
import tempfile
import time
from contextlib import ExitStack


def send(peer, body):
    peer.stdin.write(struct.pack(">I", len(body)) + body)
    peer.stdin.flush()
    return receive(peer)


def receive(peer):
    assert select.select([peer.stdout], [], [], 6)[0], "clipboard timed out"
    header = peer.stdout.read(4)
    assert header, f"clipboard peer exited: {peer.poll()}"
    size, = struct.unpack(">I", header)
    return peer.stdout.read(size)


def file(name, data):
    name = name.encode()
    return struct.pack(">HI", len(name), len(data)) + name + data


def check(source):
    with tempfile.TemporaryDirectory() as tmp, ExitStack() as stack:
        display = ":" + str(200 + secrets.randbelow(900))
        auth = tmp + "/Xauthority"
        Path(auth).touch(mode=0o600)
        env = dict(DISPLAY=display, HOME=tmp, XAUTHORITY=auth, PATH="/usr/bin:/bin",
                   XDG_RUNTIME_DIR=tmp, DBUS_SESSION_BUS_ADDRESS="disabled:", LC_ALL="C.UTF-8")

        def start(*cmd):
            p = sp.Popen(cmd, cwd=tmp, env=env, stdin=sp.PIPE, stdout=sp.PIPE)
            stack.callback(p.wait, timeout=4)
            stack.callback(p.terminate)
            return p

        sp.run(["xauth", "add", display, ".", secrets.token_hex(16)], env=env, check=True)
        server = start("Xtigervnc", display, "-auth", auth, "-geometry", "640x480",
                       "-nolisten", "tcp", "-rfbport", "-1", "-rfbunixpath", tmp + "/rfb",
                       "-rfbunixmode", "0600", "-SecurityTypes", "None",
                       "-AcceptCutText=0", "-SendCutText=0")
        for _ in range(50):
            assert server.poll() is None
            if Path(tmp + "/rfb").exists() and not sp.run(
                    ["xdpyinfo"], env=env, stdout=sp.DEVNULL, stderr=sp.DEVNULL).returncode:
                break
            time.sleep(.05)
        else:
            raise RuntimeError("private display unavailable")

        peer = ('__name__ = "test_peer"\n' + source +
                '\nRUNTIME = Path(os.environ["HOME"])\nmain(os.environ["DISPLAY"])')
        a, b = [start(sys.executable, "-I", "-c", peer) for _ in range(2)]
        assert send(a, b"Tinitial") == b"K"
        png = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=")
        for payload in ["T中文🙂\n第二行\t'$(test)'".encode(), b"Tsecond selection",
                        b"I" + png, b"F" + file("a b 中文.txt", b"\0x") + file("empty", b""),
                        b"T" + b"x" * 500000]:
            assert send(b, b"C") == b"K"
            assert send(a, payload) == b"K"
            assert receive(b) == payload
        assert send(a, b"C") == b"K"
        assert send(b, b"Treversed") == b"K"
        assert receive(a) == b"Treversed"
        assert send(a, b"C") == b"K"
        assert receive(a) == b"empty", "stale copy"
        for invalid in (b"F" + file("../escape", b"x"), b"F" + file("/absolute", b""),
                        b"F" + file("bad", b"123")[:-1], b"T\0", b"Ibad"):
            assert send(a, invalid) == b"failed"
        for peer in (a, b):
            peer.stdin.close()
            assert peer.wait(timeout=4) == 0
        print("Private X11 clipboard passed: text, PNG, files, large transfer, stale copy, malformed inputs, EOF")


if __name__ == "__main__":
    check(Path(__file__).with_name("clipboard.py").read_text())
