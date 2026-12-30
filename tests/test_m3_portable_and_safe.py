"""Regression tests for Luck Hermes v0.4.0-M3 Python modules.

Covers:
- Empty spreadsheet bootstrap (creates ONLY missing tabs, never clears existing)
- LEAP auto-bootstrap & append-only auto-grow dictionary (spec regex,
  11-category classification, merchandise isolation, old-store never-overwrite,
  blank order_unit backfill)
- Built-in generic 99/97 snapshot refresher vs external hook priority
- Fresh-fruit / irregular packaging dual-track estimation (col F stays blank,
  preview & built-in snapshots emit ``estimated: true``)
- Cloud spreadsheet lease mutex lock (acquire/verify/release, conflict block,
  race-loss readback check, expiry takeover, finally release, dry-run zero lock)
"""
from __future__ import annotations

import copy
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from engine import leap_inventory_engine as eng
from engine import sheet_bootstrap as sb
from engine import sheet_lock as sl
from engine import sku_bootstrap as skb
from engine import snapshot_refresher as sr


class MemorySheetClient:
    """Pure in-memory GSheets client stub for M3 tests."""

    def __init__(self, initial_tabs=None):
        self.sheets = {}
        self.props = {}
        self.next_id = 1
        self.batch_history = []
        for title, rows in (initial_tabs or {}).items():
            sid = self.next_id
            self.next_id += 1
            self.props[title] = {"title": title, "sheetId": sid}
            self.sheets[title] = [list(r) for r in rows]

    def _title_by_id(self, sid):
        for t, p in self.props.items():
            if p["sheetId"] == sid:
                return t
        raise AssertionError(f"Unknown sheetId {sid}")

    def info(self, _sid):
        return {"sheets": [{"properties": copy.deepcopy(p)} for p in self.props.values()]}

    def read(self, _sid, cell_range, render="FORMATTED_VALUE"):
        title = cell_range.split("!")[0].strip("'")
        rows = self.sheets.get(title, [])
        if cell_range.endswith("!A1"):
            if not rows or not rows[0]:
                return []
            return [[rows[0][0]]]
        return copy.deepcopy(rows)

    def batch_update(self, _sid, requests):
        self.batch_history.append(copy.deepcopy(requests))
        for req in requests:
            if "addSheet" in req:
                prop = req["addSheet"]["properties"]
                title = prop["title"]
                if title not in self.props:
                    sid = self.next_id
                    self.next_id += 1
                    self.props[title] = {"title": title, "sheetId": sid, "hidden": bool(prop.get("hidden"))}
                    self.sheets[title] = []
            elif "appendCells" in req:
                app = req["appendCells"]
                title = self._title_by_id(app["sheetId"])
                for r in app["rows"]:
                    self.sheets[title].append([
                        next(iter(c.get("userEnteredValue", {}).values()), "") for c in r["values"]
                    ])
            elif "updateCells" in req:
                upd = req["updateCells"]
                title = self._title_by_id(upd["range"]["sheetId"])
                r0 = upd["range"]["startRowIndex"]
                c0 = upd["range"]["startColumnIndex"]
                target = self.sheets[title]
                for dr, row in enumerate(upd["rows"]):
                    while len(target) <= r0 + dr:
                        target.append([])
                    for dc, cell in enumerate(row["values"]):
                        while len(target[r0 + dr]) <= c0 + dc:
                            target[r0 + dr].append("")
                        uev = cell.get("userEnteredValue") or {}
                        target[r0 + dr][c0 + dc] = next(iter(uev.values()), "")


def _dummy_reader():
    return SimpleNamespace(audit=[], close=lambda: None)


def _args(tmp, apply=False, auto_bootstrap=True, client_id="cli-a"):
    return SimpleNamespace(
        apply=apply,
        date="2026-12-23",
        modules="inventory,order,arrival,thaw",
        store_name="示范门店",
        inventory_sheet_id="demo_sheet",
        recipe_sheet_id="",
        loss_sheet_id="",
        audit_dir=str(tmp),
        script_root=None,
        gsheets_bin="mock.exe",
        cdp_url="http://127.0.0.1:9222",
        checkpoint_cache=None,
        discard_cache=False,
        snapshot_refresh_cmd=None,
        auto_bootstrap=auto_bootstrap,
        profile_id="store_demo",
        client_id=client_id,
        lock_ttl=180,
    )


