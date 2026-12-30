"""Isolated fixtures for the desktop engine trust boundaries."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from engine import gsheets_auth as auth, inventory_verifier as verifier
from engine import leap_inventory_engine as leap, loss_status_reader as loss
from test_leap_inventory_engine import FakeSheets, DummyReader, pipeline_args, collected_fixture


class DesktopAudit(unittest.TestCase):
    def test_only_exact_refresh_files_in_trusted_root(self):
        with tempfile.TemporaryDirectory() as folder:
            file = Path(folder) / "refresh_snapshots.py"
            file.write_text("# fixture")
            self.assertEqual(leap._split_command(str(file), folder)[-1], str(file))
            for value in ["cmd /c echo", "refresh_snapshots.py", ["python", "-V"],
                          '["python","-V"]', str(file)+" --extra", str(file.parent/"sub"/".."/file.name)]:
                with self.assertRaises(leap.EngineError):
                    leap._split_command(value, folder)
            with self.assertRaises(leap.EngineError):
                leap._split_command(str(file), str(file.parent.parent))
            with patch.dict(leap.os.environ, LUCK_HERMES_SNAPSHOT_REFRESH_CMD="untrusted"):
                self.assertEqual(leap._refresh_hook({}, None), (None, None))

    def test_cli_and_sheet_arguments_fail_closed(self):
        with tempfile.TemporaryDirectory() as folder:
            for name in ("gsheets.cmd", "gsheets.bat", "other.exe"):
                path = Path(folder)/name
                path.write_bytes(b"demo")
                self.assertIsNone(auth.locate_binary(path))
            self.assertIsNone(auth.locate_binary(None, env={"PATH":folder}, candidates=[]))
        with patch.object(auth.subprocess, "run") as run:
            self.assertFalse(auth.test_sheets("mock", "--help", "a&b")["ok"])
            with self.assertRaises(ValueError):
                loss._run_readonly_read("mock", "--help", "A:F")
            run.assert_not_called()
        self.assertIsNone(auth.normalize_callback('{"url":"https://example.invalid/"}'))
        self.assertFalse(auth.parse_auth_status('{"authenticated":true}', returncode=1)["authenticated"])

    def test_expiry_wins_and_numeric_sheets_dates_are_supported(self):
        self.assertFalse(auth.parse_auth_status('{"authenticated":true,"expired":true}')["authenticated"])
        self.assertEqual(loss.parse_iso_date(45292), "2024-01-01")

    def test_no_overwrite_when_another_writer_appends(self):
        fake = FakeSheets()
        def collect(*args, **kw):
            fake.tables[leap.SHEET_02].append(["2026-12-23", "", "GS-DEMO"])
            return collected_fixture()
        with patch.object(leap.LeapCollector, "run", side_effect=collect):
            result = self.apply_mock(fake, fake.refresh_snapshots)
        self.assertIn("云端流水已变化", result["error"])
        self.assertFalse(fake.write_calls)

    def apply_mock(self, fake, refresh):
        with tempfile.TemporaryDirectory() as folder:
            return leap.run_pipeline(pipeline_args(folder, apply=True),
                                     reader_factory=lambda _: DummyReader(),
                                     gsheets_factory=lambda _: fake,
                                     snapshot_refresher=lambda _: refresh(),
                                     progress=lambda *args: None)

    def test_one_stale_snapshot_never_green(self):
        fake = FakeSheets()
        def refresh():
            old = fake.snapshots["97_消耗异动快照"]
            fake.refresh_snapshots()
            fake.snapshots["97_消耗异动快照"] = old
        with patch.object(leap.LeapCollector, "run", return_value=collected_fixture()):
            result = self.apply_mock(fake, refresh)
        self.assertTrue(result["committed"])
        self.assertFalse(result["snapshot_refresh"]["verified"])
        self.assertIn("双快照", result["error"])
        self.assertTrue(all("appendCells" in r for r in fake.write_calls[0]))

    def test_tabular_99_and_wrong_shop(self):
        rows = [["META","模拟","2026-12-23","2026-12-23 10:30",0,1],["GS编码"],["GS-DEMO"]]
        self.assertEqual(leap.parse_snapshot_metadata(rows)["status"], "ok")
        collector = leap.LeapCollector(None, "2026-12-23", "模拟")
        self.assertFalse(collector._scoped({"shopName":"其他"}))
        self.assertFalse(collector._scoped({}))
        self.assertTrue(collector._scoped({"shopName":"模拟"}))

    def test_pagination_missing_id_and_non_local_cdp(self):
        client = object.__new__(leap.LeapReadOnlyClient)
        client.audit = []
        client.query = lambda *args, **kw: {"total":1, "rows":[{}]}
        with self.assertRaises(leap.EngineError):
            client.pages("inventory")
        for address in ["http://example.invalid", "http://localhost:9555/elsewhere"]:
            with self.assertRaises(leap.EngineError):
                leap._validate_cdp_url(address)

    def test_verifier_profile_without_business_files_and_noisy_response(self):
        meta = ["META","模拟","2026-12-23","2026-12-23T18:00:00"]
        rows = [[meta+[0,1],["GS编码"],["GS-DEMO"]],[meta+[1,2],[1,"{}"]]]
        with tempfile.TemporaryDirectory() as folder, patch.object(auth, "locate_binary", return_value="mock"), \
                patch.object(subprocess, "run") as run:
            run.side_effect = [subprocess.CompletedProcess([],0,'\ufeffbanner\n'+json.dumps({"values":r},indent=2))
                               for r in rows]
            result = verifier.read_snapshots(folder, "fixture")
            self.assertEqual(result["snapshot_99_rows"],1)
            self.assertEqual([c.args[0][1:4] for c in run.call_args_list],[["readonly","read","fixture"]]*2)

    def test_isolated_packaged_cli(self):
        with tempfile.TemporaryDirectory() as folder:
            for module, args in [(leap,["--help"]), (verifier,["--help"]), (auth,["--help"]),
                                 (loss,["--audit-root",folder])]:
                result = subprocess.run([sys.executable,"-B","-I","-X","utf8",module.__file__,*args],
                                        cwd=folder,capture_output=True,timeout=10)
                self.assertEqual(result.returncode,0)
                result.stdout.decode("utf-8")
