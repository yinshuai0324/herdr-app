"""Desktop login tests. The Linux smoke test uses a private bus and disposable home."""
from contextlib import contextmanager, ExitStack
import importlib.util
import hashlib
import io
import json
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


class DesktopLayerTests(unittest.TestCase):
    def test_only_archives_matching_local_apt_index_are_reused(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "trusted.deb").write_bytes(b"trusted")
            (root / "unmatched.deb").write_bytes(b"untrusted")
            (root / "secrets.txt").write_bytes(b"do-not-export")
            stream = io.BytesIO()
            guest.write_layer(root, stream)
            self.assertNotIn(b"do-not-export", stream.getvalue())
            sha = hashlib.sha256(b"trusted").hexdigest()
            index = dict(guest.cache_names(io.StringIO(
                f"Package: xfwm4\nVersion: 1:2.3\nArchitecture: arm64\nSHA256: {sha}\n\n"
                "Package: ../../escape\nVersion: 4\nArchitecture: arm64\nSHA256: fake\n\n")))
            self.assertEqual(index, {sha: "xfwm4_1%3a2.3_arm64.deb"})
            restored = root / "restored"
            restored.mkdir()
            stream.seek(0)
            guest.read_layer(stream, restored, index)
            self.assertEqual([path.read_bytes() for path in restored.iterdir()], [b"trusted"])
            for invalid in [b"", stream.getvalue()[:-1], stream.getvalue() + b"extra", bytes([255]) * 8]:
                with self.assertRaises(RuntimeError):
                    guest.read_layer(io.BytesIO(invalid), restored, index)


