"""Regression tests for the v0.3.1 loss status probe on unset/missing audit roots."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

from engine import loss_status_reader as reader

ENGINE = Path(__file__).resolve().parents[1] / "engine" / "loss_status_reader.py"


def run_cli(*args):
    env = dict(os.environ, PYTHONIOENCODING="utf-8", PYTHONUTF8="1", PYTHONDONTWRITEBYTECODE="1")
    return subprocess.run(
        [sys.executable, "-B", "-I", "-X", "utf8", "-u", str(ENGINE), *args],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        env=env,
        timeout=30,
    )


class EmptyAuditRootRegression(unittest.TestCase):
    def test_inspect_status_with_empty_root_returns_four_missing_blocks(self):
        self.assertEqual(reader.locate_audit_dir(""), (None, None))
        self.assertIsNone(reader._find_any_csv(None, "商品"))
        self.assertIsNone(reader._find_loss_csv(None, "day", None))
        result = reader.inspect_status("")
        self.assertEqual(set(result), {"stop_sale", "material_loss", "cloud_ledger", "snapshot_99", "daily_avg_cups"})
        self.assertEqual(result["stop_sale"]["status"], "missing")
        self.assertEqual(result["stop_sale"]["slices"], {"A": False, "B": False, "C": False})
        self.assertIn("A.json", result["stop_sale"]["missing_files"])
        self.assertEqual(result["material_loss"]["status"], "missing")
        self.assertIn("损耗指标.json", result["material_loss"]["missing_files"])
        self.assertEqual(result["cloud_ledger"]["status"], "unavailable")
        self.assertEqual(result["snapshot_99"]["status"], "unavailable")

    def test_whitespace_or_missing_root_degrades_without_crashing(self):
        with tempfile.TemporaryDirectory() as tmp:
            missing = str(Path(tmp) / "not-created")
            for root in ("   ", missing):
                result = reader.inspect_status(root)
                self.assertEqual(set(result), {"stop_sale", "material_loss", "cloud_ledger", "snapshot_99", "daily_avg_cups"})
                self.assertEqual(result["stop_sale"]["status"], "missing")
                self.assertEqual(result["material_loss"]["status"], "missing")

    def test_cli_unset_root_exits_zero_with_single_pure_json_object(self):
        proc = run_cli("--audit-root", "")
        self.assertEqual(proc.returncode, 0, proc.stderr[-400:])
        self.assertEqual(proc.stderr, "")
        text = proc.stdout.strip()
        self.assertTrue(text.startswith("{") and text.endswith("}"))
        self.assertEqual(text.count("\n"), 0)
        payload = json.loads(text)
        self.assertEqual(set(payload), {"stop_sale", "material_loss", "cloud_ledger", "snapshot_99", "daily_avg_cups"})
        self.assertEqual(payload["stop_sale"]["status"], "missing")
        self.assertEqual(payload["material_loss"]["status"], "missing")

    def test_cli_unset_root_with_check_cloud_still_returns_four_blocks(self):
        # No loss-sheet-id: the engine must stay local and never call a cloud
        # reader, while still emitting one complete JSON object.
        proc = run_cli("--audit-root", "", "--check-cloud")
        self.assertEqual(proc.returncode, 0, proc.stderr[-400:])
        self.assertEqual(proc.stderr, "")
        text = proc.stdout.strip()
        self.assertEqual(text.count("\n"), 0)
        payload = json.loads(text)
        self.assertEqual(set(payload), {"stop_sale", "material_loss", "cloud_ledger", "snapshot_99", "daily_avg_cups"})
        self.assertEqual(payload["stop_sale"]["status"], "missing")
        self.assertEqual(payload["material_loss"]["status"], "missing")
        self.assertEqual(payload["cloud_ledger"]["status"], "unavailable")
        self.assertEqual(payload["snapshot_99"]["status"], "unavailable")
        self.assertIsNone(payload["cloud_ledger"]["daily_loss_rate"])

    def test_cloud_read_tolerates_bom_banner_and_pretty_json(self):
        outputs = [
            '\ufeffnotice: readonly start\n{"values": [["2026-12-23", 1.25]]}\n',
            'warning: cached metadata\n{\n  "values": [["2026-12-23", 2.5]]\n}\n',
        ]
        for text in outputs:
            completed = types.SimpleNamespace(returncode=0, stdout=text, stderr="")
            with patch.object(reader.subprocess, "run", return_value=completed) as run:
                values = reader._run_readonly_read(
                    "gsheets-fixture", "fixture-sheet", "'fixture'!A:B"
                )
            self.assertEqual(values[0][0], "2026-12-23")
            command = run.call_args.args[0]
            self.assertEqual(command[:3], ["gsheets-fixture", "readonly", "read"])
            self.assertEqual(command[-1], "--json")

    def test_cloud_read_non_json_degrades_in_status_result(self):
        completed = types.SimpleNamespace(returncode=0, stdout="not-json", stderr="")
        with patch.object(reader, "_locate_gsheets", return_value="gsheets-fixture"), patch.object(
            reader.subprocess, "run", return_value=completed
        ) as run:
            result = reader.inspect_status(
                "", loss_sheet_id="fixture-sheet", gsheets_bin="gsheets-fixture", check_cloud=True
            )
        self.assertEqual(run.call_count, 2)
        self.assertEqual(set(result), {"stop_sale", "material_loss", "cloud_ledger", "snapshot_99", "daily_avg_cups"})
        self.assertEqual(result["cloud_ledger"]["status"], "unavailable")
        self.assertEqual(result["snapshot_99"]["status"], "unavailable")


if __name__ == "__main__":
    unittest.main()
