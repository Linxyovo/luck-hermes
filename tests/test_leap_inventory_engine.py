import argparse
import contextlib
import copy
import io
import json
from pathlib import Path
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from engine import leap_inventory_engine as engine


DICT_ROWS = [
    ["GS编码", "原始品名", "备忘录简称", "分类", "订货单位", "盘点单位", "换算系数", "状态", "配方逻辑物料"],
    ["GS-CARAMEL", "测试焦糖味调味酱100g*60袋/箱", "焦糖淋酱", "糖浆酱", "袋", "箱/袋", "1箱=60袋; 1袋=100g", "正常", ""],
    ["GS-ORANGE", "测试鲜橙1.5kg/袋*12袋/筐", "鲜橙", "果蔬饮", "袋", "袋/个", "", "正常", ""],
    ["GS-LEMON", "测试香水柠檬800g/袋*20袋/筐", "鲜柠", "果蔬饮", "袋", "袋/个", "", "正常", ""],
    ["GS-COFFEE", "测试咖啡豆1kg*9袋/箱", "咖啡豆", "咖啡茶", "袋", "箱/袋", "1箱=9袋; 1袋=1000g", "正常", ""],
    ["GS-SYRUP", "测试糖浆1L*12瓶/箱", "风味糖浆", "糖浆酱", "瓶", "箱/瓶", "1箱=12瓶; 1瓶=1000mL", "正常", ""],
    ["GS-MUG", "测试活动周边马克杯", "周边杯", "周边", "个", "个", "", "正常", ""],
]
LOW_ROWS = [
    ["订货编码", "名称"],
    ["GS-LOW", "测试清洁器具"],
    ["GS-LOW2", "测试定量勺"],
]


def inventory_docs():
    return {
        "inventory": [
            {
                "document": "PD-1", "gs": "GS-CARAMEL",
                "specName": "测试焦糖味调味酱100g*60袋/箱",
                "realCheckStock": 5.2, "shopCheckUnitName": "袋",
                "purchaseUnitName": "袋", "realCheckPurchaseStock": None,
                # LEAP's own base says 390 mL; dictionary must win at 520 g.
                "base": 390.0, "baseUnit": "毫升", "shopCheckUseRatio": 75, "purchaseUseRatio": 75,
            },
            {
                "document": "PD-1", "gs": "GS-ORANGE",
                "specName": "测试鲜橙1.5kg/袋*12袋/筐",
                "realCheckStock": 8, "shopCheckUnitName": "个",
                "purchaseUnitName": "袋", "realCheckPurchaseStock": None,
                "base": 64.0, "baseUnit": "片", "shopCheckUseRatio": 8, "purchaseUseRatio": 72,
            },
            {
                "document": "PD-1", "gs": "GS-LEMON",
                "specName": "测试香水柠檬800g/袋*20袋/筐",
                "realCheckStock": 5, "shopCheckUnitName": "个",
                "purchaseUnitName": "袋", "realCheckPurchaseStock": None,
                "base": 35.0, "baseUnit": "片", "shopCheckUseRatio": 7, "purchaseUseRatio": 49,
            },
            {"document": "PD-1", "gs": "GS-NEW1", "specName": "测试新品鲜果咖啡"},
            {"document": "PD-1", "gs": "GS-PROMO", "specName": "活动桌牌"},
            {"document": "PD-1", "gs": "GS-LOW", "specName": "测试清洁器具"},
            {"document": "PD-1", "gs": "GS-MUG", "specName": "测试活动周边马克杯"},
        ],
        "prepared": [
            {
                "document": "PD-1", "materialCode": "PFM-X1", "materialName": "【鲜橙-清洗】预处理",
                "realCheckStock": 2, "unit": "个", "batches": [{"batchNo": "A", "realCheckStock": 1}, {"batchNo": "B", "realCheckStock": 1}],
            },
            {
                "document": "PD-1", "materialCode": "PFM-X2", "materialName": "【香水柠檬-清洗】预处理",
                "realCheckStock": 2, "unit": "个", "batches": [{"batchNo": "A", "realCheckStock": 2}],
            },
        ],
    }


def order_docs():
    return {
        "order": [
            {"document": "D-001", "gs": "GS-COFFEE", "specName": "测试咖啡豆1kg*9袋/箱", "goodsName": "测试咖啡豆", "suggestQuantity": 2, "orderQuantity": 2, "unit": "袋", "type": "自动订货", "arrival": "2026-12-24", "coverage": 1},
            {"document": "D-001", "gs": "GS-SYRUP", "specName": "测试糖浆1L*12瓶/箱", "goodsName": "测试糖浆", "suggestQuantity": 1, "orderQuantity": 1, "unit": "瓶", "type": "自动订货", "arrival": "2026-12-24", "coverage": 1},
            {"document": "D-001", "gs": "GS-LOW", "specName": "测试清洁器具", "goodsName": "测试清洁器具", "suggestQuantity": 0, "orderQuantity": 0, "unit": "个", "type": "自动订货"},
            {"document": "D-001", "gs": "GS-UNK2", "specName": "测试新品果茶", "goodsName": "测试新品果茶", "suggestQuantity": 1, "orderQuantity": 1, "unit": "杯", "type": "手动订货"},
            {"document": "D-001", "gs": "GS-PROMO2", "specName": "活动桌牌", "goodsName": "活动桌牌", "suggestQuantity": 1, "orderQuantity": 1, "unit": "个", "type": "手动订货"},
            {"document": "D-001", "gs": "GS-COMPANY", "specName": "测试新品面包", "goodsName": "测试新品面包", "suggestQuantity": 1, "orderQuantity": 1, "unit": "个", "type": "公司统一补货"},
            {"document": "D-002", "gs": "GS-COFFEE", "specName": "测试咖啡豆1kg*9袋/箱", "goodsName": "测试咖啡豆", "suggestQuantity": 2, "orderQuantity": 3, "unit": "袋", "type": "手动订货", "arrival": "2026-12-25", "coverage": 2},
        ]
    }


def arrival_docs():
    return {
        "arrival": [
            {"document": "AGS-1", "gs": "GS-COFFEE", "specName": "测试咖啡豆1kg*9袋/箱", "auto": 1.0, "manual": 0.0, "due": 1.0, "received": 0.0, "unit": "袋", "tag": "零到货"},
            {"document": "AGS-1", "gs": "GS-LOW", "specName": "测试清洁器具", "due": 2.0, "received": 0.0, "unit": "个"},
            {"document": "AGS-1", "gs": "GS-NEWARR", "specName": "测试新品轻食贝果", "due": 1.0, "received": 0.0, "unit": "个"},
        ]
    }


def combined_docs():
    docs = {}
    for part in (inventory_docs(), order_docs(), arrival_docs()):
        docs.update(part)
    return docs


def snapshot_rows(timestamp, include_header=True):
    payload = {
        "meta": {"latest_date": "2026-12-23"},
        "daily_series": [{"date": "2026-12-01"}, {"date": "2026-12-23"}],
    }
    raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    chunks = [raw[i:i + 24] for i in range(0, len(raw), 24)]
    meta = ["META", "测试门店", "2026-12-23", timestamp, len(chunks), len(raw)]
    rows = [meta]
    if include_header:
        rows.append(["序号", "分块JSON"])
    rows.extend([[index, chunk] for index, chunk in enumerate(chunks, 1)])
    return rows


def table_headers():
    return {sheet: [list(header)] for sheet, header in engine.HEADERS.items()}


class RecordingWS:
    def __init__(self):
        self.sent = []
        self.responses = []
        self.closed = False

    def send_json(self, obj):
        self.sent.append(obj)
        if obj.get("method") == "Runtime.enable":
            self.responses.extend([
                {"method": "Runtime.executionContextCreated", "params": {"context": {"origin": engine.LEAP_ORIGIN_STOCK, "id": 11, "auxData": {"isDefault": True}}}},
                {"method": "Runtime.executionContextCreated", "params": {"context": {"origin": engine.LEAP_ORIGIN_ORDER, "id": 12, "auxData": {"isDefault": True}}}},
                {"id": obj["id"], "result": {}},
            ])
        elif obj.get("method") == "Runtime.evaluate":
            self.responses.append({"id": obj["id"], "result": {"result": {"value": {"success": True, "data": [{"id": 1, "unitName": "个"}]}}}})

    def recv_json(self):
        return self.responses.pop(0)

    def close(self):
        self.closed = True