class SheetBootstrapTests(unittest.TestCase):
    def test_creates_only_missing_tabs_without_clearing_existing(self):
        client = MemorySheetClient({
            "01_SKU字典": [sb.DICT_HEADER, ["GS001", "现有咖啡豆", "自定义简称", "咖啡豆", "袋", "袋", "", "正常", "", ""]],
            "02_每日实盘与报损流": [sb.SHEET_02_HEADER, ["2026-12-22", "周二", "GS001", "自定义简称", "3袋", 3, 0, "闭店实盘"]],
        })
        res = sb.bootstrap_spreadsheet(client, "demo_sheet", store_name="示范门店")
        self.assertTrue(res["ok"])
        self.assertEqual(set(res["existing_sheets"]), {"01_SKU字典", "02_每日实盘与报损流"})
        self.assertEqual(
            set(res["created_sheets"]),
            {"03_订货观察日志", "04_到货实收核销流", "05_低值易耗编码库", "99_看板快照", "97_消耗异动快照"},
        )
        # Existing rows untouched
        self.assertEqual(client.sheets["01_SKU字典"][1][2], "自定义简称")
        self.assertEqual(len(client.sheets["02_每日实盘与报损流"]), 2)
        # Idempotent re-run creates nothing
        res2 = sb.bootstrap_spreadsheet(client, "demo_sheet", store_name="示范门店")
        self.assertEqual(res2["created_sheets"], [])
        self.assertEqual(len(res2["existing_sheets"]), 7)


class SkuBootstrapTests(unittest.TestCase):
    def test_spec_regex_categories_and_merchandise_isolation(self):
        self.assertEqual(skb.parse_spec_conversion("纯牛奶1L*12盒/箱", "盒", "箱/盒"), ("1箱=12盒", "盒", False))
        self.assertEqual(skb.parse_spec_conversion("示例粉500g*20袋/箱", "袋", "箱/袋"), ("1箱=20袋", "袋", False))
        self.assertEqual(skb.parse_spec_conversion("细吸管100支/包*10包/箱", "包", "包/支"), ("1箱=10包; 1包=100支", "支", False))
        conv, base, uncertain = skb.parse_spec_conversion("鲜橙约2.5kg/袋", "袋", "袋/个")
        self.assertEqual(conv, "")
        self.assertEqual(base, "个")
        self.assertTrue(uncertain)

        self.assertEqual(skb.classify_sku("意式拼配咖啡豆1kg"), ("咖啡豆", False))
        self.assertEqual(skb.classify_sku("联名马克杯"), ("周边宣传", True))
        self.assertEqual(skb.classify_sku("活动宣传立牌"), ("周边宣传", True))
        self.assertEqual(len(skb.STANDARD_CATEGORIES), 11)

    def test_empty_dict_bootstrap_dry_run_and_apply_preserve_old_rows(self):
        # Empty dictionary cold-start
        client = MemorySheetClient()
        sb.bootstrap_spreadsheet(client, "demo_sheet", store_name="示范门店")
        docs = {
            "inventory": [
                {"document": "PD-1", "gs": "GS-MILK", "specName": "纯牛奶1L*12盒/箱",
                 "realCheckStock": 5, "shopCheckUnitName": "盒", "purchaseUnitName": "箱", "realCheckPurchaseStock": 1},
                {"document": "PD-1", "gs": "GS-MERCH", "specName": "活动周边帆布袋",
                 "realCheckStock": 3, "shopCheckUnitName": "个", "purchaseUnitName": "个", "realCheckPurchaseStock": None},
            ],
            "prepared": [], "order": [], "arrival": [], "thaw": [],
        }
        before_batches = len(client.batch_history)
        with tempfile.TemporaryDirectory() as tmp, patch.object(
            eng.LeapCollector, "run", return_value={"docs": docs, "counts": {}, "unresolved": [], "issues": []}
        ):
            dry = eng.run_pipeline(_args(tmp, apply=False), reader_factory=lambda _: _dummy_reader(), gsheets_factory=lambda _: client)
            self.assertNotIn("error", dry)
            self.assertTrue(dry["auto_bootstrap"]["dictionary_was_empty"])
            self.assertEqual(dry["auto_bootstrap"]["new_skus"], 1)
            self.assertEqual(dry["auto_bootstrap"]["isolated_merchandise"], 1)
            # Dry-run MUST NOT mutate dictionary or acquire lock
            self.assertEqual(len(client.sheets["01_SKU字典"]), 1)
            self.assertEqual(len(client.batch_history), before_batches)

            applied = eng.run_pipeline(_args(tmp, apply=True), reader_factory=lambda _: _dummy_reader(), gsheets_factory=lambda _: client)
            self.assertNotIn("error", applied)
            self.assertTrue(applied["committed"])
            self.assertEqual(applied["snapshot_refresh"]["via"], "builtin")
            # Dictionary now has GS-MILK (auto) and GS-MERCH (isolated)
            rows_01 = {r[0]: r for r in client.sheets["01_SKU字典"][1:]}
            self.assertEqual(rows_01["GS-MILK"][7], skb.AUTO_STATUS)
            self.assertEqual(rows_01["GS-MERCH"][7], skb.ISOLATED_MERCH_STATUS)
            # Isolated merchandise excluded from 02 ledger
            codes_02 = {r[2] for r in client.sheets["02_每日实盘与报损流"][1:]}
            self.assertEqual(codes_02, {"GS-MILK"})

        # Existing curated row NEVER overwritten; blank order_unit backfilled from arrival
        client2 = MemorySheetClient()
        sb.bootstrap_spreadsheet(client2, "demo_sheet", store_name="示范门店")
        client2.sheets["01_SKU字典"].append([
            "GS-OLD", "旧品名1L*12盒/箱", "手工简称", "奶制品", "", "箱/盒", "1箱=12盒", "已人工锁定", "R-1", ""
        ])
        docs2 = {
            "inventory": [], "prepared": [], "order": [],
            "arrival": [{"document": "AGS-1", "gs": "GS-OLD", "specName": "变更品名", "due": 2, "received": 2, "unit": "箱"}],
            "thaw": [],
        }
        plan = skb.build_bootstrap_plan(client2.sheets["01_SKU字典"], set(), docs2)
        skb.apply_dictionary_bootstrap(client2, "demo_sheet", client2.props, plan)
        row_old = client2.sheets["01_SKU字典"][1]
        self.assertEqual(row_old[2], "手工简称")
        self.assertEqual(row_old[3], "奶制品")
        self.assertEqual(row_old[4], "箱")
        self.assertEqual(row_old[6], "1箱=12盒")
        self.assertEqual(row_old[7], "已人工锁定")


