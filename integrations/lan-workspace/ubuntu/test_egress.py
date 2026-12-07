"""Pure regressions for the guest IP gate. Uses Python 3 and PyYAML like the guest."""
import importlib.util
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

    def test_live_config_cannot_switch_to_an_unchecked_outbound(self):
        raw = """proxies:
  - { name: first, type: http, server: a.example, port: 443 }
  - { name: second, type: socks5, server: b.example, port: 8080 }
rules: ["MATCH,DIRECT"]
"""
        result, allowed = guest.config_from(guest.safe_nodes(raw),
            {"a.example": ["192.0.2.1"], "b.example": ["192.0.2.2"]}, guest.expected_ip("203.0.113.19"))
        config = guest.yaml.safe_load(result)
        self.assertEqual(allowed, {("192.0.2.1", 443)})
        self.assertEqual(config["proxy-groups"][0]["proxies"], ["first"])
        self.assertEqual(config["rules"], ["MATCH," + guest.GROUP])
        self.assertFalse(guest.safe_nodes("mode: direct\n" + raw))


if __name__ == "__main__":
    unittest.main()