class FakeSheets:
    def __init__(self, dictionary=None, low=None, timestamp="2026-12-23T18:00:00"):
        self.dictionary = dictionary or DICT_ROWS
        self.low = low or LOW_ROWS
        self.tables = table_headers()
        self.timestamp = timestamp
        self.snapshots = {
            "99_看板快照": snapshot_rows(timestamp, include_header=True),
            "97_消耗异动快照": snapshot_rows(timestamp, include_header=False),
        }
        self.props = {
            "01_SKU字典": {"title": "01_SKU字典", "sheetId": 1},
            "05_低值易耗编码库": {"title": "05_低值易耗编码库", "sheetId": 2},
            "99_看板快照": {"title": "99_看板快照", "sheetId": 99, "gridProperties": {"rowCount": 200}},
            "97_消耗异动快照": {"title": "97_消耗异动快照", "sheetId": 97, "gridProperties": {"rowCount": 200}},
            "_hermes_lock": {"title": "_hermes_lock", "sheetId": 900, "hidden": True},
        }
        for number, sheet in enumerate(engine.LEDGER_SHEETS, start=10):
            self.props[sheet] = {"title": sheet, "sheetId": number, "gridProperties": {"rowCount": 1000}}
        self.by_id = {props["sheetId"]: title for title, props in self.props.items()}
        self.lock_cell = ""
        self.read_ranges = []
        self.write_calls = []

    def info(self, spreadsheet_id):
        assert spreadsheet_id == "fixture_inventory_sheet"
        return {"properties": {"title": "测试工作簿"}, "sheets": [{"properties": copy.deepcopy(p)} for p in self.props.values()]}

    def read(self, spreadsheet_id, cell_range, render="FORMATTED_VALUE"):
        assert spreadsheet_id == "fixture_inventory_sheet"
        self.read_ranges.append((cell_range, render))
        if "'_hermes_lock'" in cell_range:
            return [[self.lock_cell]] if self.lock_cell else []
        if "'01_SKU字典'" in cell_range:
            return copy.deepcopy(self.dictionary)
        if "'05_低值易耗编码库'" in cell_range:
            return copy.deepcopy(self.low)
        for sheet in engine.LEDGER_SHEETS:
            if f"'{sheet}'" in cell_range:
                return copy.deepcopy(self.tables[sheet])
        if "'99_看板快照'" in cell_range:
            return copy.deepcopy(self.snapshots["99_看板快照"])
        if "'97_消耗异动快照'" in cell_range:
            return copy.deepcopy(self.snapshots["97_消耗异动快照"])
        raise AssertionError(cell_range)

    def refresh_snapshots(self):
        self.timestamp = "2026-12-23T18:06:00" if self.timestamp.endswith("18:05:00") else "2026-12-23T18:05:00"
        self.snapshots["99_看板快照"] = snapshot_rows(self.timestamp, include_header=True)
        self.snapshots["97_消耗异动快照"] = snapshot_rows(self.timestamp, include_header=False)

    def batch_update(self, spreadsheet_id, requests):
        assert spreadsheet_id == "fixture_inventory_sheet"
        ledger_batch = []
        for request in requests:
            if "addSheet" in request:
                title = request["addSheet"]["properties"]["title"]
                if title not in self.props:
                    sid = max(self.by_id) + 1
                    self.props[title] = {"title": title, "sheetId": sid}
                    self.by_id[sid] = title
                continue
            if "updateCells" in request:
                upd = request["updateCells"]
                title = self.by_id[upd["range"]["sheetId"]]
                if title == "_hermes_lock":
                    cell = upd["rows"][0]["values"][0]
                    self.lock_cell = cell.get("userEnteredValue", {}).get("stringValue", "")
                elif title in ("99_看板快照", "97_消耗异动快照"):
                    self.snapshots[title] = [
                        [next(iter(c.get("userEnteredValue", {}).values()), None) for c in r["values"]]
                        for r in upd["rows"]
                    ]
                elif title == "01_SKU字典":
                    r0 = upd["range"]["startRowIndex"]
                    c0 = upd["range"]["startColumnIndex"]
                    val = upd["rows"][0]["values"][0].get("userEnteredValue", {}).get("stringValue", "")
                    while len(self.dictionary[r0]) <= c0:
                        self.dictionary[r0].append("")
                    self.dictionary[r0][c0] = val
                continue
            append = request["appendCells"]
            title = self.by_id[append["sheetId"]]
            rows = [
                [next(iter(cell.get("userEnteredValue", {}).values()), None) for cell in row["values"]]
                for row in append["rows"]
            ]
            if title == "01_SKU字典":
                self.dictionary.extend(rows)
            elif title in self.tables:
                self.tables[title].extend(rows)
                ledger_batch.append(request)
        if ledger_batch:
            self.write_calls.append(copy.deepcopy(ledger_batch))


class DummyReader:
    def __init__(self):
        self.audit = []
        self.closed = False

    def close(self):
        self.closed = True


def pipeline_args(tmp, apply=False):
    return argparse.Namespace(
        date="2026-12-23", modules=engine.DEFAULT_MODULES,
        dry_run=not apply, apply=apply, store_name="测试门店",
        inventory_sheet_id="fixture_inventory_sheet", recipe_sheet_id="fixture_recipe_sheet",
        loss_sheet_id="fixture_loss_sheet", audit_dir=tmp, gsheets_bin=None,
        cdp_url="http://127.0.0.1:9222", snapshot_refresh_cmd=None,
    )


def collected_fixture():
    docs = combined_docs()
    docs["thaw"] = [{"document": "TH-1", "gs": "GS-COFFEE", "specName": "测试咖啡豆"}]
    return {
        "docs": docs,
        "counts": {},
        "seen": {},
        "unresolved": [],
        "issues": [],
        "requests": [{"api": "unit", "method": "POST", "page": None}],
        "listing": [],
    }


class FakeCollectorReader:
    def __init__(self):
        self.audit = []
        self.closed = False
        from datetime import datetime, timedelta, timezone
        self.received_ms = int(datetime(2026, 12, 23, 12, 0, tzinfo=timezone(timedelta(hours=8))).timestamp() * 1000)

    def pages(self, key, **params):
        if key == "arrival":
            return [{
                "id": 7, "dlyNo": "AGS-1", "drivenType": 1, "status": 4,
                "shopName": "测试门店", "receiveTime": self.received_ms,
            }]
        if key == "order":
            return []
        raise AssertionError(key)

    def query(self, key, **params):
        if key == "unit":
            return [{"id": 10, "unitName": "袋"}]
        if key == "ags":
            return {
                "shopName": "测试门店", "dlyNo": "AGS-1", "status": 4,
                "receiveTime": self.received_ms, "dlyTimePlan": self.received_ms,
                "items": [{
                    "specId": 1, "specCode": "GS-COFFEE", "specName": "测试咖啡豆1kg*9袋/箱",
                    "orderQuantity": 2, "recQuantity": 0, "purchaseUnit": 10,
                    "useUnit": 10, "buyUnit": 10, "purchaseUseRatio": 1, "buyPurchaseRatio": 1,
                }],
            }
        raise AssertionError(key)

    def close(self):
        self.closed = True

    @property
    def audit_log(self):
        return self.audit


class ArrivalFallbackRules(unittest.TestCase):
    def collect(self, **fields):
        class Reader(FakeCollectorReader):
            def query(self, key, **params):
                result = super().query(key, **params)
                if key == "ags":
                    result["items"][0].update(fields)
                return result

        reader = Reader()
        collector = engine.LeapCollector(reader, "2026-12-23", "测试门店")
        collector.stock_units = {"10": "袋"}
        collector.arrival()
        return collector.docs["arrival"][0]

    def test_arrival_fallback_preserves_values_and_tag(self):
        for order in (None, "", " "):
            with self.subTest(order=order):
                row = self.collect(orderQuantity=order, dlyQuantity=49, recQuantity=49)
                self.assertEqual((row["due"], row["received"], row["delta"]), (49.0, 49.0, 0.0))
                self.assertEqual(row["unit"], "袋")
                self.assertIn("原订量缺失·待复核", row["tag"])
        row = self.collect(orderQuantity=0, dlyQuantity=49, recQuantity=49)
        self.assertEqual(row["due"], 0)
        self.assertNotIn("原订量缺失", row["tag"])
        row = self.collect(orderQuantity=None, dlyQuantity=98, recQuantity=96, purchaseUseRatio=2)
        self.assertEqual((row["due"], row["received"], row["delta"]), (49.0, 48.0, -1.0))
        with self.assertRaisesRegex(engine.EngineError, r"原订量\(orderQuantity\)格式异常"):
            self.collect(orderQuantity="invalid", dlyQuantity=49, recQuantity=49)

    def test_arrival_both_due_fields_missing(self):
        with self.assertRaisesRegex(engine.EngineError, r"第1行.*GS-COFFEE.*orderQuantity & dlyQuantity"):
            self.collect(orderQuantity=None, dlyQuantity=None)

    def test_arrival_precise_missing_received_unit_conversion(self):
        for fields, label in (
            ({"recQuantity": None}, "recQuantity"),
            ({"purchaseUnit": ""}, "purchaseUnit"),
            ({"purchaseUseRatio": None}, "purchaseUseRatio"),
        ):
            with self.subTest(fields=fields):
                with self.assertRaisesRegex(engine.EngineError, "第1行.*GS-COFFEE.*"+label):
                    self.collect(**fields)


