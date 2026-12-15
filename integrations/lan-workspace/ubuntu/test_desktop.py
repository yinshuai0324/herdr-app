"""Desktop login tests. The Linux smoke test uses a private bus and disposable home."""
from contextlib import contextmanager, ExitStack
import importlib.util
import io
import os
from pathlib import Path
import secrets
import shutil
import subprocess as sp
import sys
import tempfile
import time
import unittest
from unittest import mock

spec = importlib.util.spec_from_file_location("guest", Path(__file__).with_name("desktop-guest.py"))
guest = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guest)


def prepare(password=b""):
    with mock.patch.object(sys, "stdin", io.TextIOWrapper(io.BytesIO(password))):
        return guest.prepare_keyring()


class DesktopTests(unittest.TestCase):
    def test_reopen_keeps_the_active_desktop_and_never_stops_it(self):
        with tempfile.TemporaryDirectory() as temp, ExitStack() as stack:
            root = Path(temp)
            stack.enter_context(mock.patch.object(guest, "ROOT", root))
            stack.enter_context(mock.patch.object(guest, "RFB", mock.Mock(is_socket=lambda: True)))
            stack.enter_context(mock.patch.object(guest.os, "getuid", return_value=1000))
            stack.enter_context(mock.patch.object(guest.os, "umask"))
            stack.enter_context(mock.patch.object(guest, "desktop_bus"))
            stack.enter_context(mock.patch.object(guest, "status", return_value={"status": "installed"}))
            stack.enter_context(mock.patch.object(guest, "active", return_value=True))
            service = stack.enter_context(mock.patch.object(guest, "service"))
            command = stack.enter_context(mock.patch.object(guest, "run"))
            output = stack.enter_context(mock.patch.object(sys, "stdout", io.StringIO()))
            guest.main("open")
            with self.assertRaisesRegex(RuntimeError, "未知的桌面操作"):
                guest.main("stop")
            guest.main("open")
            self.assertEqual(output.getvalue().splitlines(), ["ready", "ready"])
            service.assert_not_called()
            command.assert_not_called()

    def test_existing_keyrings_are_not_modified(self):
        with tempfile.TemporaryDirectory() as home, mock.patch.dict(os.environ, HOME=home), \
             mock.patch.object(guest, "default_collection") as default, \
             mock.patch.object(guest, "bus") as bus, mock.patch.object(guest, "unlock_login") as unlock:
            default.return_value = guest.LOGIN
            bus.return_value = [guest.LOGIN]
            self.assertIsNone(prepare())
            default.return_value = "/"
            self.assertIsNone(prepare())
            bus.return_value = []
            path = Path(home, ".local/share/keyrings/other.keyring")
            path.parent.mkdir(parents=True)
            path.touch()
            self.assertIsNone(prepare())
            unlock.assert_not_called()

    def test_fresh_desktop_never_accepts_empty_or_malformed_keys(self):
        with tempfile.TemporaryDirectory() as home, mock.patch.dict(os.environ, HOME=home), \
             mock.patch.object(guest, "default_collection", return_value="/"), \
             mock.patch.object(guest, "bus", return_value=[]), mock.patch.object(guest, "unlock_login") as unlock:
            self.assertEqual(prepare(), "create-keyring")
            for key in [b"bad", b"z" * 64, b"a" * 65]:
                with self.assertRaises(RuntimeError):
                    prepare(key)
            unlock.assert_not_called()
            self.assertEqual(list(Path(home).iterdir()), [])

    @unittest.skipUnless(sys.platform == "linux" and all(shutil.which(tool) for tool in
                         ("secret-tool", "gnome-keyring-daemon", "dbus-daemon", "busctl")),
                         "requires Ubuntu desktop packages and libsecret-tools")
    def test_libsecret_survives_a_new_user_bus_and_wrong_key(self):
        with tempfile.TemporaryDirectory() as home, mock.patch.dict(os.environ, {
            "HOME": home, "PATH": "/usr/bin:/bin", "LANG": "C.UTF-8",
            "XDG_DATA_HOME": home + "/.local/share", "XDG_CONFIG_HOME": home + "/.config",
            "XDG_CACHE_HOME": home + "/.cache",
        }, clear=True):
            key = secrets.token_hex(32).encode()
            sample = secrets.token_hex(16).encode()
            with private_bus(home):
                self.assertEqual(prepare(), "create-keyring")
                self.assertIsNone(prepare(key))
                sp.run(["secret-tool", "store", "--label=Test", "purpose", "test"],
                       check=True, input=sample, timeout=6)
            with private_bus(home):
                self.assertEqual(prepare(), "unlock-keyring")
                with self.assertRaises(RuntimeError):
                    prepare(secrets.token_hex(32).encode())
                self.assertTrue(guest.locked())
                self.assertIsNone(prepare(key))
                self.assertIsNone(prepare())
                saved = sp.check_output(["secret-tool", "lookup", "purpose", "test"], timeout=6)
                self.assertTrue(saved.strip() == sample)
                for path in Path(home, ".local/share").rglob("*"):
                    if path.is_file():
                        data = path.read_bytes()
                        self.assertTrue(key not in data and sample not in data)


@contextmanager
def private_bus(home):
    with tempfile.TemporaryDirectory(dir=home) as runtime, ExitStack() as stack:
        root = Path(runtime)
        (root / "keyring").mkdir(mode=0o700)
        stack.enter_context(mock.patch.object(guest, "RUNTIME", root))
        guest.desktop_bus()
        for command, path in (
            (["dbus-daemon", "--session", "--nofork", "--address=unix:path=" + str(root / "bus")], root / "bus"),
            (["gnome-keyring-daemon", "--foreground", "--components=secrets",
              "--control-directory=" + str(root / "keyring")], root / "keyring/control"),
        ):
            child = sp.Popen(command, **guest.QUIET)
            stack.callback(child.wait, timeout=4)
            stack.callback(child.terminate)
            for _ in range(100):
                if path.is_socket():
                    break
                time.sleep(.03)
            else:
                raise RuntimeError("test socket unavailable")
        for _ in range(100):
            if b"org.freedesktop.secrets" in sp.check_output(["busctl", "--user", "list", "--acquired"], timeout=3):
                break
            time.sleep(.03)
        else:
            raise RuntimeError("test daemon unavailable")
        yield


if __name__ == "__main__":
    unittest.main()