class DualTrackFruitAndBuiltinRefresherTests(unittest.TestCase):
    def test_whole_bags_only_take_the_reference_factor(self):
        from decimal import Decimal
        self.assertEqual(sr._estimate_from_text("2袋3个+清洗4个", Decimal(8), "个"), 23)
        self.assertIsNone(sr._estimate_from_text("2袋3个+清洗4个", None, "个"))

    def test_fresh_fruit_blank_col_f_and_estimated_snapshot(self):
        client = MemorySheetClient()
        sb.bootstrap_spreadsheet(client, "demo_sheet", store_name="示范门店")
        client.sheets["01_SKU字典"].append([
            "GS-FRUIT", "鲜橙约1.5kg/袋", "鲜橙", "鲜果食材", "袋", "袋/个", "", "正常", "", "8"
        ])
        # Seed previous day stock so consumption & anomaly math runs
        client.sheets["02_每日实盘与报损流"].append([
            "2026-12-22", "周二", "GS-FRUIT", "鲜橙", "2袋", None, 0, "闭店实盘"
        ])
        docs = {
            "inventory": [{
                "document": "PD-1", "gs": "GS-FRUIT", "specName": "鲜橙约1.5kg/袋",
                "realCheckStock": 1, "shopCheckUnitName": "袋", "purchaseUnitName": "袋", "realCheckPurchaseStock": None,
            }],
            "prepared": [{"document": "PD-1", "materialCode": "P1", "materialName": "【鲜橙-清洗】预处理", "realCheckStock": 2, "unit": "个"}],
            "order": [], "arrival": [], "thaw": [],
        }
        with tempfile.TemporaryDirectory() as tmp, patch.object(
            eng.LeapCollector, "run", return_value={"docs": docs, "counts": {}, "unresolved": [], "issues": []}
        ):
            res = eng.run_pipeline(_args(tmp, apply=True, auto_bootstrap=False), reader_factory=lambda _: _dummy_reader(), gsheets_factory=lambda _: client)
            self.assertNotIn("error", res)
            # Financial truth: col F MUST stay blank
            latest_02 = client.sheets["02_每日实盘与报损流"][-1]
            self.assertIn(latest_02[5], (None, ""))
            self.assertIn("+清洗2个", latest_02[4])
            # Operational track: estimated_references has 1*8 + 2 = 10
            self.assertEqual(res["estimated_references"][0]["estimated_value"], 10.0)
            self.assertTrue(res["estimated_references"][0]["estimated"])
            # Built-in 99 snapshot marks SKU as estimated: true
            raw_99 = "".join(str(r[1]) for r in client.sheets["99_看板快照"][2:])
            payload_99 = json.loads(raw_99)
            fruit_item = next(x for x in payload_99["items"] if x["gs"] == "GS-FRUIT")
            self.assertTrue(fruit_item["estimated"])
            self.assertEqual(fruit_item["stock"], 10.0)