class InventoryRules(unittest.TestCase):
    def missing_ratio_fixture(self):
        dictionary = copy.deepcopy(DICT_ROWS)
        dictionary.append(["GS-MOCK-RATIO", "测试水果", "测试果", "果蔬饮", "袋", "袋/个", "", "正常", ""])
        row = {"document": "PD-MOCK", "gs": "GS-MOCK-RATIO", "specName": "测试水果",
               "realCheckStock": 3, "shopCheckUnitName": "个",
               "realCheckPurchaseStock": 1, "purchaseUnitName": "袋"}
        return dictionary, row

    def test_missing_ratio_keeps_text_blank_base_warns_and_idempotent(self):
        dictionary, raw = self.missing_ratio_fixture()
        result = engine.reconcile("2026-12-25", dictionary, LOW_ROWS, {"inventory": [raw]}, modules=["inventory"])
        row, = result["rows"]["inventory"]
        self.assertEqual(row[4:6], ["1袋3个", None])
        warning = "物料 GS-MOCK-RATIO 缺字典换算因子(袋→个)，单位未匹配字典换算，已保留原文并将基准数值留空"
        self.assertIn(warning, result["warnings"])
        self.assertIn(warning, result["issues"])
        self.assertEqual(engine._gsheet_cell(row[5]), {})
        candidates = engine.candidate_sheets(result)
        first = engine.plan_idempotent_rows({}, candidates)
        self.assertEqual(first["metrics"]["02"]["added"], 1)
        self.assertEqual(first["changes"][0]["row"][5], None)
        for blank in (None, ""):
            existing = copy.deepcopy(first["tables"])
            existing[engine.SHEET_02][1][5] = blank
            rerun = engine.plan_idempotent_rows(existing, candidates)
            self.assertEqual(rerun["metrics"]["02"]["unchanged"], 1)
            self.assertEqual(rerun["changes"], [])
        existing[engine.SHEET_02][1][5] = 0
        with self.assertRaises(engine.EngineError):
            engine.plan_idempotent_rows(existing, candidates)

    def test_explicit_ratio_preserves_numeric_base(self):
        dictionary, raw = self.missing_ratio_fixture()
        dictionary[-1][6] = "1袋=12个"
        result = engine.normalize_inventory("2026-12-25", dictionary, LOW_ROWS, [raw])
        self.assertEqual(result["rows"][0][4:6], ["1袋3个", 15.0])
        self.assertEqual(result["warnings"], [])

    def test_missing_ratio_does_not_swallow_invalid_or_unmatched_data(self):
        dictionary, raw = self.missing_ratio_fixture()
        for updates in ({"realCheckStock": -1}, {"realCheckPurchaseStock": "bad"},
                        {"purchaseUnitName": ""}, {"purchaseUnitName": "???"},
                        {"freezeRealCheckStock": -1}):
            with self.subTest(updates=updates), self.assertRaises(engine.EngineError):
                engine.normalize_inventory("2026-12-25", dictionary, LOW_ROWS, [dict(raw, **updates)])
        result = engine.normalize_inventory("2026-12-25", dictionary, LOW_ROWS, [dict(raw, gs="GS-MOCK-UNKNOWN")])
        self.assertEqual(result["rows"], [])
        self.assertEqual(result["warnings"], [])

    def test_missing_ratio_prepared_merge_keeps_blank_and_text(self):
        dictionary, raw = self.missing_ratio_fixture()
        prep = {"document": "PD-MOCK", "main_gs": raw["gs"], "materialName": "测试清洗预处理",
                "realCheckStock": 2, "unit": "个", "batches": [{"realCheckStock": 2}]}
        result = engine.normalize_inventory("2026-12-25", dictionary, LOW_ROWS, [raw], [prep])
        self.assertEqual(result["rows"][0][4:6], ["1袋3个+清洗2个", None])
        self.assertEqual(result["prepared_merged"], 1)
        self.assertTrue(result["warnings"])

    def test_zhi_ge_alias_matches_real_quantities(self):
        dictionary, raw = self.missing_ratio_fixture()
        dictionary[-1][6] = "1袋=100个"
        for purchase, checked, expected in ((None, 50, 50), (1, 25, 125)):
            with self.subTest(purchase=purchase, checked=checked):
                item = dict(raw, realCheckPurchaseStock=purchase, realCheckStock=checked, shopCheckUnitName="支")
                result = engine.normalize_inventory("2026-12-25", dictionary, LOW_ROWS, [item])
                self.assertEqual(result["rows"][0][5], expected)
                self.assertEqual(result["warnings"], [])
        dictionary[-1][6] = "1袋=100个; 1支=2个"
        result = engine.normalize_inventory("2026-12-25", dictionary, LOW_ROWS, [dict(raw, realCheckStock=25, shopCheckUnitName="支")])
        self.assertEqual(result["rows"][0][5], 150)
        self.assertEqual(result["warnings"], [])

    def test_unknown_container_stays_blank_and_idempotent(self):
        dictionary, raw = self.missing_ratio_fixture()
        dictionary[-1][6] = "1袋=100个"
        item = dict(raw, realCheckPurchaseStock=2, purchaseUnitName="包", realCheckStock=50, shopCheckUnitName="支")
        result = engine.reconcile("2026-12-25", dictionary, LOW_ROWS, {"inventory": [item]}, modules=["inventory"])
        row, = result["rows"]["inventory"]
        self.assertEqual(row[4:6], ["2包50支", None])
        self.assertIn("包→个", result["warnings"][0])
        self.assertIn("单位未匹配字典换算，已保留原文并将基准数值留空", result["warnings"][0])
        candidates = engine.candidate_sheets(result)
        initial = engine.plan_idempotent_rows({}, candidates)
        self.assertEqual(initial["metrics"]["02"]["added"], 1)
        initial["tables"][engine.SHEET_02][1][5] = ""
        rerun = engine.plan_idempotent_rows(initial["tables"], candidates)
        self.assertEqual(rerun["metrics"]["02"]["unchanged"], 1)
        self.assertEqual(rerun["changes"], [])
        for unit in ("盒", "箱", "条", "把", "组", "袋"):
            with self.subTest(unit=unit):
                no_ratio = copy.deepcopy(dictionary)
                no_ratio[-1][6] = ""
                result = engine.normalize_inventory("2026-12-25", no_ratio, LOW_ROWS,
                    [dict(item, purchaseUnitName=unit)])
                self.assertIsNone(result["rows"][0][5])
                self.assertIn(unit+"→个", result["warnings"][0])

    def test_unit_alias_still_rejects_invalid_quantity_and_unit(self):
        dictionary, raw = self.missing_ratio_fixture()
        for changes in ({"shopCheckUnitName": ""}, {"shopCheckUnitName": None},
                        {"realCheckStock": -2}, {"realCheckStock": "not-a-number"},
                        {"purchaseUnitName": "???"}):
            with self.subTest(changes=changes), self.assertRaises(engine.EngineError):
                engine.normalize_inventory("2026-12-25", dictionary, LOW_ROWS, [dict(raw, **changes)])

    def test_whitelist_conversion_fruit_merge_and_null_spoilage(self):
        result = engine.reconcile(
            "2026-12-23", DICT_ROWS, LOW_ROWS, inventory_docs(), modules=["inventory"]
        )
        rows = {row[2]: row for row in result["rows"]["inventory"]}
        self.assertEqual(set(rows), {"GS-CARAMEL", "GS-ORANGE", "GS-LEMON"})
        low = engine.parse_low_value_codes(LOW_ROWS)
        dictionary = engine.parse_dictionary(DICT_ROWS)
        self.assertEqual(set(rows) & low, set())
        self.assertTrue(set(rows) <= set(dictionary))
        self.assertEqual(result["counts"]["inventory"]["prepared_merged"], 2)
        self.assertEqual(result["filtered_misc"], 4)
        self.assertNotIn("GS-NEW1", rows)
        self.assertNotIn("GS-PROMO", rows)
        self.assertNotIn("GS-MUG", rows)
        self.assertTrue(all(row[6] is None for row in rows.values()))
        self.assertEqual(rows["GS-CARAMEL"][4], "5.2袋")
        self.assertEqual(rows["GS-CARAMEL"][5], 520.0)
        self.assertEqual(rows["GS-CARAMEL"][7], engine.CLOSED_TAG)
        self.assertEqual(rows["GS-ORANGE"][4], "8个+清洗2个")
        self.assertEqual(rows["GS-ORANGE"][5], 10.0)
        self.assertEqual(rows["GS-LEMON"][4], "5个+清洗2个")
        self.assertEqual(rows["GS-LEMON"][5], 7.0)
        base, unit = engine.dictionary_base(inventory_docs()["inventory"][0], dictionary["GS-CARAMEL"])
        self.assertEqual((base, unit), (engine._num("520"), "g"))
        pending = {item["gs"]: item for item in result["pending_new_skus"]}
        self.assertEqual(set(pending), {"GS-NEW1"})
        self.assertEqual(pending["GS-NEW1"]["modules"], ["inventory"])
        self.assertFalse(set(pending) & low)

    def test_prepared_batch_errors_and_duplicate(self):
        docs = inventory_docs()
        docs["prepared"][0]["batches"] = [{"realCheckStock": 1}]
        with self.assertRaises(engine.EngineError):
            engine.normalize_inventory(
                "2026-12-23", DICT_ROWS, LOW_ROWS, docs["inventory"], docs["prepared"]
            )
        docs = inventory_docs()
        docs["prepared"].append(copy.deepcopy(docs["prepared"][0]))
        with self.assertRaises(engine.EngineError):
            engine.normalize_inventory(
                "2026-12-23", DICT_ROWS, LOW_ROWS, docs["inventory"], docs["prepared"]
            )

    def test_order_zero_filter_auto_marker_and_company_row(self):
        result = engine.normalize_orders("2026-12-23", DICT_ROWS, LOW_ROWS, order_docs()["order"])
        self.assertEqual(result["filtered_zero"], 1)
        self.assertEqual(result["filtered_misc"], 2)
        rows = result["rows"]
        self.assertEqual(len(rows), 4)
        self.assertTrue(all(len(row) == 17 for row in rows))
        for row in rows:
            self.assertEqual(row[0], "2026-12-23")
            self.assertEqual(row[1], "周三")
        untouched = [row for row in rows if row[2] == "D-001" and row[6] in ("GS-COFFEE", "GS-SYRUP")]
        self.assertTrue(all(engine.AUTO_NOTE in row[16] for row in untouched))
        changed = next(row for row in rows if row[2] == "D-002")
        self.assertEqual(changed[16], "")
        self.assertEqual(changed[15], 1.0)
        company = next(row for row in rows if row[6] == "GS-COMPANY")
        self.assertEqual(company[9], "否")
        self.assertIn("公司配货·表外", company[16])
        self.assertIn(engine.AUTO_NOTE, company[16])
        pending = {item["gs"] for item in result["pending_new_skus"]}
        self.assertEqual(pending, {"GS-UNK2", "GS-COMPANY"})
        self.assertNotIn("GS-LOW", {row[6] for row in rows})
        self.assertNotIn("GS-PROMO2", {row[6] for row in rows})

    def test_arrival_keeps_zero_and_marks_outside_dictionary(self):
        result = engine.normalize_arrivals("2026-12-23", DICT_ROWS, LOW_ROWS, arrival_docs()["arrival"])
        self.assertEqual(result["zero_arrivals"], 3)
        self.assertEqual(len(result["rows"]), 3)
        rows = {row[2]: row for row in result["rows"]}
        self.assertEqual(rows["GS-COFFEE"][8], 0.0)
        self.assertEqual(rows["GS-COFFEE"][11], "零到货")
        self.assertIn("表外低值易耗", rows["GS-LOW"][11])
        self.assertIn("表外宣传物料", rows["GS-NEWARR"][11])
        self.assertEqual({item["gs"] for item in result["pending_new_skus"]}, {"GS-NEWARR"})

    def test_preserve_existing_nonzero_g_on_matching_count(self):
        reconciled=engine.reconcile("2026-12-23",DICT_ROWS,LOW_ROWS,combined_docs())
        candidates=engine.candidate_sheets(reconciled)
        first=engine.plan_idempotent_rows(table_headers(),candidates)
        sheet=engine.SHEET_02
        first["tables"][sheet][1][6]=2
        for empty in (None,"",0,"0.0"):
            trial=copy.deepcopy(candidates)
            trial[sheet][0][6]=empty
            second=engine.plan_idempotent_rows(first["tables"],trial)
            self.assertFalse(second["changes"])
            self.assertEqual(second["tables"][sheet][1][6],2)
            self.assertEqual(second["metrics"]["02"]["updated"],0)
        wrong=copy.deepcopy(candidates)
        wrong[sheet][0][5]=999
        with self.assertRaises(engine.EngineError):
            engine.plan_idempotent_rows(first["tables"],wrong)
        wrong_text=copy.deepcopy(candidates)
        wrong_text[sheet][0][3]="模拟不同文本"
        with self.assertRaises(engine.EngineError):
            engine.plan_idempotent_rows(first["tables"],wrong_text)
        reverse=copy.deepcopy(first["tables"])
        reverse[sheet][1][6]=0
        nonzero=copy.deepcopy(candidates)
        nonzero[sheet][0][6]=1
        with self.assertRaises(engine.EngineError):
            engine.plan_idempotent_rows(reverse,nonzero)

    def test_idempotent_plan_keys_and_conflict(self):
        reconciled = engine.reconcile("2026-12-23", DICT_ROWS, LOW_ROWS, combined_docs())
        candidates = engine.candidate_sheets(reconciled)
        existing = table_headers()
        first = engine.plan_idempotent_rows(existing, candidates)
        self.assertEqual(first["metrics"]["02"]["added"], 3)
        self.assertEqual(first["metrics"]["03"]["added"], 4)
        self.assertEqual(first["metrics"]["04"]["added"], 3)
        self.assertEqual(len(first["changes"]), 10)
        second = engine.plan_idempotent_rows(first["tables"], candidates)
        self.assertEqual(second["changes"], [])
        self.assertEqual(second["metrics"]["02"]["unchanged"], 3)
        self.assertEqual(second["metrics"]["03"]["unchanged"], 4)
        self.assertEqual(second["metrics"]["04"]["unchanged"], 3)
        # Duplicate identical candidate rows are deduplicated, never appended twice.
        duplicated = {sheet: list(rows) + [rows[0]] for sheet, rows in candidates.items() if rows}
        again = engine.plan_idempotent_rows(first["tables"], duplicated)
        self.assertEqual(again["changes"], [])
        # Same key with different values must stop instead of overwriting.
        broken = copy.deepcopy(first["tables"])
        broken[engine.SHEET_02][1][5] = 999.0
        with self.assertRaises(engine.EngineError):
            engine.plan_idempotent_rows(broken, candidates)
        # Every key column is present and unique in the newly added tables.
        for sheet in engine.LEDGER_SHEETS:
            left, right = engine.IDEMPOTENCY[sheet]["columns"]
            keys = [(row[left], row[right]) for row in first["tables"][sheet][1:]]
            self.assertEqual(len(keys), len(set(keys)))
            self.assertTrue(all(all(part for part in key) for key in keys))

    def test_tolerates_legacy_missing_and_duplicate_cloud_keys(self):
        reconciled = engine.reconcile("2026-12-23", DICT_ROWS, LOW_ROWS, combined_docs())
        candidates = engine.candidate_sheets(reconciled)
        existing = table_headers()
        # Historical manual gap (empty GS code) and duplicate historical key.
        existing[engine.SHEET_02].append(["2026-12-01", "一", "", "手工备注", "", "", "", ""])
        legacy_row = ["2026-12-02", "二", "GS-OLD", "历史物料", "1", 1.0, 0.0, ""]
        existing[engine.SHEET_02].append(list(legacy_row))
        existing[engine.SHEET_02].append(list(legacy_row))

        plan = engine.plan_idempotent_rows(existing, candidates)
        self.assertEqual(plan["metrics"]["02"]["added"], 3)
        self.assertEqual(plan["metrics"]["02"]["skipped_cloud_missing_keys"], 1)
        self.assertEqual(plan["metrics"]["02"]["cloud_duplicate_keys"], 1)

        # verify_readback must also tolerate those same legacy rows.
        class ReadbackClient:
            def __init__(self, tables):
                self._tables = tables

            def read(self, _sid, cell_range, *_args):
                for sheet in engine.LEDGER_SHEETS:
                    if sheet in cell_range:
                        return self._tables[sheet]
                return []

        after = engine.verify_readback(ReadbackClient(plan["tables"]), "demo-sheet", candidates, None)
        self.assertIn(engine.SHEET_02, after)

        # Missing key on a NEW candidate row must still raise EngineError.
        bad_candidates = copy.deepcopy(candidates)
        bad_candidates[engine.SHEET_02][0][2] = ""
        with self.assertRaises(engine.EngineError):
            engine.plan_idempotent_rows(existing, bad_candidates)

        # Conflicting content on a duplicate historical key must still raise.
        conflict = copy.deepcopy(existing)
        conflict_row = copy.deepcopy(candidates[engine.SHEET_02][0])
        conflict_row[5] = 999.0
        conflict[engine.SHEET_02].append(list(candidates[engine.SHEET_02][0]))
        conflict[engine.SHEET_02].append(conflict_row)
        with self.assertRaises(engine.EngineError):
            engine.plan_idempotent_rows(conflict, candidates)