class CindyTests(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.root = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        for key in ("INSTALL_LOCK", "PROGRESS", "CINDY_PROGRESS", "CINDY_RECEIPT", "CINDY_BUILD_INFO",
                    "AUTH_READY", "AUTH_RETRY"):
            stack.enter_context(mock.patch.object(guest, key, self.root / key))
        self.active = stack.enter_context(mock.patch.object(guest, "active", return_value=False))
        self.connection = stack.enter_context(mock.patch.object(guest.http.client, "HTTPSConnection")).return_value
        self.response = self.connection.getresponse.return_value.__enter__.return_value
        self.response.status = 200
        self.response.length = 4
        self.response.read.side_effect = [b"data", b""]
        self.response.getheader.return_value = "jXd/OF09/siBXSD3SWAm3A=="
        self.run = stack.enter_context(mock.patch.object(guest, "run"))
        self.inspect = stack.enter_context(mock.patch.object(guest.sp, "check_output"))
        self.package = stack.enter_context(mock.patch.object(guest, "package_version", return_value=None))
        stack.enter_context(mock.patch.dict(os.environ))

    def test_auth_repair_only_joins_existing_idle_desktops_once(self):
        self.assertTrue(set(guest.AUTH_PACKAGES).issubset(guest.PACKAGES))
        os.environ["SUDO_UID"] = "501"
        with mock.patch.object(guest, "installed", return_value=False) as installed, \
                mock.patch.object(guest, "service") as service:
            guest.begin_auth_repair()
            guest.AUTH_RETRY.unlink()
            installed.return_value = True
            self.active.side_effect = lambda unit: unit == guest.CINDY_INSTALL
            guest.begin_auth_repair()
            service.assert_not_called()
            self.active.side_effect = None
            guest.begin_auth_repair()
            guest.begin_auth_repair()
            guest.AUTH_RETRY.unlink()
            guest.AUTH_READY.touch()
            guest.begin_auth_repair()
            service.assert_called_once_with(guest.AUTH_INSTALL, "auth-worker-501")

    def test_auth_repair_does_not_upgrade_cindy_or_restart_desktop(self):
        with mock.patch.object(guest.os, "access", return_value=True), \
                mock.patch.object(Path, "is_socket", return_value=False):
            guest.repair_auth(501)
        commands = [call.args for call in self.run.call_args_list]
        self.assertEqual(commands[-1], ("systemctl", "start", "polkit.service"))
        self.assertIn("--no-upgrade", commands[1])
        self.assertEqual(commands[1][-3:], guest.AUTH_PACKAGES)
        self.assertTrue(guest.AUTH_READY.exists())
        self.assertFalse(guest.PROGRESS.exists())

    def test_update_uses_installed_edition_and_checks_hash_before_installing(self):
        for edition in ("cn", "global"):
            self.inspect.side_effect = ["cindy", "1.2.3", "arm64"]
            self.package.side_effect = ["1.0", "1.0", "1.0", "1.2.3"]
            guest.CINDY_BUILD_INFO.write_text("cindy-linux-v1\n1.0\narm64\n" + edition)
            item = dict(file="app/linux-arm64/cindy-1.2.3-arm64.deb", size=4, sha256=hashlib.sha256(b"data").hexdigest())
            self.response.read.side_effect = [json.dumps(dict(app=dict(version="1.2.3", installer=item))), b"data", b""]
            guest.install_cindy(edition, update=True)
            self.assertEqual(self.connection.request.call_args.args[1], "/cindy/" + item["file"])
            self.assertNotIn("--allow-downgrades", self.run.call_args.args)
            self.assertIn("install", self.run.call_args.args)

    def test_update_rejects_bad_manifest_and_corrupt_packages(self):
        self.package.return_value = "1.0"
        guest.CINDY_BUILD_INFO.write_text("cindy-linux-v1\n1.0\narm64\ncn")
        for path in ("https://example.com/pkg.deb", "app/linux-arm64/cindy-1.2.3-arm64.deb"):
            item = dict(file=path, size=4, sha256="a" * 64)
            self.response.read.side_effect = [json.dumps(dict(app=dict(version="1.2.3", installer=item))), b"data", b""]
            with self.assertRaises(RuntimeError):
                guest.install_cindy("cn", update=True)
        self.inspect.assert_not_called()
        self.assertFalse(any(cmd.args[0] == "apt-get" for cmd in self.run.call_args_list))

    def test_update_never_allows_a_downgrade(self):
        self.package.return_value = "1.2.3"
        guest.CINDY_BUILD_INFO.write_text("cindy-linux-v1\n1.2.3\narm64\ncn")
        self.run.side_effect = sp.CalledProcessError(1, "dpkg")
        with mock.patch.object(guest, "cindy_release", return_value=("1.1.1", {})):
            with self.assertRaisesRegex(RuntimeError, "保留当前版本"):
                guest.install_cindy("cn", update=True)
        self.run.assert_called_once_with("dpkg", "--compare-versions", "1.1.1", "gt", "1.2.3")

    def test_update_current_version_is_a_noop_and_unknown_edition_rejected(self):
        os.environ["SUDO_UID"] = "501"
        self.package.return_value = "1.2.3"
        with mock.patch.object(guest, "installed", return_value=True), mock.patch.object(guest, "service") as service:
            self.inspect.return_value = "arm64"
            with self.assertRaisesRegex(RuntimeError, "无法识别"):
                guest.begin_cindy("update")
            service.assert_not_called()
            guest.CINDY_BUILD_INFO.write_text("cindy-linux-v1\n1.2.3\narm64\nglobal")
            guest.begin_cindy("update")
            service.assert_called_once_with(guest.CINDY_INSTALL, "cindy-update-global-501")
        with mock.patch.object(guest, "cindy_release", return_value=("1.2.3", {})):
            guest.install_cindy("global", update=True)
        self.assertIn("已是最新版", guest.cindy_status()["message"])
        self.run.assert_not_called()

    def test_cached_update_is_bounded_unprivileged_and_authenticated(self):
        item = dict(file="app/linux-arm64/cindy-1.2.3-arm64.deb", size=4, sha256=hashlib.sha256(b"data").hexdigest())
        dest = self.root / "update.deb"
        for data in (b"evil", b"extra", b"data"):
            def copy(args, **kwargs):
                self.assertEqual(kwargs["user"], 501)
                self.assertEqual(kwargs["extra_groups"], [])
                self.assertEqual(args[2], "5")
                self.assertEqual(args[-1], self.root / ".config/Cindy/updates/cindy-1.2.3-arm64.deb")
                kwargs["stdout"].write(data)
                return sp.CompletedProcess(args, 0)
            with mock.patch.object(guest.pwd, "getpwuid", return_value=mock.Mock(pw_dir=self.root, pw_gid=501)), \
                    mock.patch.object(guest.sp, "run", side_effect=copy):
                self.assertEqual(guest.cached_cindy(501, dest, item), data == b"data")
                self.assertEqual(dest.exists(), data == b"data")

    def test_desktop_required_and_repeated_request_joins_running_install(self):
        with mock.patch.object(guest, "installed", return_value=False):
            with self.assertRaisesRegex(RuntimeError, "桌面环境"):
                guest.begin_cindy("global")
        self.inspect.return_value = "arm64"
        with mock.patch.object(guest, "installed", return_value=True), mock.patch.object(guest, "service") as service:
            job = guest.begin_cindy("global")
            self.active.side_effect = lambda unit: unit == guest.CINDY_INSTALL
            self.assertEqual(guest.begin_cindy("cn"), job)
            service.assert_called_once_with(guest.CINDY_INSTALL, "cindy-worker-global")
        self.connection.request.assert_not_called()

    def test_install_verifies_deb_and_removes_the_temporary_download(self):
        self.inspect.side_effect = ["cindy", "0.1.180", "arm64"]
        self.package.return_value = "0.1.180"
        self.assertEqual(guest.cindy_status()["message"], "已安装 0.1.180")
        guest.install_cindy("cn")
        self.connection.request.assert_called_once_with("GET", "/c/other/cindy-cn-arm64.deb",
                                                        headers={"Cache-Control": "no-cache"})
        args = self.run.call_args.args
        self.assertEqual(args[0], "apt-get")
        self.assertIn("--no-remove", args)
        self.assertIn("--reinstall", args)
        self.assertNotIn("--allow-downgrades", args)
        self.assertEqual(args[-2], "install")
        self.assertTrue(Path(args[-1]).is_absolute())
        self.assertFalse(Path(args[-1]).exists())
        self.assertEqual(guest.cindy_status()["message"], "已安装大陆版 0.1.180")
        self.assertEqual(guest.cindy_status()["edition"], "cn")
        self.package.return_value = None
        self.assertEqual(guest.cindy_status()["status"], "missing")

    def test_manual_install_and_same_version_switch_use_actual_edition(self):
        self.package.return_value = "1.0"
        guest.CINDY_BUILD_INFO.write_text("cindy-linux-v1\n1.0\narm64\nglobal\nCindy\n")
        self.assertEqual(guest.cindy_status()["edition"], "global")
        guest.CINDY_RECEIPT.write_text('{"edition":"cn","version":"1.0","package":"cindy"}')
        self.assertEqual(guest.cindy_status()["edition"], "global")
        self.package.return_value = None
        self.assertEqual(guest.cindy_status(), {"status": "missing"})

    def test_uninstall_joins_running_job_and_removes_only_cindy(self):
        guest.CINDY_RECEIPT.write_text('{"edition":"cn","version":"1.0","package":"cindy"}')
        self.package.return_value = "1.0"
        with mock.patch.object(guest, "installed", return_value=True), mock.patch.object(guest, "service") as service:
            job = guest.begin_cindy("uninstall")
            self.assertEqual(job["status"], "uninstalling")
            self.active.side_effect = lambda unit: unit == guest.CINDY_INSTALL
            self.assertEqual(guest.begin_cindy("cn"), job)
            service.assert_called_once_with(guest.CINDY_INSTALL, "cindy-remove-worker")
        self.package.side_effect = ["1.0", None]
        guest.uninstall_cindy()
        self.run.assert_called_once_with("dpkg", "--remove", "cindy", timeout=None)
        self.connection.request.assert_not_called()
        self.assertFalse(guest.CINDY_RECEIPT.exists())
        self.assertFalse(guest.CINDY_PROGRESS.exists())

    def test_failed_uninstall_preserves_installed_state_and_rejects_unrelated_packages(self):
        self.package.return_value = "1.0"
        guest.CINDY_RECEIPT.write_text('{"package":"unrelated"}')
        with self.assertRaisesRegex(RuntimeError, "安装记录"):
            guest.uninstall_cindy()
        self.run.assert_not_called()
        guest.CINDY_RECEIPT.write_text('{"edition":"cn","version":"1.0","package":"cindy"}')
        with self.assertRaisesRegex(RuntimeError, "仍处于已安装"):
            guest.uninstall_cindy()
        job = guest.cindy_status()
        self.assertEqual((job["status"], job["edition"]), ("installed", "cn"))
        self.assertIn("卸载 Cindy 失败", job["message"])

    def test_switching_editions_permits_only_a_requested_older_version(self):
        for edition, old, new, result in [("cn", "0.1.181", "0.1.180", 0), ("global", "0.1.180", "0.1.181", 1)]:
            with self.subTest(edition=edition), mock.patch.object(guest.sp, "run") as compare:
                self.inspect.side_effect = ["cindy", new, "arm64"]
                self.package.side_effect = [old, new]
                self.response.read.side_effect = [b"data", b""]
                compare.return_value.returncode = result
                guest.install_cindy(edition)
                self.assertEqual(compare.call_args.args[0], ["dpkg", "--compare-versions", old, "gt", new])
                self.assertEqual("--allow-downgrades" in self.run.call_args.args, result == 0)
                self.assertIn("--no-remove", self.run.call_args.args)

    def test_download_errors_never_invoke_apt(self):
        for status, size, digest in [(404, 4, None), (302, 4, None), (200, 9, None), (200, 4, "wrong")]:
            with self.subTest(status=status, size=size, digest=digest):
                self.response.status = status
                self.response.length = size
                self.response.read.side_effect = [b"data", b""]
                self.response.getheader.return_value = digest
                with self.assertRaises(RuntimeError):
                    guest.install_cindy("global")
                self.assertEqual(guest.cindy_status()["status"], "error")
                self.assertEqual(self.connection.request.call_args.args[1], "/c/other/cindy-global-arm64.deb")
                self.run.assert_not_called()
                self.inspect.assert_not_called()

    def test_wrong_package_or_architecture_never_installed(self):
        for name, arch in [("other-app", "arm64"), ("cindy", "amd64")]:
            self.inspect.side_effect = [name, "1.0", arch]
            self.response.read.side_effect = [b"data", b""]
            with self.assertRaisesRegex(RuntimeError, "不匹配"):
                guest.install_cindy("cn")
            self.run.assert_not_called()

    def test_failed_apt_does_not_claim_success(self):
        self.inspect.side_effect = ["cindy", "1.0", "arm64"]
        self.run.side_effect = guest.sp.CalledProcessError(100, ["apt-get"])
        with self.assertRaises(guest.sp.CalledProcessError):
            guest.install_cindy("cn")
        self.assertEqual(guest.cindy_status()["status"], "error")
        self.assertFalse(guest.CINDY_RECEIPT.exists())
        self.assertFalse(Path(self.run.call_args.args[-1]).exists())


class CindyStartupTests(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        root = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        self.binary = root / "cindy"
        self.binary.touch(mode=0o700)
        stack.enter_context(mock.patch.object(guest, "ROOT", root))
        stack.enter_context(mock.patch.object(guest, "CINDY_BIN", self.binary))
        stack.enter_context(mock.patch.object(guest, "RFB", mock.Mock(is_socket=lambda: True)))
        stack.enter_context(mock.patch.object(guest.os, "getuid", return_value=1000))
        stack.enter_context(mock.patch.object(guest.os, "umask"))
        stack.enter_context(mock.patch.object(guest, "desktop_bus"))
        stack.enter_context(mock.patch.object(guest, "status", return_value={"status": "installed"}))
        self.output = stack.enter_context(mock.patch.object(sys, "stdout", io.StringIO()))
        self.package = stack.enter_context(mock.patch.object(guest, "cindy_package", return_value=("cindy", "1", "cn")))
        self.installed = stack.enter_context(mock.patch.object(guest, "installed", return_value=True))
        self.units = set()
        stack.enter_context(mock.patch.object(guest, "active", side_effect=self.units.__contains__))
        self.running = stack.enter_context(mock.patch.object(guest, "cindy_running", return_value=False))
        self.keyring = stack.enter_context(mock.patch.object(guest, "prepare_keyring", return_value=None))
        self.service = stack.enter_context(mock.patch.object(guest, "service",
                                  side_effect=lambda unit, action: self.units.add(unit)))
        self.run = stack.enter_context(mock.patch.object(guest, "run"))
        self.wm = stack.enter_context(mock.patch.object(guest.sp, "run",
                                  return_value=sp.CompletedProcess([], 0, stdout=b"window id # 0x2001")))

    def test_skip_missing_busy_or_running_without_opening_a_desktop(self):
        self.binary.unlink()
        guest.main("start-cindy")
        self.package.assert_not_called()
        self.binary.touch(mode=0o700)
        self.units.add(guest.CINDY_INSTALL)
        guest.main("start-cindy")
        self.units.clear()
        self.package.return_value = ("cindy", None, None)
        guest.main("start-cindy")
        self.package.return_value = ("cindy", "1", "global")
        self.installed.return_value = False
        guest.main("start-cindy")
        self.installed.return_value = True
        self.running.return_value = True
        guest.main("start-cindy")
        self.assertEqual(self.output.getvalue().splitlines(), ["skipped"] * 5)
        self.keyring.assert_not_called()
        self.service.assert_not_called()
        self.run.assert_not_called()

    def test_unlocks_then_starts_a_user_service_in_the_guest_display(self):
        self.keyring.side_effect = ["unlock-keyring", None]
        guest.main("start-cindy")
        self.service.assert_not_called()
        guest.main("start-cindy")
        self.assertEqual(self.output.getvalue().splitlines(), ["unlock-keyring", "ready"])
        self.service.assert_called_once_with(guest.UNIT, "session")
        args = self.run.call_args.args
        self.assertEqual(args[:2], ("systemd-run", "--user"))
        self.assertIn("--property=PartOf=" + guest.UNIT, args)
        self.assertIn("--setenv=DISPLAY=" + guest.DISPLAY, args)
        self.assertIn("--setenv=XAUTHORITY=" + str(guest.ROOT / "Xauthority"), args)
        self.assertEqual(args[-1], str(self.binary))

    def test_reuses_desktop_and_rechecks_for_xfce_autostart(self):
        self.package.return_value = ("cindy", "1", "global")
        self.units.add(guest.UNIT)
        guest.main("start-cindy")
        self.running.side_effect = [False, True]
        guest.main("start-cindy")
        self.keyring.assert_not_called()
        self.service.assert_not_called()
        self.run.assert_called_once()

    def test_no_launch_if_window_manager_never_appears(self):
        self.units.add(guest.UNIT)
        self.wm.return_value = sp.CompletedProcess([], 0, stdout=b"no such atom")
        with mock.patch.object(time, "monotonic", side_effect=[0, 1, 14]), mock.patch.object(time, "sleep"):
            with self.assertRaisesRegex(RuntimeError, "Xfce"):
                guest.main("start-cindy")
        self.run.assert_not_called()


class DesktopTests(unittest.TestCase):
    def test_waits_for_login_collection_properties_but_never_assumes_unlocked(self):
        unavailable = sp.CalledProcessError(1, ["busctl"])
        with mock.patch.object(guest, "bus", side_effect=[unavailable, True]) as bus, mock.patch.object(time, "sleep"):
            self.assertTrue(guest.locked())
            self.assertEqual(bus.call_count, 2)
            bus.side_effect = unavailable
            with self.assertRaises(sp.CalledProcessError):
                guest.locked()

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
