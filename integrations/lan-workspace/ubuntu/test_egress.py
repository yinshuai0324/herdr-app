"""Pure regressions for the guest IP gate. Uses Python 3 and PyYAML like the guest."""
from contextlib import ExitStack
import importlib.util
import io
import json
import tempfile
from pathlib import Path
import unittest
from unittest import mock

spec = importlib.util.spec_from_file_location("guest", Path(__file__).with_name("mihomo-guest.py"))
guest = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guest)


class ExitAddressTests(unittest.TestCase):
    def test_updating_guard_keeps_networkd_and_ssh_running(self):
        for active in [True, False]:
            with self.subTest(active=active), mock.patch.object(guest.subprocess, "run") as query, \
                 mock.patch.object(guest, "boot_guard") as apply_rules, mock.patch.object(guest, "run") as run:
                query.return_value.returncode = 0 if active else 3
                guest.activate_guard()
                query.assert_called_once_with(["systemctl", "is-active", "--quiet", guest.GUARD], timeout=10)
                if active:
                    apply_rules.assert_called_once_with()
                    run.assert_not_called()
                else:
                    run.assert_called_once_with("systemctl", "start", guest.GUARD)
                    apply_rules.assert_not_called()

    def test_trace_requires_one_valid_ip_and_correct_host_and_status(self):
        host = "1.1.1.1"
        def observed(response):
            return guest.observed_ip(response.encode(), host)
        self.assertEqual(observed("h=1.1.1.1\nip=203.0.113.19\n\n200"), guest.expected_ip("203.0.113.19"))
        for response in ("h=elsewhere\nip=203.0.113.19\n200", "h=1.1.1.1\nip=203.0.113.19\n302",
                         "h=1.1.1.1\nip=bad\n200", "h=1.1.1.1\nip=203.0.113.19\nip=203.0.113.20\n200"):
            self.assertIsNone(observed(response))

    def test_expected_address_is_literal_and_normalized(self):
        for value in (None, "", "proxy.example", "1.2.3.4:80", "1.2.3.0/24", "fe80::1%eth0"):
            self.assertIsNone(guest.expected_ip(value))
        self.assertEqual(guest.expected_ip("2001:0db8::01"), guest.expected_ip("2001:db8::1"))
        self.assertNotEqual(guest.expected_ip("203.0.113.1"), guest.expected_ip("203.0.113.11"))

    def test_watchdog_grants_only_the_assigned_ip_and_revokes_on_error(self):
        for assigned, response, allowed in [
            ("192.0.2.1", "192.0.2.1", True),
            ("192.0.2.1", "192.0.2.11", False),
            ("192.0.2.1", None, False),
            ("192.0.2.1", TimeoutError(), False),
            ("", None, False),
        ]:
            with self.subTest(assigned=assigned, response=response):
                path = mock.Mock()
                path.read_text.return_value = assigned
                with mock.patch.object(guest, "EXPECTED", path), mock.patch.object(guest, "check") as probe, \
                     mock.patch.object(guest, "refresh") as gate, mock.patch.object(guest, "status"), \
                     mock.patch.object(guest.time, "sleep", side_effect=KeyboardInterrupt):
                    if isinstance(response, Exception):
                        probe.side_effect = response
                    else:
                        probe.return_value = guest.expected_ip(response)
                    with self.assertRaises(KeyboardInterrupt):
                        guest.watch()
                    gate.assert_called_once_with(allowed)
                    if not assigned:
                        probe.assert_not_called()

    def test_quiesced_rules_ignore_even_a_late_watchdog_grant(self):
        with mock.patch.object(guest, "run", return_value=b"[]"), mock.patch.object(guest.pwd, "getpwnam"):
            closed = guest.rules(set()).decode()
            online = guest.rules({("192.0.2.9", 443)}).decode()
        for rule in ("oifname @online accept", "iifname @online", "th dport @dns_online return", 'socket cgroupv2 level 1 "duodianproxy.slice"', "ct direction reply ct mark @verified_marks accept", "ct mark set 0xd02 accept"):
            self.assertNotIn(rule, closed)
            self.assertIn(rule, online)
        self.assertIn("policy drop", closed)
        self.assertIn("ct direction reply tcp sport 22 accept", closed)

    def test_all_inline_endpoints_can_bootstrap_before_dns_opens(self):
        cfg = guest.read_config("""
hosts: {a.example: 192.0.2.40}
proxies:
  - {name: first, type: http, server: a.example, port: 443}
  - {name: second, type: anytls, server: b.example, port: 4874}
proxy-providers:
  local:
    payload: [{name: backup, type: socks5, server: '2001:db8::5', port: 8080}]
""")
        endpoints, hosts = guest.bootstrap_routes(cfg, {"a.example": ["192.0.2.1"], "b.example": ["192.0.2.2"]})
        self.assertEqual(endpoints, {("192.0.2.40", 443), ("192.0.2.2", 4874), ("2001:db8::5", 8080)})
        self.assertEqual(hosts, ["192.0.2.2 b.example", "192.0.2.40 a.example"])

    def test_validation_and_service_credential_receive_original_bytes(self):
        original = "\ufeff" + """# retain comments, Unicode and CRLF
tun: {enable: true, auto-route: true, device: duodian0}
dns: {enable: true, listen: '127.0.0.1:1053'}
proxies: [{name: 节点, type: http, server: 192.0.2.9, port: 80}]
rules: ["DOMAIN-SUFFIX,duodian.com,DIRECT", "MATCH,节点"]
""".replace("\n", "\r\n")
        payload = {"yaml": original, "expectedIp": "203.0.113.20", "addresses": {}}
        with ExitStack() as stack:
            data = Path(stack.enter_context(tempfile.TemporaryDirectory()))
            def patch(obj, attr, **kwargs):
                return stack.enter_context(mock.patch.object(obj, attr, **kwargs))
            patch(guest, "DATA", new=data)
            patch(guest.sys, "stdin", new=io.StringIO(json.dumps(payload)))
            patch(guest, "stop_proxy")
            patch(guest, "status")
            patch(guest, "atomic")
            patch(guest, "rules")
            patch(guest.os, "chown")
            patch(guest.pwd, "getpwnam")
            patch(Path, "unlink")
            runner = patch(guest, "run", return_value=b"encrypted")
            guest.apply("a" * 64, "b" * 64)
            for command in ("runuser", "systemd-creds"):
                inputs = [c.kwargs.get("input") for c in runner.call_args_list if c.args[0] == command]
                self.assertEqual(inputs, [original.encode()])

    def test_incomplete_or_invalid_templates_cannot_start(self):
        self.assertEqual(guest.template_error(guest.read_config("a: [")), guest.INVALID)
        self.assertEqual(guest.template_error({"proxies": []}), guest.BAD_TUN)
        self.assertEqual(guest.template_error({"tun": {"enable": True, "device": "duodian0", "auto-route": True}}), guest.BAD_DNS)


if __name__ == "__main__":
    unittest.main()