class CollectorIntegration(unittest.TestCase):
    def test_arrival_collector_keeps_single_grouped_row_and_zero_receipt(self):
        reader = FakeCollectorReader()
        collector = engine.LeapCollector(reader, "2026-12-23", store_name="测试门店")
        events = []
        collected = collector.run(["arrival"], progress=lambda p, s, d="": events.append((p, s, d)))
        self.assertEqual(len(collected["docs"]["arrival"]), 1)
        self.assertIn("零到货", collected["docs"]["arrival"][0]["tag"])
        normalized = engine.normalize_arrivals(
            "2026-12-23", DICT_ROWS, LOW_ROWS, collected["docs"]["arrival"]
        )
        self.assertEqual(len(normalized["rows"]), 1)
        self.assertEqual(normalized["rows"][0][8], 0.0)
        self.assertEqual(normalized["rows"][0][2], "GS-COFFEE")
        self.assertTrue(events)
        self.assertEqual(events[-1][0], 91)


class CloudAdapterAndGuards(unittest.TestCase):
    def test_gsheets_adapter_only_uses_readonly_for_reads(self):
        def fake_run(command, **kwargs):
            if command[1:3] == ["readonly", "read"]:
                return subprocess.CompletedProcess(command, 0, stdout='{"values":[["A","B"]]}', stderr="")
            if command[1:3] == ["readonly", "info"]:
                return subprocess.CompletedProcess(command, 0, stdout='{"properties":{"title":"fixture"},"sheets":[]}', stderr="")
            if command[1:3] == ["mutate", "raw-batch"]:
                payload = json.loads(Path(command[5]).read_text("utf-8"))
                self.assertIn("requests", payload)
                return subprocess.CompletedProcess(command, 0, stdout="{}", stderr="")
            raise AssertionError(command)

        with patch.object(engine.subprocess, "run", side_effect=fake_run) as run:
            client = engine.GSheetsClient("fixture_gsheets")
            self.assertEqual(client.read("fixture_sheet", "'01_SKU字典'!A:B"), [["A", "B"]])
            self.assertEqual(client.info("fixture_sheet")["properties"]["title"], "fixture")
            client.batch_update("fixture_sheet", [{"updateCells": {"rows": []}}])
        read_call = run.call_args_list[0].args[0]
        self.assertEqual(read_call[1:3], ["readonly", "read"])
        write_call = run.call_args_list[2].args[0]
        self.assertEqual(write_call[1:3], ["mutate", "raw-batch"])
        self.assertFalse(Path(write_call[5]).exists())

    def test_snapshot_whitelist_guard_reports_overlap(self):
        fake = FakeSheets()
        fake.snapshots["99_看板快照"].append(["GS-LOW", "测试清洁器具"])
        with tempfile.TemporaryDirectory() as tmp, patch.object(
            engine.LeapCollector, "run", return_value=collected_fixture()
        ):
            summary = engine.run_pipeline(
                pipeline_args(tmp, apply=False),
                reader_factory=lambda url: DummyReader(),
                gsheets_factory=lambda binary: fake,
                progress=lambda percent, step, detail="": None,
            )
            self.assertTrue(any("交集" in warning for warning in summary["warnings"]))
        # An apply where the refresher leaves the low-value code in 99 reports a guarded error.
        fake = FakeSheets()
        fake.snapshots["99_看板快照"].append(["GS-LOW", "测试清洁器具"])
        calls = []

        def bad_refresher(context):
            calls.append(context)
            return {}

        with tempfile.TemporaryDirectory() as tmp, patch.object(
            engine.LeapCollector, "run", return_value=collected_fixture()
        ):
            summary = engine.run_pipeline(
                pipeline_args(tmp, apply=True),
                reader_factory=lambda url: DummyReader(),
                gsheets_factory=lambda binary: fake,
                snapshot_refresher=bad_refresher,
                progress=lambda percent, step, detail="": None,
            )
        self.assertEqual(len(calls), 1)
        self.assertIn("交集", summary.get("error", ""))
        self.assertFalse(summary["snapshot_refresh"]["triggered"])

    def test_apply_request_manifest_fallback(self):
        fake = FakeSheets()
        with tempfile.TemporaryDirectory() as tmp, patch.object(
            engine.LeapCollector, "run", return_value=collected_fixture()
        ), patch.dict(engine.os.environ, {}, clear=False):
            engine.os.environ.pop("LUCK_HERMES_SNAPSHOT_REFRESH_CMD", None)
            summary = engine.run_pipeline(
                pipeline_args(tmp, apply=True),
                reader_factory=lambda url: DummyReader(),
                gsheets_factory=lambda binary: fake,
                progress=lambda percent, step, detail="": None,
            )
            self.assertNotIn("error", summary)
            self.assertEqual(summary["snapshot_refresh"]["via"], "builtin")
            self.assertTrue(summary["snapshot_refresh"]["triggered"])
            self.assertTrue(summary["snapshot_refresh"]["verified"])
            self.assertEqual(fake.lock_cell, "")


class ReadOnlyClientProtocol(unittest.TestCase):
    def spec_pages(self, responses):
        client = object.__new__(engine.LeapReadOnlyClient)
        client.audit = []
        requests = []
        remaining = iter(responses)

        def query(key, **params):
            requests.append(params)
            client.audit.append({"api": key})
            return next(remaining)

        client.query = query
        return client, requests

    @staticmethod
    def spec_rows(start, end):
        return [{"specId": i} for i in range(start, end)]

    def test_spec_oversized_single_page(self):
        rows = self.spec_rows(0, 248)
        client, requests = self.spec_pages([{"total": 248, "rows": rows}])
        self.assertEqual(client.pages("spec"), rows)
        self.assertEqual(requests, [{"page": 1, "rows": 30}])

    def test_spec_oversized_two_pages(self):
        rows = self.spec_rows(0, 150)
        client, requests = self.spec_pages([
            {"total": 150, "rows": rows[:100]}, {"total": 150, "rows": rows[100:]},
        ])
        self.assertEqual(client.pages("spec"), rows)
        self.assertEqual([r["page"] for r in requests], [1, 2])

    def test_spec_repeat_page_stops(self):
        part = {"total": 100, "rows": self.spec_rows(0, 40)}
        client, requests = self.spec_pages([part, part])
        with self.assertRaisesRegex(engine.EngineError, "分页未前进，已中止防死循环"):
            client.pages("spec")
        self.assertEqual(len(requests), 2)

    def test_spec_page_structure_and_termination(self):
        for response in ({"total": 1, "rows": {}}, {"total": 1, "rows": None},
                         {"rows": []}, {"total": -1, "rows": []},
                         {"total": 1.5, "rows": []}, {"total": True, "rows": []}):
            with self.subTest(response=response):
                client, _ = self.spec_pages([response])
                with self.assertRaisesRegex(engine.EngineError, "spec 列表结构异常"):
                    client.pages("spec")
        for rows, total in (([], 0), (self.spec_rows(0, 4), 100)):
            client, requests = self.spec_pages([{"total": total, "rows": rows}])
            self.assertEqual(client.pages("spec"), rows)
            self.assertEqual(len(requests), 1)
        rows = self.spec_rows(0, 30)
        client, requests = self.spec_pages([{"total": 100, "rows": rows}, {"total": 100, "rows": []}])
        self.assertEqual(client.pages("spec"), rows)
        self.assertEqual(len(requests), 2)

    def test_endpoint_whitelist_and_interval(self):
        ws = RecordingWS()
        state = [0.0]
        sleeps = []

        def clock():
            return state[0]

        def sleep(seconds):
            sleeps.append(seconds)
            state[0] += seconds

        with patch.object(engine, "_discover_ws_url", return_value="ws://127.0.0.1:9333/devtools/page/FIXTURE"):
            client = engine.LeapReadOnlyClient(
                "http://127.0.0.1:9333", min_interval=2.4, clock=clock, sleep=sleep,
                ws_factory=lambda url: ws,
            )
        self.assertEqual(set(client.contexts), {engine.LEAP_ORIGIN_STOCK, engine.LEAP_ORIGIN_ORDER})
        first = client.query("unit")
        self.assertEqual(first, [{"id": 1, "unitName": "个"}])
        client.query("unit")
        self.assertEqual(len(sleeps), 1)
        self.assertGreaterEqual(sleeps[0], 2.4)
        self.assertEqual(len(client.audit), 2)
        with self.assertRaises(engine.ReadOnlyViolation):
            client.query("mutate")
        evaluations = [msg for msg in ws.sent if msg.get("method") == "Runtime.evaluate"]
        for message in evaluations:
            expression = message["params"]["expression"]
            self.assertIn("mode:'same-origin'", expression)
            self.assertNotIn("method:'PUT'", expression)
            self.assertNotIn("method:'DELETE'", expression)
        client.close()
        self.assertTrue(ws.closed)


