import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

from engine import gsheets_auth as auth


class RecordingPopen(subprocess.Popen):
    instances = []

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        RecordingPopen.instances.append(self)


def make_cmd_wrapper(folder, name, script_body):
    script = Path(folder) / (name + ".py")
    script.write_text(script_body, encoding="utf-8")
    wrapper = Path(folder) / (name + ".cmd")
    wrapper.write_text(
        '@echo off\r\n"' + sys.executable + '" "' + str(script) + '" %*\r\n',
        encoding="ascii",
    )
    return wrapper


class BinaryDiscovery(unittest.TestCase):
    def test_probe_priority_explicit_then_path_then_candidates(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            explicit = root / "gsheets.exe"
            explicit.write_bytes(b"fixture")
            path_dir = root / "pathbin"
            path_dir.mkdir()
            path_bin = path_dir / "gsheets.exe"
            path_bin.write_text("@echo off\r\n", encoding="ascii")
            candidate = root / "home-candidate" / "gsheets.exe"
            candidate.parent.mkdir()
            candidate.write_bytes(b"fixture")
            home = root / "home"
            home.mkdir()
            env = {"PATH": str(path_dir), "HOME": str(home), "USERPROFILE": str(home)}

            self.assertEqual(
                auth.locate_binary(str(explicit), env=env, home=str(home), candidates=[candidate]),
                str(explicit.resolve()),
            )
            self.assertEqual(
                auth.locate_binary(None, env=env, home=str(home), candidates=[candidate]),
                str(path_bin.resolve()),
            )
            self.assertEqual(
                auth.locate_binary(None, env={"PATH": "", "HOME": str(home)}, home=str(home), candidates=[candidate]),
                str(candidate.resolve()),
            )
            self.assertIsNone(
                auth.locate_binary(None, env={"PATH": "", "HOME": str(home)}, home=str(home), candidates=[])
            )

    def test_status_missing_binary_shape(self):
        result = auth.probe_status(
            None, env={"PATH": "", "HOME": ""}, home=tempfile.gettempdir(), candidates=[]
        )
        self.assertEqual(
            set(result), {"binary_found", "binary_path", "authenticated", "masked_email", "reason"}
        )
        self.assertFalse(result["binary_found"])
        self.assertIsNone(result["binary_path"])
        self.assertFalse(result["authenticated"])
        self.assertIsNone(result["masked_email"])


class RedactionAndParsing(unittest.TestCase):
    def test_email_masking_and_idempotence(self):
        self.assertEqual(auth.mask_email("demo.user@example.com"), "d***r@example.com")
        self.assertEqual(auth.mask_email("x@example.com"), "x***@example.com")
        self.assertEqual(auth.mask_email("v***4@example.com"), "v***4@example.com")
        self.assertIsNone(auth.mask_email("not-an-email"))
        self.assertIsNone(auth.mask_email(""))

    def test_auth_status_parses_json_and_never_echoes_token_or_email(self):
        raw = json.dumps(
            {
                "authenticated": True,
                "email": "demo.user@example.com",
                "access_token": "fixture-token-value-should-never-appear",
                "refresh_token": "fixture-refresh-token-never-appear",
            }
        )
        parsed = auth.parse_auth_status(raw)
        self.assertTrue(parsed["authenticated"])
        self.assertEqual(parsed["masked_email"], "d***r@example.com")
        self.assertNotIn("demo.user@example.com", json.dumps(parsed, ensure_ascii=False))
        self.assertNotIn("fixture-token", json.dumps(parsed, ensure_ascii=False))
        denied = auth.parse_auth_status(
            json.dumps({"status": "unauthenticated", "account": "demo.user@example.com", "token": "x"})
        )
        self.assertFalse(denied["authenticated"])
        self.assertIsNone(denied["masked_email"])
        self.assertIn("未授权", denied["reason"])
        plain = auth.parse_auth_status("Authenticated as demo.user@example.com")
        self.assertTrue(plain["authenticated"])
        self.assertEqual(plain["masked_email"], "d***r@example.com")
        plain_denied = auth.parse_auth_status("Not logged in. Run auth login.")
        self.assertFalse(plain_denied["authenticated"])
        self.assertIsNone(plain_denied["masked_email"])

    def test_expired_access_token_with_refresh_token_stays_authenticated(self):
        refreshable = auth.parse_auth_status(
            json.dumps({
                "authenticated": True,
                "is_expired": True,
                "has_refresh_token": True,
                "email": "demo.user@example.com",
            })
        )
        self.assertTrue(refreshable["authenticated"])
        self.assertEqual(refreshable["masked_email"], "d***r@example.com")

        dead = auth.parse_auth_status(
            json.dumps({
                "authenticated": True,
                "is_expired": True,
                "has_refresh_token": False,
                "email": "demo.user@example.com",
            })
        )
        self.assertFalse(dead["authenticated"])
        self.assertIsNone(dead["masked_email"])

        with_token_str = auth.parse_auth_status(
            json.dumps({
                "authenticated": True,
                "is_expired": True,
                "refresh_token": "fixture-refresh-token",
                "email": "demo.user@example.com",
            })
        )
        self.assertTrue(with_token_str["authenticated"])

    def test_probe_status_does_not_double_mask(self):
        with tempfile.TemporaryDirectory() as tmp:
            binary = Path(tmp) / "gsheets.exe"
            binary.write_bytes(b"fixture")
            result = auth.probe_status(
                str(binary),
                runner=lambda path: {
                    "authenticated": True,
                    "masked_email": "d***r@example.com",
                    "reason": "已授权",
                },
            )
            self.assertEqual(result["masked_email"], "d***r@example.com")
            self.assertEqual(result["binary_path"], str(binary.resolve()))

    def test_oauth_url_extraction_and_callback_normalization(self):
        url = (
            "https://accounts.google.com/o/oauth2/v2/auth?client_id=fixture-client.apps.googleusercontent.com"
            "&redirect_uri=http%3A%2F%2Flocalhost%3A8765%2Fcallback&response_type=code"
            "&scope=openid%20email&state=fixture-state"
        )
        self.assertEqual(auth.extract_auth_url("Open this URL: " + url + "\n"), url)
        self.assertEqual(auth.extract_auth_url("\x1b[32mOpen:\x1b[0m " + url + "\x1b[0m\n"), url)
        escaped = url.replace("&", "&amp;")
        self.assertEqual(auth.extract_auth_url("<p>" + escaped + "</p>"), url)
        self.assertIsNone(auth.extract_auth_url("https://example.com/not-oauth?client_id=x"))
        self.assertIsNone(auth.extract_auth_url(url.split("?")[0] + "?"))
        self.assertIsNone(auth.extract_auth_url(url.replace("accounts.google.com", "evil.example.com")))
        callback = "http://localhost:8765/callback?code=fixture-code&state=fixture-state"
        self.assertEqual(auth.normalize_callback(callback + "\n"), callback)
        self.assertEqual(
            auth.normalize_callback(json.dumps({"url": callback})), callback
        )
        self.assertEqual(auth.normalize_callback('{"code":"fixture-code"}'), "fixture-code")
        self.assertIsNone(auth.normalize_callback("two words with spaces"))
        self.assertIsNone(auth.normalize_callback(""))


class LoginBridge(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.oauth_url = (
            "https://accounts.google.com/o/oauth2/v2/auth?client_id=fixture-client.apps.googleusercontent.com"
            "&redirect_uri=http%3A%2F%2Flocalhost%3A8765%2Fcallback&response_type=code"
            "&scope=openid%20email&state=fixture-state"
        )
        cls.callback = "http://localhost:8765/callback?code=fixture-code&state=fixture-state"

    def test_stdin_callback_forwards_and_emits_url_then_done(self):
        body = "\n".join(
            [
                "import json, sys",
                "url = " + repr(self.oauth_url),
                "expected = " + repr(self.callback),
                "sys.stderr.write('Authorize here: ' + url + '\\n')",
                "sys.stderr.flush()",
                "line = sys.stdin.readline().strip()",
                "if line != expected:",
                "    sys.stdout.write(json.dumps({'authenticated': False}) + '\\n')",
                "    sys.exit(3)",
                "sys.stdout.write(json.dumps({'authenticated': True, 'email': 'demo.user@example.com'}) + '\\n')",
                "sys.stdout.flush()",
            ]
        )
        RecordingPopen.instances = []
        with tempfile.TemporaryDirectory() as tmp:
            wrapper = make_cmd_wrapper(tmp, "fake_gsheets", body)
            output = io.StringIO()
            ok = auth.run_login(
                str(wrapper),
                input_stream=io.StringIO(self.callback + "\n"),
                output=output,
                timeout=8.0,
                popen_factory=RecordingPopen,
            )
        self.assertTrue(ok)
        events = [json.loads(line) for line in output.getvalue().splitlines() if line.strip()]
        self.assertEqual([event["type"] for event in events], ["auth_url", "done"])
        self.assertEqual(events[0]["url"], self.oauth_url)
        self.assertTrue(events[1]["authenticated"])
        self.assertEqual(events[1]["masked_email"], "d***r@example.com")
        self.assertNotIn("demo.user@example.com", output.getvalue())
        self.assertNotIn("fixture-code", output.getvalue())
        self.assertTrue(RecordingPopen.instances)
        self.assertIsNotNone(RecordingPopen.instances[0].poll())

    def test_timeout_terminates_and_reaps_child(self):
        body = "\n".join(
            [
                "import sys, time",
                "url = " + repr(self.oauth_url),
                "sys.stdout.write('Open ' + url + '\\n')",
                "sys.stdout.flush()",
                "time.sleep(30)",
            ]
        )
        RecordingPopen.instances = []
        started = time.monotonic()
        with tempfile.TemporaryDirectory() as tmp:
            wrapper = make_cmd_wrapper(tmp, "slow_gsheets", body)
            output = io.StringIO()
            ok = auth.run_login(
                str(wrapper),
                input_stream=io.StringIO(""),
                output=output,
                timeout=0.3,
                popen_factory=RecordingPopen,
            )
        elapsed = time.monotonic() - started
        self.assertFalse(ok)
        self.assertLess(elapsed, 4.0)
        events = [json.loads(line) for line in output.getvalue().splitlines() if line.strip()]
        self.assertEqual(events[0]["type"], "auth_url")
        self.assertEqual(events[-1]["type"], "done")
        self.assertFalse(events[-1]["authenticated"])
        self.assertIn("超时", events[-1]["reason"])
        proc = RecordingPopen.instances[0]
        self.assertIsNotNone(proc.poll())
        self.assertTrue(proc.stdin is None or proc.stdin.closed is True)

    def test_short_timeout_still_produces_done_event(self):
        body = "\n".join(
            [
                "import sys, time",
                "url = " + repr(self.oauth_url),
                "sys.stdout.write(url + '\\n')",
                "sys.stdout.flush()",
                "time.sleep(10)",
            ]
        )
        with tempfile.TemporaryDirectory() as tmp:
            wrapper = make_cmd_wrapper(tmp, "slow2_gsheets", body)
            output = io.StringIO()
            ok = auth.run_login(
                str(wrapper), input_stream=io.StringIO(""), output=output, timeout=0.2
            )
        self.assertFalse(ok)
        self.assertEqual(json.loads(output.getvalue().splitlines()[-1])["type"], "done")


class TestSheetsReadonly(unittest.TestCase):
    def test_readonly_results_are_parsed(self):
        calls = []

        def fake_run(command, **kwargs):
            calls.append(list(command))
            if command[2] == "info":
                sheet_id = command[3]
                title = "测试库存表" if sheet_id == "fixture_inventory_sheet" else "测试损耗表"
                return subprocess.CompletedProcess(
                    command, 0,
                    stdout=json.dumps({"properties": {"title": title}, "sheets": [{"properties": {"title": "A"}}]}),
                    stderr="",
                )
            if command[2] == "read":
                sheet_id = command[3]
                first = ["GS编码", "原始品名", "备忘录简称"] if sheet_id == "fixture_inventory_sheet" else ["业务日期", "星期", "月份"]
                return subprocess.CompletedProcess(
                    command, 0, stdout=json.dumps({"values": [first]}), stderr=""
                )
            return subprocess.CompletedProcess(command, 2, stdout="", stderr="bad")

        with patch.object(auth.subprocess, "run", side_effect=fake_run):
            result = auth.test_sheets("fixture_bin", "fixture_inventory_sheet", "fixture_loss_sheet")
        self.assertTrue(result["ok"])
        self.assertTrue(result["inventory_ok"])
        self.assertTrue(result["loss_ok"])
        self.assertEqual(result["details"]["inventory"]["title"], "测试库存表")
        self.assertEqual(result["details"]["loss"]["first_row"][0], "业务日期")
        self.assertEqual(len(calls), 4)
        self.assertTrue(all(call[1] == "readonly" for call in calls))
        self.assertTrue(all("mutate" not in call for call in calls))

    def test_one_sheet_failure_is_reported_without_raising(self):
        def fake_run(command, **kwargs):
            if command[2] == "info":
                return subprocess.CompletedProcess(command, 0, stdout='{"properties":{"title":"x"},"sheets":[{"properties":{}}]}', stderr="")
            if command[3] == "fixture_inventory_sheet":
                return subprocess.CompletedProcess(command, 0, stdout='{"values":[["GS编码","原始品名","备忘录简称"]]}', stderr="")
            return subprocess.CompletedProcess(command, 1, stdout="", stderr="not logged in token=fixture")

        with patch.object(auth.subprocess, "run", side_effect=fake_run):
            result = auth.test_sheets("fixture_bin", "fixture_inventory_sheet", "fixture_loss_sheet")
        self.assertFalse(result["ok"])
        self.assertTrue(result["inventory_ok"])
        self.assertFalse(result["loss_ok"])
        self.assertEqual(result["details"]["loss"]["ok"], False)
        self.assertNotIn("token=fixture", json.dumps(result, ensure_ascii=False))

    def test_missing_ids_do_not_invoke_cli(self):
        with patch.object(auth.subprocess, "run") as run:
            result = auth.test_sheets("fixture_bin", "", "")
        run.assert_not_called()
        self.assertFalse(result["ok"])
        self.assertFalse(result["inventory_ok"])
        self.assertFalse(result["loss_ok"])

    def test_unified_parse_gsheets_read_payload_contract(self):
        for payload in (
            "null",
            '{"values": null}',
            "{}",
            '{"range": "A1:B2", "majorDimension": "ROWS"}',
            "[]",
            "\ufeffnull",
        ):
            self.assertEqual(auth.parse_gsheets_read_payload(payload), [])
        self.assertEqual(
            auth.parse_gsheets_read_payload('{"values": [["a", 1], ["b", 2]]}'),
            [["a", 1], ["b", 2]],
        )
        for bad in (
            "",
            "not json",
            '{"error": {"code": 500}}',
            '{"ok": false}',
            '{"success": false}',
            '{"values": "bad"}',
            '["not-a-row"]',
            '{"foo": "bar"}',
        ):
            with self.assertRaises(ValueError, msg=bad):
                auth.parse_gsheets_read_payload(bad)


class CliStatus(unittest.TestCase):
    def test_login_cli_forwards_stdin_callback(self):
        oauth_url = (
            "https://accounts.google.com/o/oauth2/v2/auth?client_id=fixture-cli.apps.googleusercontent.com"
            "&redirect_uri=http%3A%2F%2Flocalhost%3A8765%2Fcallback&response_type=code"
            "&scope=openid%20email&state=fixture-cli-state"
        )
        callback = "http://localhost:8765/callback?code=fixture-cli-code&state=fixture-cli-state"
        body = "\n".join(
            [
                "import json, sys",
                "print('Visit ' + " + repr(oauth_url) + ", flush=True)",
                "line = sys.stdin.readline().strip()",
                "print(json.dumps({'authenticated': line == " + repr(callback) + ", 'email': 'demo.user@example.com'}), flush=True)",
                "sys.exit(0 if line == " + repr(callback) + " else 2)",
            ]
        )
        with tempfile.TemporaryDirectory() as tmp:
            wrapper = make_cmd_wrapper(tmp, "login_gsheets", body)
            proc = subprocess.run(
                [
                    sys.executable, "-B", "-c", "from engine import gsheets_auth as a; a.locate_binary=lambda path,**kw:path; raise SystemExit(a.main())", "--action", "login",
                    "--gsheets-bin", str(wrapper), "--timeout", "8",
                ],
                input=callback + "\n",
                capture_output=True, text=True, encoding="utf-8", timeout=15,
            )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        events = [json.loads(line) for line in proc.stdout.splitlines() if line.strip()]
        self.assertEqual([event["type"] for event in events], ["auth_url", "done"])
        self.assertEqual(events[0]["url"], oauth_url)
        self.assertTrue(events[1]["authenticated"])
        self.assertEqual(events[1]["masked_email"], "d***r@example.com")
        self.assertNotIn("demo.user@example.com", proc.stdout)
        self.assertNotIn("fixture-cli-code", proc.stdout)

    def test_status_cli_masks_email_and_hides_tokens(self):
        body = "\n".join(
            [
                "import json",
                "print(json.dumps({'authenticated': True, 'email': 'demo.user@example.com', 'access_token': 'fixture-secret-token'}))",
            ]
        )
        with tempfile.TemporaryDirectory() as tmp:
            wrapper = make_cmd_wrapper(tmp, "status_gsheets", body)
            proc = subprocess.run(
                [sys.executable, "-B", "-c", "from engine import gsheets_auth as a; a.locate_binary=lambda path,**kw:path; raise SystemExit(a.main())", "--action", "status", "--gsheets-bin", str(wrapper)],
                capture_output=True, text=True, encoding="utf-8",
            )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        data = json.loads(proc.stdout)
        self.assertTrue(data["binary_found"])
        self.assertTrue(data["authenticated"])
        self.assertEqual(data["masked_email"], "d***r@example.com")
        self.assertNotIn("demo.user@example.com", proc.stdout)
        self.assertNotIn("fixture-secret-token", proc.stdout)


if __name__ == "__main__":
    unittest.main()