class CloudLeaseLockTests(unittest.TestCase):
    def test_acquire_conflict_expiry_race_and_release(self):
        clock = [1000.0]
        client = MemorySheetClient()
        lock_a = sl.SheetLeaseLock(client, "demo_sheet", profile_id="p1", client_id="A", ttl=180, now=lambda: clock[0])
        lock_b = sl.SheetLeaseLock(client, "demo_sheet", profile_id="p1", client_id="B", ttl=180, now=lambda: clock[0])

        lock_a.acquire(client.props)
        self.assertTrue(lock_a.acquired)

        # Conflict while active
        with self.assertRaisesRegex(eng.EngineError, r"预计 \d+ 秒后可重试"):
            lock_b.acquire(client.props)

        # Expiry takeover after >180s
        clock[0] = 1185.0
        lock_b.acquire(client.props)
        self.assertTrue(lock_b.acquired)
        # Owner-checked release: A cannot clear B's lock
        lock_a.release()
        self.assertIn('"B"', client.sheets[sl.LOCK_SHEET][0][0])
        lock_b.release()
        self.assertEqual(client.sheets[sl.LOCK_SHEET][0][0], "")

        # Race-loss detection on readback
        class RacingClient(MemorySheetClient):
            def read(self, sid, cell_range, render="FORMATTED_VALUE"):
                wrote_lock = any("updateCells" in req for batch in self.batch_history for req in batch)
                if cell_range.endswith("!A1") and wrote_lock:
                    return [[json.dumps({"client_id": "OTHER", "expire_ts": clock[0] + 180})]]
                return super().read(sid, cell_range, render)

        racing = RacingClient()
        lock_c = sl.SheetLeaseLock(racing, "demo_sheet", client_id="C", ttl=180, now=lambda: clock[0])
        with self.assertRaisesRegex(eng.EngineError, "抢占"):
            lock_c.acquire(racing.props)

    def test_pipeline_releases_lock_in_finally_on_error(self):
        client = MemorySheetClient()
        sb.bootstrap_spreadsheet(client, "demo_sheet", store_name="示范门店")
        client.sheets["01_SKU字典"].append(["GS1", "奶1L*12盒/箱", "奶", "奶制品", "盒", "箱/盒", "1箱=12盒", "正常", "", ""])
        docs = {"inventory": [], "prepared": [], "order": [], "arrival": [], "thaw": []}
        with tempfile.TemporaryDirectory() as tmp, patch.object(
            eng.LeapCollector, "run", return_value={"docs": docs, "counts": {}, "unresolved": [], "issues": []}
        ), patch.object(eng, "apply_plan", side_effect=eng.EngineError("模拟写入异常")):
            res = eng.run_pipeline(_args(tmp, apply=True, auto_bootstrap=False), reader_factory=lambda _: _dummy_reader(), gsheets_factory=lambda _: client)
            self.assertEqual(res["error"], "模拟写入异常")
            self.assertEqual(client.sheets[sl.LOCK_SHEET][0][0], "")


if __name__ == "__main__":
    unittest.main()