class PipelineAndProgress(unittest.TestCase):
    def test_progress_jsonl_protocol(self):
        stream = io.StringIO()
        with contextlib.redirect_stderr(stream):
            engine.emit_progress(37, "只读核对", "detail-value")
        event = json.loads(stream.getvalue().strip())
        self.assertEqual(event["type"], "progress")
        self.assertEqual(event["percent"], 37)
        self.assertEqual(event["step"], "只读核对")
        self.assertEqual(event["detail"], "detail-value")

    def test_default_mode_is_dry_run(self):
        args = engine.build_parser().parse_args([])
        self.assertFalse(args.apply)
        self.assertEqual(args.modules, "inventory,order,arrival,thaw")
        self.assertEqual(args.cdp_url, "http://127.0.0.1:9222")

    def test_dry_run_writes_report_only_and_has_contract(self):
        fake = FakeSheets()
        progress_events = []

        def progress(percent, step, detail=""):
            progress_events.append({"percent": percent, "step": step, "detail": detail})

        with tempfile.TemporaryDirectory() as tmp, patch.object(
            engine.LeapCollector, "run", return_value=collected_fixture()
        ):
            args = pipeline_args(tmp, apply=False)
            summary = engine.run_pipeline(
                args, reader_factory=lambda url: DummyReader(),
                gsheets_factory=lambda binary: fake, progress=progress,
            )
            for key in (
                "mode", "date", "counts", "filtered_misc", "filtered_zero",
                "pending_new_skus", "snapshot_99", "snapshot_97", "audit_report_path",
            ):
                self.assertIn(key, summary)
            self.assertEqual(summary["mode"], "dry-run")
            self.assertEqual(summary["date"], "2026-12-23")
            self.assertFalse(summary["committed"])
            self.assertEqual(fake.write_calls, [])
            self.assertEqual(summary["snapshot_99"]["status"], "ok")
            self.assertEqual(summary["snapshot_99"]["updated_at"], "2026-12-23T18:00:00")
            self.assertEqual(summary["snapshot_97"]["chunks"], len(snapshot_rows("2026-12-23T18:00:00", include_header=False)) - 1)
            self.assertEqual(progress_events[-1]["percent"], 100)
            self.assertTrue(any(event["percent"] == 0 for event in progress_events) is False)
            report_path = Path(summary["audit_report_path"])
            self.assertTrue(report_path.is_file())
            report = json.loads(report_path.read_text("utf-8"))
            self.assertEqual(report["summary"]["mode"], "dry-run")
            self.assertEqual(len(report["changes"]), 10)
            self.assertTrue(all("mutate" not in call[0] for call in fake.read_ranges))

    def test_apply_is_idempotent_and_triggers_refresh_hook(self):
        fake = FakeSheets()
        refresh_calls = []
        progress_events = []

        def refresher(context):
            refresh_calls.append(context)
            fake.refresh_snapshots()
            return {}

        def progress(percent, step, detail=""):
            progress_events.append(percent)

        with tempfile.TemporaryDirectory() as tmp, patch.object(
            engine.LeapCollector, "run", return_value=collected_fixture()
        ):
            args = pipeline_args(tmp, apply=True)
            first = engine.run_pipeline(
                args, reader_factory=lambda url: DummyReader(),
                gsheets_factory=lambda binary: fake, snapshot_refresher=refresher,
                progress=progress,
            )
            self.assertNotIn("error", first)
            self.assertTrue(first["committed"])
            self.assertEqual(first["changes"]["applied"], 10)
            self.assertEqual(len(fake.write_calls), 1)
            self.assertEqual(len(refresh_calls), 1)
            self.assertEqual(refresh_calls[0]["date"], "2026-12-23")
            self.assertTrue(first["snapshot_refresh"]["triggered"])
            self.assertEqual(first["snapshot_99"]["updated_at"], "2026-12-23T18:05:00")
            self.assertEqual(first["snapshot_97"]["updated_at"], "2026-12-23T18:05:00")
            self.assertEqual(first["snapshot_97"]["chunks"], len(snapshot_rows("2026-12-23T18:05:00", include_header=False)) - 1)
            self.assertEqual(progress_events[-1], 100)
            # Second identical run: zero new rows, zero batch writes, still triggers refresh.
            second = engine.run_pipeline(
                args, reader_factory=lambda url: DummyReader(),
                gsheets_factory=lambda binary: fake, snapshot_refresher=refresher,
                progress=progress,
            )
            self.assertNotIn("error", second)
            self.assertTrue(second["committed"])
            self.assertEqual(second["changes"]["planned"], 0)
            self.assertEqual(second["changes"]["applied"], 0)
            self.assertEqual(len(fake.write_calls), 1)
            self.assertEqual(len(refresh_calls), 2)
            self.assertTrue(second["snapshot_refresh"]["triggered"])
            self.assertEqual(len(second["counts"]), 4)

    def test_verify_readback_and_apply_rerun_preserve_cloud_loss_and_blank_base(self):
        class ReadbackClient:
            def __init__(self, tables):
                self._tables = tables

            def read(self, _sid, cell_range, *_args):
                for sheet in engine.LEDGER_SHEETS:
                    if sheet in cell_range:
                        return copy.deepcopy(self._tables[sheet])
                return []

        reconciled = engine.reconcile("2026-12-23", DICT_ROWS, LOW_ROWS, combined_docs())
        candidates = engine.candidate_sheets(reconciled)
        sheet = engine.SHEET_02
        first = engine.plan_idempotent_rows(table_headers(), candidates)
        # Cloud has recorded non-zero expiry loss (col G) while candidate G is empty/0.
        first["tables"][sheet][1][6] = 2
        for empty_g in (None, "", 0, "0.0"):
            trial = copy.deepcopy(candidates)
            trial[sheet][0][6] = empty_g
            after = engine.verify_readback(ReadbackClient(first["tables"]), "demo-sheet", trial, None)
            self.assertEqual(after[sheet][1][6], 2)

        # Blank base quantity (col F = "" / None) combined with cloud non-zero col G must also pass.
        blank_cloud = copy.deepcopy(first["tables"])
        blank_cloud[sheet][1][5] = None
        blank_cloud[sheet][1][6] = 3
        for blank_f in ("", None):
            trial = copy.deepcopy(candidates)
            trial[sheet][0][5] = blank_f
            trial[sheet][0][6] = 0
            after = engine.verify_readback(ReadbackClient(blank_cloud), "demo-sheet", trial, None)
            self.assertEqual(after[sheet][1][6], 3)

        # Genuine mismatches must still raise EngineError.
        mismatch_base = copy.deepcopy(candidates)
        mismatch_base[sheet][0][5] = 10
        with self.assertRaises(engine.EngineError):
            engine.verify_readback(ReadbackClient(blank_cloud), "demo-sheet", mismatch_base, None)

        mismatch_num = copy.deepcopy(candidates)
        mismatch_num[sheet][0][5] = 999
        with self.assertRaises(engine.EngineError):
            engine.verify_readback(ReadbackClient(first["tables"]), "demo-sheet", mismatch_num, None)

        mismatch_text = copy.deepcopy(candidates)
        mismatch_text[sheet][0][3] = "模拟不同文本"
        with self.assertRaises(engine.EngineError):
            engine.verify_readback(ReadbackClient(first["tables"]), "demo-sheet", mismatch_text, None)

        reverse_cloud = copy.deepcopy(first["tables"])
        reverse_cloud[sheet][1][6] = 0
        nonzero_candidate = copy.deepcopy(candidates)
        nonzero_candidate[sheet][0][6] = 1
        with self.assertRaises(engine.EngineError):
            engine.verify_readback(ReadbackClient(reverse_cloud), "demo-sheet", nonzero_candidate, None)

        missing_cloud = copy.deepcopy(first["tables"])
        missing_cloud[sheet].pop(1)
        with self.assertRaises(engine.EngineError):
            engine.verify_readback(ReadbackClient(missing_cloud), "demo-sheet", candidates, None)

        # End-to-end apply rerun: cloud gains col G write-offs + blank F on a row, rerun adds 0 rows and passes.
        fake = FakeSheets()
        refresh_calls = []

        def refresher(context):
            refresh_calls.append(context)
            fake.refresh_snapshots()
            return {}

        base_fixture = collected_fixture()
        blank_row_fixture = copy.deepcopy(base_fixture)
        blank_row_candidates = engine.candidate_sheets(
            engine.reconcile("2026-12-23", DICT_ROWS, LOW_ROWS, blank_row_fixture["docs"])
        )
        blank_row_candidates[sheet][0][5] = ""
        blank_row_candidates[sheet][0][6] = 0
        blank_row_candidates[sheet][1][6] = ""

        with tempfile.TemporaryDirectory() as tmp, patch.object(
            engine.LeapCollector, "run", return_value=blank_row_fixture
        ), patch.object(engine, "candidate_sheets", return_value=blank_row_candidates):
            args = pipeline_args(tmp, apply=True)
            run1 = engine.run_pipeline(
                args, reader_factory=lambda url: DummyReader(),
                gsheets_factory=lambda binary: fake, snapshot_refresher=refresher,
            )
            self.assertNotIn("error", run1)
            self.assertTrue(run1["committed"])
            self.assertEqual(run1["changes"]["applied"], 10)
            self.assertEqual(len(fake.write_calls), 1)

            # Simulate post-commit cloud expiry write-off updates in col G.
            fake.tables[sheet][1][6] = 2
            fake.tables[sheet][2][6] = 1

            run2 = engine.run_pipeline(
                args, reader_factory=lambda url: DummyReader(),
                gsheets_factory=lambda binary: fake, snapshot_refresher=refresher,
            )
            self.assertNotIn("error", run2)
            self.assertTrue(run2["committed"])
            self.assertEqual(run2["changes"]["planned"], 0)
            self.assertEqual(run2["changes"]["applied"], 0)
            self.assertEqual(len(fake.write_calls), 1)
            self.assertEqual(len(refresh_calls), 2)
            self.assertTrue(run2["snapshot_refresh"]["triggered"])
            self.assertTrue(run2["snapshot_refresh"]["verified"])

    def test_apply_without_refresh_script_writes_request_file_and_reports_unexecuted(self):
        fake = FakeSheets()
        del fake.props["99_看板快照"]
        with tempfile.TemporaryDirectory() as tmp, patch.object(
            engine.LeapCollector, "run", return_value=collected_fixture()
        ):
            args = pipeline_args(tmp, apply=True)
            summary = engine.run_pipeline(
                args, reader_factory=lambda url: DummyReader(),
                gsheets_factory=lambda binary: fake, snapshot_refresher=None,
            )
            self.assertTrue(summary["committed"])
            self.assertEqual(summary["changes"]["applied"], 10)
            self.assertEqual(summary["snapshot_refresh"]["via"], "builtin")
            self.assertFalse(summary["snapshot_refresh"]["triggered"])
            self.assertFalse(summary["snapshot_refresh"]["verified"])
            self.assertIn("初始化门店底表", summary["error"])
            self.assertEqual(fake.lock_cell, "")

    def test_module_cache_resumes_and_discards(self):
        calls = []

        class CountingCollector(engine.LeapCollector):
            def orders(self):
                calls.append("order")
                self.docs["order"].append({"no": "ORD-1"})
                self.counts["order"] = {"documents": 1, "rows": 1}

            def arrival(self):
                calls.append("arrival")
                self.docs["arrival"].append({"no": "ARR-1"})
                self.counts["arrival"] = {"documents": 1, "rows": 1}

        class DummyUnitReader:
            def query(self, _key):
                return {"1": "袋"}

        with tempfile.TemporaryDirectory() as tmp:
            cache_file = Path(tmp) / "leap.cache.json"
            events = []
            # First run succeeds on order and interrupts on arrival.
            first = CountingCollector(DummyUnitReader(), "2026-12-23")
            def fail_arrival():
                calls.append("arrival_fail")
                raise engine.EngineError("simulated drop")
            first.arrival = fail_arrival
            with self.assertRaises(engine.EngineError):
                first.run(["order", "arrival"], progress=lambda p, s, d="": events.append((s, d)),
                          cache=engine.ModuleCache(cache_file, "2026-12-23"))
            self.assertTrue(cache_file.is_file())
            self.assertEqual(calls, ["order", "arrival_fail"])

            # Second run resumes: order is reused from cache without re-running.
            calls.clear()
            events.clear()
            second = CountingCollector(DummyUnitReader(), "2026-12-23")
            result = second.run(["order", "arrival"], progress=lambda p, s, d="": events.append((s, d)),
                                cache=engine.ModuleCache(cache_file, "2026-12-23"))
            self.assertEqual(calls, ["arrival"])
            self.assertEqual(len(result["docs"]["order"]), 1)
            self.assertEqual(len(result["docs"]["arrival"]), 1)
            self.assertTrue(any("已复用缓存分组" in s for s, _ in events))

            # Discard clears the cache so both modules run again.
            calls.clear()
            third = CountingCollector(DummyUnitReader(), "2026-12-23")
            third.run(["order", "arrival"], cache=engine.ModuleCache(cache_file, "2026-12-23", discard=True))
            self.assertEqual(calls, ["order", "arrival"])

    def test_duplicate_dictionary_gs_reports_exact_row_numbers(self):
        dup_dict = copy.deepcopy(DICT_ROWS)
        dup_dict.append(["GS-ORANGE", "重复橙子行", "鲜橙", "果蔬饮", "袋", "袋/个", "", "正常", ""])
        with self.assertRaises(engine.EngineError) as ctx:
            engine.parse_dictionary(dup_dict)
        msg = str(ctx.exception)
        self.assertIn("GS-ORANGE", msg)
        self.assertIn("第3行", msg)
        self.assertIn("第8行", msg)

    def fruit_group(self):
        fixture = collected_fixture()
        docs = fixture["docs"]
        raw = next(r for r in docs["inventory"] if r["gs"] == "GS-LEMON")
        raw.update(goodsName="香水柠檬", goodsId="mock-fruit")
        docs["inventory"] = [
            dict(raw, gs="GS-LEMON-B", specName="测试乙香水柠檬800g/袋*15袋/箱",
                 realCheckStock=None, realCheckPurchaseStock=2),
            raw,
        ]
        docs["prepared"] = [docs["prepared"][1]]
        return fixture

    def test_split_washed_stock_shared_across_same_goods_id(self):
        docs = self.fruit_group()["docs"]
        dictionary = engine.sku_bootstrap.build_bootstrap_plan(DICT_ROWS, set(), docs)["merged_dictionary"]
        for raw in (docs["inventory"], docs["inventory"][::-1]):
            inv = engine.normalize_inventory("2026-12-23", dictionary, LOW_ROWS, raw, docs["prepared"],
                                             isolate_conflicts=False)
            self.assertEqual(inv["mapping_conflicts"], [])
            state, = inv["wash_stock"]
            self.assertEqual((state["unwashed"], state["ready"], state["total"]), ("2袋 + 5个", "2个", "2袋 + 7个"))
            self.assertEqual(state["ledger_gs"], "GS-LEMON")
            by_gs = {r[2]: r[4:6] for r in inv["rows"]}
            self.assertEqual(by_gs, {"GS-LEMON": ["5个+清洗2个", 7.0], "GS-LEMON-B": ["2袋", None]})

    def test_shared_wash_rejects_other_groups_and_bad_batches(self):
        docs = self.fruit_group()["docs"]
        dictionary = engine.sku_bootstrap.build_bootstrap_plan(DICT_ROWS, set(), docs)["merged_dictionary"]
        def run():
            return engine.normalize_inventory("2026-12-23", dictionary, LOW_ROWS, docs["inventory"], docs["prepared"])
        docs["inventory"][0]["goodsId"] = "other"
        self.assertEqual(run()["prepared_isolated"], 1)
        docs["inventory"][0]["goodsId"] = "mock-fruit"
        prep = docs["prepared"][0]
        prep["batches"] = [dict(batchNo="repeated",realCheckStock=1)]*2
        with self.assertRaisesRegex(engine.EngineError, "批次重复"):
            run()
        prep.update(batches=[],realCheckStock=0)
        self.assertEqual(run()["wash_stock"][0]["total"], "2袋 + 5个")
        prep.update(unit="袋")
        with self.assertRaisesRegex(engine.EngineError, "单位异常"):
            run()

    def test_fruit_shared_wash_bootstrap_and_idempotent_replay(self):
        fake = FakeSheets(dictionary=copy.deepcopy(DICT_ROWS))
        def refresh(_):
            fake.refresh_snapshots()
        with tempfile.TemporaryDirectory() as tmp, patch.object(
            engine.LeapCollector, "run", return_value=self.fruit_group()
        ):
            for apply, expected in ((False,2),(True,2),(True,0)):
                args = pipeline_args(tmp, apply=apply)
                args.auto_bootstrap = True
                args.modules = "inventory"
                result = engine.run_pipeline(args, reader_factory=lambda _: DummyReader(),
                    gsheets_factory=lambda _: fake, snapshot_refresher=refresh, progress=lambda *a: None)
                self.assertNotIn("error", result)
                self.assertEqual(result["committed"], apply)
                self.assertEqual(result["changes"]["planned"], expected)
                self.assertEqual(result["wash_stock"][0]["total"], "2袋 + 7个")
                self.assertEqual(result["mapping_conflicts"], [])
                self.assertEqual(sum(row[0]=="GS-LEMON-B" for row in fake.dictionary), int(apply))
                self.assertEqual(fake.dictionary[:len(DICT_ROWS)], DICT_ROWS)

    def test_ambiguous_prep_mapping_details_strict_and_isolated_modes(self):
        dict_rows = copy.deepcopy(DICT_ROWS)
        dict_rows.append(["GS-ORANGE-ALT", "测试鲜橙二号1.5kg/袋", "鲜橙B", "果蔬饮", "袋", "袋/个", "", "正常", ""])
        docs = combined_docs()
        docs["inventory"].append({
            "document": "PD-1", "gs": "GS-ORANGE-ALT",
            "specName": "测试鲜橙二号1.5kg/袋",
            "realCheckStock": 3, "shopCheckUnitName": "个",
            "purchaseUnitName": "袋", "realCheckPurchaseStock": None,
        })

        # Strict mode raises EngineError with full structured candidate details.
        with self.assertRaises(engine.EngineError) as ctx:
            engine.normalize_inventory(
                "2026-12-23", dict_rows, LOW_ROWS, docs["inventory"], docs["prepared"],
                isolate_conflicts=False,
            )
        err_text = str(ctx.exception)
        self.assertIn("清洗预处理对应多个主 SKU", err_text)
        self.assertIn("清洗键=鲜橙", err_text)
        self.assertIn("GS-ORANGE(第3行/鲜橙)", err_text)
        self.assertIn("GS-ORANGE-ALT(第8行/鲜橙B)", err_text)

        # Isolated mode skips ONLY the ambiguous prep row; exact-GS inventory & other modules proceed untouched.
        reconciled = engine.reconcile("2026-12-23", dict_rows, LOW_ROWS, docs, isolate_conflicts=True)
        conflicts = reconciled["mapping_conflicts"]
        self.assertEqual(len(conflicts), 1)
        conflict_issues = [item for item in reconciled["issues"] if "清洗预处理对应多个主 SKU" in item]
        self.assertEqual(len(conflict_issues), 1)
        c = conflicts[0]
        self.assertEqual(c["kind"], "ambiguous_sku_mapping")
        self.assertEqual(c["label"], "多主映射冲突")
        self.assertEqual(c["module"], "inventory")
        self.assertEqual(c["clean_key"], "鲜橙")
        self.assertEqual(c["document"], "PD-1")
        self.assertEqual(c["material_code"], "PFM-X1")
        self.assertEqual(c["action"], "isolated_skip")
        self.assertEqual(
            [(cand["gs"], cand["row_num"], cand["short_name"], cand["source"]) for cand in c["candidates"]],
            [
                ("GS-ORANGE", 3, "鲜橙", "dictionary"),
                ("GS-ORANGE-ALT", 8, "鲜橙B", "dictionary"),
            ],
        )
        inv_by_gs = {row[2]: row for row in reconciled["rows"]["inventory"]}
        # Ambiguous orange prep (+2) was NOT guessed onto either candidate.
        self.assertEqual(inv_by_gs["GS-ORANGE"][4:6], ["8个", 8.0])
        self.assertEqual(inv_by_gs["GS-ORANGE-ALT"][4:6], ["3个", 3.0])
        # Unambiguous lemon prep (+2) still merged normally.
        self.assertEqual(inv_by_gs["GS-LEMON"][4:6], ["5个+清洗2个", 7.0])
        self.assertEqual(reconciled["counts"]["inventory"]["prepared_merged"], 1)
        self.assertEqual(reconciled["counts"]["inventory"]["prepared_isolated"], 1)
        self.assertEqual(reconciled["counts"]["inventory"]["mapping_conflicts"], 1)
        # Other modules reconciled normally.
        self.assertEqual(len(reconciled["rows"]["order"]), 4)
        self.assertEqual(len(reconciled["rows"]["arrival"]), 3)

    def test_exact_gs_prep_code_wins_over_alias_collision(self):
        dict_rows = copy.deepcopy(DICT_ROWS)
        dict_rows.append(["GS-ORANGE-ALT", "测试鲜橙二号1.5kg/袋", "鲜橙", "果蔬饮", "袋", "袋/个", "", "正常", ""])
        inv_rows = [
            {
                "document": "PD-1", "gs": "GS-ORANGE",
                "specName": "测试鲜橙1.5kg/袋*12袋/筐",
                "realCheckStock": 8, "shopCheckUnitName": "个",
                "purchaseUnitName": "袋", "realCheckPurchaseStock": None,
            },
            {
                "document": "PD-1", "gs": "GS-ORANGE-ALT",
                "specName": "测试鲜橙二号1.5kg/袋",
                "realCheckStock": 3, "shopCheckUnitName": "个",
                "purchaseUnitName": "袋", "realCheckPurchaseStock": None,
            },
        ]
        # Explicit main_gs locks directly to GS-ORANGE despite colliding short_name and fruit keyword.
        prep_main = [{
            "document": "PD-1", "materialCode": "PFM-EX1", "main_gs": "GS-ORANGE",
            "materialName": "【鲜橙-清洗】预处理", "realCheckStock": 2, "unit": "个",
            "batches": [{"realCheckStock": 2}],
        }]
        res1 = engine.normalize_inventory("2026-12-23", dict_rows, LOW_ROWS, inv_rows, prep_main)
        self.assertEqual(res1["mapping_conflicts"], [])
        self.assertEqual(res1["prepared_merged"], 1)
        by_gs = {r[2]: r for r in res1["rows"]}
        self.assertEqual(by_gs["GS-ORANGE"][4:6], ["8个+清洗2个", 10.0])
        self.assertEqual(by_gs["GS-ORANGE-ALT"][4:6], ["3个", 3.0])

        # GS-prefixed materialCode also locks directly to the exact SKU.
        prep_mc = [{
            "document": "PD-1", "materialCode": "GS-ORANGE-ALT",
            "materialName": "【鲜橙-清洗】预处理", "realCheckStock": 1, "unit": "个",
            "batches": [{"realCheckStock": 1}],
        }]
        res2 = engine.normalize_inventory("2026-12-23", dict_rows, LOW_ROWS, inv_rows, prep_mc)
        self.assertEqual(res2["mapping_conflicts"], [])
        self.assertEqual(res2["prepared_merged"], 1)
        by_gs2 = {r[2]: r for r in res2["rows"]}
        self.assertEqual(by_gs2["GS-ORANGE"][4:6], ["8个", 8.0])
        self.assertEqual(by_gs2["GS-ORANGE-ALT"][4:6], ["3个+清洗1个", 4.0])

    def test_pipeline_conflict_dry_run_fail_closed_apply_and_skip_with_auto_bootstrap(self):
        fake = FakeSheets(dictionary=copy.deepcopy(DICT_ROWS))
        # Add an auto-bootstrapped fresh orange SKU colliding with existing GS-ORANGE (row 3).
        fixture = collected_fixture()
        fixture["docs"]["inventory"] = [
            row for row in fixture["docs"]["inventory"] if row.get("gs") != "GS-NEW1"
        ]
        fixture["docs"]["inventory"].append({
            "document": "PD-1", "gs": "GS-NEW-ORANGE",
            "specName": "测试鲜橙礼袋装1kg/袋",
            "realCheckStock": 4, "shopCheckUnitName": "个",
            "purchaseUnitName": "袋", "realCheckPurchaseStock": None,
        })
        orig_dict = copy.deepcopy(fake.dictionary)

        def refresher(_ctx):
            fake.refresh_snapshots()
            return {}

        with tempfile.TemporaryDirectory() as tmp, patch.object(
            engine.LeapCollector, "run", return_value=fixture
        ):
            # 1) Dry-run isolates conflict cleanly and labels auto_bootstrap candidate accurately.
            dry_args = pipeline_args(tmp, apply=False)
            dry_args.auto_bootstrap = True
            dry = engine.run_pipeline(
                dry_args, reader_factory=lambda url: DummyReader(),
                gsheets_factory=lambda binary: fake, snapshot_refresher=refresher,
            )
            self.assertNotIn("error", dry)
            self.assertEqual(len(dry["mapping_conflicts"]), 1)
            conflict = dry["mapping_conflicts"][0]
            cands = {c["gs"]: c for c in conflict["candidates"]}
            self.assertEqual(cands["GS-ORANGE"]["row_num"], 3)
            self.assertEqual(cands["GS-ORANGE"]["source"], "dictionary")
            self.assertIsNone(cands["GS-NEW-ORANGE"]["row_num"])
            self.assertEqual(cands["GS-NEW-ORANGE"]["source"], "auto_bootstrap")
            self.assertEqual(fake.dictionary, orig_dict)

            # 2) Apply without skip flag fails closed, emits structured conflicts, and writes nothing.
            apply_args = pipeline_args(tmp, apply=True)
            apply_args.auto_bootstrap = True
            blocked = engine.run_pipeline(
                apply_args, reader_factory=lambda url: DummyReader(),
                gsheets_factory=lambda binary: fake, snapshot_refresher=refresher,
            )
            self.assertIn("多主映射冲突", blocked["error"])
            self.assertFalse(blocked["committed"])
            self.assertEqual(len(blocked["mapping_conflicts"]), 1)
            self.assertEqual(len(fake.write_calls), 0)
            self.assertEqual(fake.dictionary, orig_dict)

            # 3) Apply with explicit conflict key skips ONLY the conflict item, does NOT append colliding auto SKU,
            #    preserves existing 01_SKU字典 rows untouched, and commits remaining valid rows + refreshes 99/97.
            skip_args = pipeline_args(tmp, apply=True)
            skip_args.auto_bootstrap = True
            skip_args.skip_conflict_key = [conflict["conflict_key"]]
            applied = engine.run_pipeline(
                skip_args, reader_factory=lambda url: DummyReader(),
                gsheets_factory=lambda binary: fake, snapshot_refresher=refresher,
            )
            self.assertNotIn("error", applied)
            self.assertTrue(applied["committed"])
            self.assertTrue(applied["conflicts_skipped"])
            self.assertIn("GS-NEW-ORANGE", applied["auto_bootstrap"]["skipped_due_to_conflict"])
            self.assertTrue(applied["snapshot_refresh"]["verified"])
            self.assertEqual(fake.dictionary[:len(orig_dict)], orig_dict)
            self.assertFalse(any(r and r[0] == "GS-NEW-ORANGE" for r in fake.dictionary))


