import json
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from engine import leap_inventory_engine as leap_eng
from engine import loss_stopsale_engine as loss_eng


class Stage2LocalEnginesTests(unittest.TestCase):
    def test_loss_stopsale_engine_isolated_cli_and_sqlite_sync(self):
        # 1) Isolated startup (-I -B -X utf8) works with zero third-party deps
        proc = subprocess.run(
            [sys.executable, "-I", "-B", "-X", "utf8", loss_eng.__file__, "--help"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=False,
        )
        self.assertEqual(proc.returncode, 0)
        self.assertIn("sync-range", proc.stdout)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            db_path = root / "store.db"
            audit_root = root / "compass_audit"

            # Day 1: valid daily/MTD loss + attribution CSV + StopSale A/B slices
            d1 = audit_root / "2026-12-27"
            d1.mkdir(parents=True)
            (d1 / "损耗指标.json").write_text(
                json.dumps(
                    {
                        "daily_loss_rate": 1.15,
                        "mtd_loss_rate": 1.24,
                        "daily_stopsale_rate": 0.35,
                        "mtd_stopsale_rate": 0.42,
                        "daily_avg_cups": 420,
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )
            (d1 / "loss_attr.csv").write_text(
                "物料编码,物料名称,物料分类,损耗量,损耗率,损耗原因\n"
                "GS-MILK-1,示范纯牛奶,乳基,1.5,0.45,效期废弃\n",
                encoding="utf-8-sig",
            )
            (d1 / "A.json").write_text(
                json.dumps(
                    {
                        "rows": [
                            {
                                "goodsCode": "SKU-101",
                                "goodsName": "示范轻食A",
                                "stopSaleReason": "原料售罄",
                                "durationMinutes": 45,
                            }
                        ]
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )

            # Day 2: explicit unbilled marker -> MUST skip without writing dirty zero rows
            d2 = audit_root / "2026-12-28"
            d2.mkdir(parents=True)
            (d2 / "未出账.txt").write_text("pending", encoding="utf-8")

            # Day 3: missing audit directory -> MUST skip cleanly
            res = loss_eng.sync_range_to_sqlite(
                db_path, ["2026-12-29", "2026-12-27", "2026-12-28"], audit_root=audit_root
            )
            self.assertEqual(res["total"], 3)
            self.assertEqual(res["succeeded"], 1)
            self.assertEqual(res["skipped"], 2)
            self.assertEqual(res["failed"], 0)
            self.assertEqual([r["date"] for r in res["results"]], ["2026-12-27", "2026-12-28", "2026-12-29"])

            conn = sqlite3.connect(str(db_path))
            try:
                daily = conn.execute("SELECT business_date, daily_loss_rate, mtd_loss_rate FROM loss_stopsale_daily").fetchall()
                self.assertEqual(daily, [("2026-12-27", 1.15, 1.24)])
                attrs = conn.execute("SELECT gs_code, item_name, loss_qty FROM loss_attribution").fetchall()
                self.assertEqual(attrs, [("GS-MILK-1", "示范纯牛奶", 1.5)])
                stops = conn.execute("SELECT item_code, item_name, duration_minutes FROM stopsale_events").fetchall()
                self.assertEqual(stops, [("SKU-101", "示范轻食A", 45.0)])
                marks = conn.execute(
                    "SELECT business_date, mark_state FROM dashboard_manual_marks WHERE module_key='loss_stopsale' ORDER BY business_date"
                ).fetchall()
                self.assertEqual(marks, [("2026-12-28", "ignored"), ("2026-12-29", "ignored")])
            finally:
                conn.close()

            # Forbidden F:\Luckin target rejected Fail-Closed
            with self.assertRaises(loss_eng.LossEngineError) as cm:
                loss_eng._safe_db_path(r"F:\Luckin\store.db")
            self.assertEqual(cm.exception.code, "DB_PATH_FORBIDDEN")

    def test_leap_inventory_engine_local_sqlite_and_zero_doc_skip(self):
        class _DummyReader:
            def close(self):
                pass

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            db_path = root / "store.db"
            # Pre-create Stage 1 schema tables
            conn = sqlite3.connect(str(db_path))
            conn.executescript(
                """
                CREATE TABLE sku_dictionary (
                  gs_code TEXT PRIMARY KEY, name TEXT NOT NULL, short_name TEXT NOT NULL DEFAULT '',
                  category TEXT NOT NULL DEFAULT '', unit TEXT NOT NULL DEFAULT '',
                  conversion_json TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'active',
                  thresholds_json TEXT NOT NULL DEFAULT '{}', updated_at TEXT NOT NULL
                );
                CREATE TABLE inventory_snapshots (
                  id INTEGER PRIMARY KEY AUTOINCREMENT, business_date TEXT NOT NULL, gs_code TEXT NOT NULL,
                  counted_qty REAL NOT NULL DEFAULT 0, unit_label TEXT NOT NULL DEFAULT '',
                  base_qty REAL, source TEXT NOT NULL DEFAULT 'local', updated_at TEXT NOT NULL,
                  UNIQUE(business_date, gs_code)
                );
                CREATE TABLE order_logs (
                  id INTEGER PRIMARY KEY AUTOINCREMENT, order_date TEXT NOT NULL, order_no TEXT NOT NULL DEFAULT '',
                  order_type TEXT NOT NULL DEFAULT 'auto', expected_arrival_date TEXT NOT NULL DEFAULT '',
                  coverage_days INTEGER NOT NULL DEFAULT 1, gs_code TEXT NOT NULL, raw_qty REAL NOT NULL DEFAULT 0,
                  final_qty REAL NOT NULL DEFAULT 0, is_locked_zero INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL,
                  UNIQUE(order_date, order_no, gs_code)
                );
                CREATE TABLE arrival_logs (
                  id INTEGER PRIMARY KEY AUTOINCREMENT, arrival_date TEXT NOT NULL, order_no TEXT NOT NULL DEFAULT '',
                  gs_code TEXT NOT NULL, expected_qty REAL NOT NULL DEFAULT 0, received_qty REAL NOT NULL DEFAULT 0,
                  short_qty REAL NOT NULL DEFAULT 0, updated_at TEXT NOT NULL,
                  UNIQUE(arrival_date, order_no, gs_code)
                );
                CREATE TABLE thaw_logs (
                  id INTEGER PRIMARY KEY AUTOINCREMENT, business_date TEXT NOT NULL, gs_code TEXT NOT NULL,
                  thaw_qty REAL NOT NULL DEFAULT 0, chilled_qty REAL NOT NULL DEFAULT 0, updated_at TEXT NOT NULL,
                  UNIQUE(business_date, gs_code)
                );
                CREATE TABLE dashboard_manual_marks (
                  business_date TEXT NOT NULL, module_key TEXT NOT NULL,
                  mark_state TEXT NOT NULL CHECK(mark_state IN ('completed', 'ignored')),
                  note TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL,
                  PRIMARY KEY(business_date, module_key)
                );
                """
            )
            conn.close()

            # Case 1: Normal local_only apply writes idempotently to SQLite without gsheets
            sample_collected = {
                "inventory": {
                    "documents": [{"id": "DOC-1"}],
                    "rows": [{"materialCode": "GS-L1", "materialName": "示范奶基", "unitName": "箱", "qty": 6.5}],
                },
                "order": {
                    "documents": [{"id": "ORD-1"}],
                    "rows": [{"orderNo": "PO-1", "materialCode": "GS-L1", "materialName": "示范奶基", "suggestQty": 4, "orderQty": 3}],
                },
                "arrival": {"documents": [], "rows": []},
                "thaw": {"documents": [], "rows": []},
            }
            with mock.patch.object(leap_eng.LeapCollector, "run", return_value=sample_collected):
                res = leap_eng.run_pipeline(
                    {
                        "apply": True,
                        "date": "2026-12-27",
                        "modules": "inventory,order,arrival,thaw",
                        "storage_mode": "local_only",
                        "local_db": str(db_path),
                        "audit_dir": str(root / "audit"),
                    },
                    reader_factory=lambda _url: _DummyReader(),
                    progress=lambda *a, **k: None,
                )
            self.assertTrue(res["committed"])
            self.assertEqual(res["storage"], "local_sqlite")
            self.assertEqual(res["written_counts"]["inventory_snapshots"], 1)
            self.assertEqual(res["written_counts"]["order_logs"], 1)

            # Case 2: Zero-document closed day skips cleanly without writing fake 0 rows
            empty_collected = {m: {"documents": [], "rows": []} for m in ("inventory", "order", "arrival", "thaw")}
            with mock.patch.object(leap_eng.LeapCollector, "run", return_value=empty_collected):
                res_empty = leap_eng.run_pipeline(
                    {
                        "apply": True,
                        "date": "2026-12-28",
                        "modules": "inventory,order,arrival,thaw",
                        "storage_mode": "local_only",
                        "local_db": str(db_path),
                        "audit_dir": str(root / "audit"),
                    },
                    reader_factory=lambda _url: _DummyReader(),
                    progress=lambda *a, **k: None,
                )
            self.assertTrue(res_empty.get("no_documents"))
            self.assertFalse(res_empty["committed"])
            conn = sqlite3.connect(str(db_path))
            try:
                cnt_28 = conn.execute(
                    "SELECT COUNT(*) FROM inventory_snapshots WHERE business_date='2026-12-28'"
                ).fetchone()[0]
                self.assertEqual(cnt_28, 0)
            finally:
                conn.close()


if __name__ == "__main__":
    unittest.main()