class GSheetsClientReadTests(unittest.TestCase):
    def _proc(self, stdout="", stderr="", returncode=0):
        return SimpleNamespace(stdout=stdout, stderr=stderr, returncode=returncode)

    def test_valid_empty_range_responses_return_empty_list(self):
        client = engine.GSheetsClient("mock-gsheets.exe")
        payloads = [
            '{"range": "\'_hermes_lock\'!A1", "majorDimension": "ROWS"}',
            '{"range": "\'_hermes_lock\'!A1", "values": null}',
            '{"values": null}',
            "{}",
            "[]",
            "null",
        ]
        for raw in payloads:
            with self.subTest(raw=raw), patch.object(
                engine.subprocess, "run", return_value=self._proc(stdout=raw)
            ):
                self.assertEqual(client.read("demo_sheet", "'_hermes_lock'!A1"), [])

    def test_invalid_or_error_responses_fail_closed_with_sanitized_summary(self):
        client = engine.GSheetsClient("mock-gsheets.exe")
        secret_email = "ops@example.com"
        secret_token = "ya29.secret_tok_value"
        secret_id = "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcd"
        secret_path = r"C:\Users\secret\file.json"

        with patch.object(engine.subprocess, "run", return_value=self._proc(stdout="")):
            with self.assertRaises(engine.EngineError) as ctx:
                client.read("demo_sheet", "'_hermes_lock'!A1")
        self.assertIn("gsheets 读取返回格式异常", str(ctx.exception))
        self.assertIn("范围=_hermes_lock!A1", str(ctx.exception))
        self.assertIn("原因=空响应", str(ctx.exception))

        noisy = f"<html>{secret_email} {secret_token} {secret_id} {secret_path}</html>"
        with patch.object(engine.subprocess, "run", return_value=self._proc(stdout=noisy)):
            with self.assertRaises(engine.EngineError) as ctx:
                client.read("demo_sheet", "'_hermes_lock'!A1")
        msg = str(ctx.exception)
        self.assertIn("范围=_hermes_lock!A1", msg)
        self.assertIn("原因=非合法 JSON", msg)
        for secret in (secret_email, secret_token, secret_id, secret_path):
            self.assertNotIn(secret, msg)

        for bad_json in ('{"error": "forbidden"}', '{"message": "bad"}', '{"values": "oops"}', '["not-a-row"]'):
            with self.subTest(bad_json=bad_json), patch.object(
                engine.subprocess, "run", return_value=self._proc(stdout=bad_json)
            ):
                with self.assertRaises(engine.EngineError):
                    client.read("demo_sheet", "'_hermes_lock'!A1")

        stderr_msg = f"rate limit {secret_token} {secret_email} {secret_id} {secret_path}"
        with patch.object(engine.subprocess, "run", return_value=self._proc(stderr=stderr_msg, returncode=1)):
            with self.assertRaises(engine.EngineError) as ctx:
                client.read("demo_sheet", "'_hermes_lock'!A1")
        err_msg = str(ctx.exception)
        self.assertIn("退出码 1", err_msg)
        self.assertIn("读取 _hermes_lock!A1", err_msg)
        self.assertIn("rate limit", err_msg)
        for secret in (secret_token, secret_email, secret_id, secret_path):
            self.assertNotIn(secret, err_msg)

    def test_apply_mode_pre_write_lock_read_chain(self):
        fake = FakeSheets(dictionary=copy.deepcopy(DICT_ROWS))
        lock_reads = {"calls": 0}
        sid = "fixture_inventory_sheet"

        def fake_run(argv, **_kwargs):
            cmd = argv[1:3]
            if cmd == ["readonly", "info"]:
                return self._proc(stdout=json.dumps(fake.info(sid), ensure_ascii=False))
            if cmd == ["readonly", "read"]:
                cell_range = argv[4]
                if cell_range == "'_hermes_lock'!A1":
                    lock_reads["calls"] += 1
                    if not fake.lock_cell:
                        return self._proc(stdout='{"range": "\'_hermes_lock\'!A1", "majorDimension": "ROWS", "values": null}')
                    return self._proc(stdout=json.dumps({"values": [[fake.lock_cell]]}, ensure_ascii=False))
                rows = fake.read(sid, cell_range)
                return self._proc(stdout=json.dumps({"values": rows}, ensure_ascii=False))
            if cmd == ["mutate", "raw-batch"]:
                batch_file = Path(argv[argv.index("--file") + 1])
                payload = json.loads(batch_file.read_text(encoding="utf-8"))
                fake.batch_update(sid, payload.get("requests", []))
                return self._proc(stdout="{}")
            raise AssertionError(f"Unexpected gsheets call: {argv}")

        def refresher(_ctx):
            fake.refresh_snapshots()
            return {}

        with tempfile.TemporaryDirectory() as tmp, patch.object(
            engine.LeapCollector, "run", return_value=collected_fixture()
        ), patch.object(
            engine.desktop, "locate_binary", return_value="mock-gsheets.exe"
        ), patch.object(engine.subprocess, "run", side_effect=fake_run):
            res = engine.run_pipeline(
                pipeline_args(tmp, apply=True),
                reader_factory=lambda _url: DummyReader(),
                snapshot_refresher=refresher,
            )
        self.assertNotIn("error", res)
        self.assertTrue(res["committed"])
        self.assertGreaterEqual(lock_reads["calls"], 3)
        self.assertEqual(fake.lock_cell, "")

        # Corrupted non-JSON on _hermes_lock!A1 must fail closed before any business write.
        fake2 = FakeSheets(dictionary=copy.deepcopy(DICT_ROWS))
        written_business = []

        def fake_run_corrupt(argv, **_kwargs):
            cmd = argv[1:3]
            if cmd == ["readonly", "info"]:
                return self._proc(stdout=json.dumps(fake2.info(sid), ensure_ascii=False))
            if cmd == ["readonly", "read"]:
                cell_range = argv[4]
                if cell_range == "'_hermes_lock'!A1":
                    return self._proc(stdout="<html>bad gateway</html>")
                return self._proc(stdout=json.dumps({"values": fake2.read(sid, cell_range)}, ensure_ascii=False))
            if cmd == ["mutate", "raw-batch"]:
                written_business.append(argv)
                return self._proc(stdout="{}")
            raise AssertionError(f"Unexpected gsheets call: {argv}")

        with tempfile.TemporaryDirectory() as tmp, patch.object(
            engine.LeapCollector, "run", return_value=collected_fixture()
        ), patch.object(
            engine.desktop, "locate_binary", return_value="mock-gsheets.exe"
        ), patch.object(engine.subprocess, "run", side_effect=fake_run_corrupt):
            res2 = engine.run_pipeline(
                pipeline_args(tmp, apply=True),
                reader_factory=lambda _url: DummyReader(),
                snapshot_refresher=refresher,
            )
        self.assertIn("范围=_hermes_lock!A1", res2["error"])
        self.assertFalse(res2["committed"])
        self.assertEqual(written_business, [])


class SnapshotVerificationUnifiedTests(unittest.TestCase):
    def _tabular_99(self, ts, row_count=188, header="SKU编码", prefix="SKU"):
        rows = [["META", "示范门店", "2026-12-26", ts, 0, row_count], [header, "名称", "结余"]]
        for i in range(1, row_count + 1):
            rows.append([f"{prefix}-{i:03d}", f"演示物料{i}", i])
        return rows

    def _chunked_97(self, ts, blocks=3):
        parts = [f'{{"b":{i}}}' for i in range(1, blocks + 1)]
        total_len = sum(len(p) for p in parts)
        rows = [["META", "示范门店", "2026-12-26", ts, blocks, total_len]]
        rows.extend([[i, part] for i, part in enumerate(parts, 1)])
        return rows

    def test_tabular_99_non_gs_header_and_chunked_97_dual_advance(self):
        fake = FakeSheets(dictionary=copy.deepcopy(DICT_ROWS))
        fake.snapshots["99_看板快照"] = self._tabular_99("2026-12-26T15:18:35", row_count=188)
        fake.snapshots["97_消耗异动快照"] = self._chunked_97("2026-12-26T15:18:42", blocks=3)

        def refresher(_ctx):
            fake.snapshots["99_看板快照"] = self._tabular_99("2026-12-26T15:19:22", row_count=188)
            fake.snapshots["97_消耗异动快照"] = self._chunked_97("2026-12-26T15:19:29", blocks=3)
            return {}

        with tempfile.TemporaryDirectory() as tmp, patch.object(
            engine.LeapCollector, "run", return_value=collected_fixture()
        ):
            res = engine.run_pipeline(
                pipeline_args(tmp, apply=True),
                reader_factory=lambda _url: DummyReader(),
                gsheets_factory=lambda _bin: fake,
                snapshot_refresher=refresher,
                sleep=lambda _s: None,
            )
        self.assertNotIn("error", res)
        self.assertTrue(res["committed"])
        self.assertTrue(res["snapshot_refresh"]["verified"])
        self.assertEqual(res["snapshot_99"]["rows"], 188)
        self.assertEqual(res["snapshot_97"]["rows"], 3)

    def test_single_stale_snapshot_fails_closed_with_sanitized_diagnostics(self):
        fake = FakeSheets(dictionary=copy.deepcopy(DICT_ROWS))
        fake.snapshots["99_看板快照"] = self._tabular_99("2026-12-26T15:18:35", row_count=188)
        fake.snapshots["97_消耗异动快照"] = self._chunked_97("2026-12-26T15:18:42", blocks=3)

        def refresher(_ctx):
            fake.snapshots["99_看板快照"] = self._tabular_99("2026-12-26T15:19:22", row_count=188)
            # 97 stays stale
            return {}

        with tempfile.TemporaryDirectory() as tmp, patch.object(
            engine.LeapCollector, "run", return_value=collected_fixture()
        ):
            res = engine.run_pipeline(
                pipeline_args(tmp, apply=True),
                reader_factory=lambda _url: DummyReader(),
                gsheets_factory=lambda _bin: fake,
                snapshot_refresher=refresher,
                sleep=lambda _s: None,
                snapshot_verify_attempts=2,
                snapshot_verify_delay=0,
            )
        self.assertTrue(res["committed"])
        self.assertFalse(res["snapshot_refresh"]["verified"])
        err = res["error"]
        self.assertIn("99_看板快照: 2026-12-26T15:18:35→2026-12-26T15:19:22 (rows=188→188, 已推进)", err)
        self.assertIn("97_消耗异动快照: 2026-12-26T15:18:42→2026-12-26T15:18:42 (blocks=3→3, 时间未推进)", err)
        self.assertNotIn("示范门店", err)
        self.assertNotIn("测试门店", err)
        self.assertNotIn("fixture_inventory_sheet", err)

    def test_metadata_mismatch_and_missing_timestamp_fail_closed(self):
        bad_rows = self._tabular_99("2026-12-26T15:19:22", row_count=5)[:-1]
        parsed = engine.parse_snapshot_metadata(bad_rows, trend=False)
        self.assertEqual(parsed["status"], "unavailable")
        self.assertIn("META=5", parsed["reason"])

        missing_ts = self._tabular_99("", row_count=2)
        parsed_ts = engine.parse_snapshot_metadata(missing_ts, trend=False)
        self.assertEqual(parsed_ts["status"], "unavailable")
        self.assertIn("时间戳缺失", parsed_ts["reason"])

    def test_bounded_retry_succeeds_after_transient_delay(self):
        fake = FakeSheets(dictionary=copy.deepcopy(DICT_ROWS))
        fake.snapshots["99_看板快照"] = self._tabular_99("2026-12-26T15:18:35", row_count=4)
        fake.snapshots["97_消耗异动快照"] = self._chunked_97("2026-12-26T15:18:42", blocks=2)
        read_97_after = {"n": 0}
        orig_read = fake.read

        def delayed_read(sid, cell_range, render="FORMATTED_VALUE"):
            if "'97_消耗异动快照'" in cell_range and fake.write_calls:
                read_97_after["n"] += 1
                if read_97_after["n"] < 3:
                    return self._chunked_97("2026-12-26T15:18:42", blocks=2)
                return self._chunked_97("2026-12-26T15:19:29", blocks=2)
            return orig_read(sid, cell_range, render)

        def refresher(_ctx):
            fake.snapshots["99_看板快照"] = self._tabular_99("2026-12-26T15:19:22", row_count=4)
            return {}

        slept = []
        with tempfile.TemporaryDirectory() as tmp, patch.object(
            engine.LeapCollector, "run", return_value=collected_fixture()
        ), patch.object(fake, "read", side_effect=delayed_read):
            res = engine.run_pipeline(
                pipeline_args(tmp, apply=True),
                reader_factory=lambda _url: DummyReader(),
                gsheets_factory=lambda _bin: fake,
                snapshot_refresher=refresher,
                sleep=lambda s: slept.append(s),
                snapshot_verify_attempts=4,
                snapshot_verify_delay=0.25,
            )
        self.assertNotIn("error", res)
        self.assertTrue(res["snapshot_refresh"]["verified"])
        self.assertEqual(read_97_after["n"], 3)
        self.assertEqual(len(slept), 2)


if __name__ == "__main__":
    unittest.main()
