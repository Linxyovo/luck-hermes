import copy
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from engine import loss_status_reader as reader


def write_text(path, text):
    Path(path).write_text(text, encoding="utf-8-sig")


def write_json(path, value):
    Path(path).write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding="utf-8-sig")


def write_csv(path, header, rows):
    lines = [",".join('"' + str(cell) + '"' for cell in header)]
    lines.extend(",".join('"' + str(cell) + '"' for cell in row) for row in rows)
    write_text(path, "\n".join(lines) + "\n")


def make_slice_file(folder, name, dates, store="测试门店"):
    write_json(
        folder / name,
        {"门店": store, "上下市状态": ["新品", "常规品"], "日期": dates, "卡片": ["测试卡片\n1.00%\n周同比\n-"]},
    )


def make_complete_dir(root, run_date="2026-12-24", settled="2026-12-23", folder_name=None):
    folder = Path(root) / (folder_name or ("yinzhou_" + run_date.replace("-", "")))
    folder.mkdir(parents=True, exist_ok=True)
    month_start = settled[:8] + "01"
    next_day = reader.date.fromisoformat(settled)
    import datetime
    run_day = (next_day + datetime.timedelta(days=1)).isoformat()
    make_slice_file(folder, "A.json", [month_start, settled])
    make_slice_file(folder, "B.json", [settled, settled])
    make_slice_file(folder, "C.json", [month_start, run_day])
    day_suffix = settled[-2:]
    write_csv(folder / f"商品{day_suffix}.csv", ["商品名称", "停售原因"], [["测试商品A", "物料用尽"], ["测试商品B", "物料用尽"]])
    write_csv(folder / f"货物{day_suffix}.csv", ["货物名称", "停售原因", "平均停售时长"], [["测试货物A", "物料用尽", "10"], ["测试货物B", "物料用尽", "20"], ["测试货物C", "物料用尽", "30"]])
    write_json(
        folder / "损耗指标.json",
        {
            "门店": "测试门店",
            "day": {"日期": [settled, settled], "卡片": ["原料损耗率（剔除去冰少冰）\n1.25%\n周同比\n-"]},
            "month": {"日期": [month_start, settled], "卡片": ["原料损耗率（剔除去冰少冰）\n8.50%\n周同比\n-"]},
        },
    )
    write_csv(folder / f"损耗单日明细{day_suffix}.csv", ["物料", "损耗率"], [["物料A", "1"], ["物料B", "2"], ["物料C", "3"], ["物料D", "4"]])
    write_csv(folder / f"损耗明细01-{day_suffix}.csv", ["物料", "损耗率"], [[f"物料{i}", str(i)] for i in range(1, 8)])
    return folder


def snapshot_rows(timestamp, include_header=False, latest=None):
    last = {"date": "2026-12-23"}
    if latest:
        last.update(latest)
    payload = {
        "meta": {"latest_date": "2026-12-23"},
        "daily_series": [{"date": "2026-12-01"}, {"date": "2026-12-15"}, last],
    }
    raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    chunks = [raw[i:i + 37] for i in range(0, len(raw), 37)]
    meta = ["META", "测试门店", "2026-12-23", timestamp, len(chunks), len(raw)]
    rows = [meta]
    if include_header:
        rows.append(["序号", "分块"])
    rows.extend([[i, chunk] for i, chunk in enumerate(chunks, 1)])
    return rows


class StatusBlocks(unittest.TestCase):
    def test_missing_ledger_day_is_not_an_auth_failure_or_snapshot_success(self):
        with tempfile.TemporaryDirectory() as tmp:
            make_complete_dir(tmp)
            old = [['业务日期'], ['2026-12-22']]
            current = snapshot_rows('2026-12-23T18:10:00',latest={'day_sku_rate':0})
            with patch.object(reader, '_locate_gsheets', return_value='mock'), \
                 patch.object(reader, '_run_readonly_read', side_effect=[old,current]):
                result = reader.inspect_status(tmp,loss_sheet_id='mock',check_cloud=True)
            self.assertEqual(result['snapshot_99']['status'],'ok')
            self.assertEqual(result['cloud_ledger']['status'],'unavailable')
            self.assertEqual(result['cloud_ledger']['reason'],'云端台账未找到对应结算日')

    def test_complete_directory_green_and_latest_selection(self):
        with tempfile.TemporaryDirectory() as tmp:
            older = make_complete_dir(tmp, run_date="2026-12-23", settled="2026-12-22")
            (older / "损耗指标.json").write_text("not-json", encoding="utf-8")
            latest = make_complete_dir(tmp, run_date="2026-12-24", settled="2026-12-23")
            result = reader.inspect_status(tmp)
            self.assertEqual(set(result), {"stop_sale", "material_loss", "cloud_ledger", "snapshot_99", "daily_avg_cups"})
            self.assertEqual(result["stop_sale"]["status"], "ok")
            self.assertEqual(result["stop_sale"]["slices"], {"A": True, "B": True, "C": True})
            self.assertEqual(result["stop_sale"]["item_rows"], 2)
            self.assertEqual(result["stop_sale"]["goods_rows"], 3)
            self.assertEqual(result["stop_sale"]["missing_files"], [])
            self.assertEqual(result["material_loss"]["status"], "ok")
            self.assertEqual(result["material_loss"]["settled_date"], "2026-12-23")
            self.assertEqual(result["material_loss"]["daily_rows"], 4)
            self.assertEqual(result["material_loss"]["mtd_rows"], 7)
            self.assertEqual(result["material_loss"]["missing_files"], [])
            self.assertEqual(result["cloud_ledger"]["status"], "unavailable")
            self.assertIsNone(result["cloud_ledger"]["daily_loss_rate"])
            self.assertEqual(result["snapshot_99"]["status"], "unavailable")
            # --date pins the older directory instead of the latest one.
            pinned = reader.inspect_status(tmp, target_date="2026-12-23")
            self.assertEqual(pinned["material_loss"]["status"], "error")
            self.assertEqual(pinned["stop_sale"]["status"], "pending")
            self.assertEqual(pinned["material_loss"]["settled_date"], "2026-12-22")
            # Directly pointing at the dated directory also works.
            direct = reader.inspect_status(str(latest))
            self.assertEqual(direct["stop_sale"]["status"], "ok")
            self.assertEqual(direct["material_loss"]["status"], "ok")

    def test_missing_b_slice_and_detail_csv_report_filenames(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = make_complete_dir(tmp)
            (folder / "B.json").unlink()
            result = reader.inspect_status(tmp)
            stop = result["stop_sale"]
            self.assertEqual(stop["status"], "missing")
            self.assertFalse(stop["slices"]["B"])
            self.assertTrue(stop["slices"]["A"] and stop["slices"]["C"])
            self.assertIn("B.json", stop["missing_files"])
            self.assertEqual(stop["item_rows"], 2)
            self.assertEqual(stop["goods_rows"], 3)
            self.assertEqual(result["material_loss"]["status"], "ok")

        with tempfile.TemporaryDirectory() as tmp:
            folder = make_complete_dir(tmp)
            (folder / "货物23.csv").unlink()
            result = reader.inspect_status(tmp)
            self.assertEqual(result["stop_sale"]["status"], "missing")
            self.assertIn("货物23.csv", result["stop_sale"]["missing_files"])
            self.assertEqual(result["stop_sale"]["goods_rows"], 0)

        with tempfile.TemporaryDirectory() as tmp:
            folder = make_complete_dir(tmp)
            (folder / "商品23.csv").unlink()
            result = reader.inspect_status(tmp)
            self.assertEqual(result["stop_sale"]["status"], "missing")
            self.assertIn("商品23.csv", result["stop_sale"]["missing_files"])

        with tempfile.TemporaryDirectory() as tmp:
            folder = make_complete_dir(tmp)
            (folder / "损耗单日明细23.csv").unlink()
            result = reader.inspect_status(tmp)
            self.assertEqual(result["stop_sale"]["status"], "ok")
            self.assertEqual(result["material_loss"]["status"], "missing")
            self.assertIn("损耗单日明细23.csv", result["material_loss"]["missing_files"])
            self.assertEqual(result["material_loss"]["daily_rows"], 0)
            self.assertEqual(result["material_loss"]["mtd_rows"], 7)

        with tempfile.TemporaryDirectory() as tmp:
            folder = make_complete_dir(tmp)
            (folder / "损耗明细01-23.csv").unlink()
            result = reader.inspect_status(tmp)
            self.assertEqual(result["material_loss"]["status"], "missing")
            self.assertIn("损耗明细01-23.csv", result["material_loss"]["missing_files"])

    def test_exit_10_and_explicit_unbilled_marker_are_amber(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = make_complete_dir(tmp)
            (folder / "损耗指标.json").unlink()
            (folder / "损耗单日明细23.csv").unlink()
            (folder / "损耗明细01-23.csv").unlink()
            result = reader.inspect_status(tmp, last_exit_code=10)
            material = result["material_loss"]
            self.assertEqual(material["status"], "unbilled_skip")
            self.assertIn("未出账", material["label"])
            self.assertEqual(material["settled_date"], "2026-12-23")
            self.assertEqual(material["daily_rows"], 0)
            self.assertEqual(material["mtd_rows"], 0)
            self.assertIn("损耗指标.json", material["missing_files"])
            self.assertEqual(result["stop_sale"]["status"], "ok")

        with tempfile.TemporaryDirectory() as tmp:
            folder = make_complete_dir(tmp)
            write_text(folder / "状态.txt", "昨日尚未出账，暂缓同步")
            result = reader.inspect_status(tmp)
            self.assertEqual(result["material_loss"]["status"], "unbilled_skip")
            self.assertIn("未出账", result["material_loss"]["label"])

        with tempfile.TemporaryDirectory() as tmp:
            folder = make_complete_dir(tmp)
            write_json(folder / "损耗指标.json", {"status": "unbilled", "reason": "not settled"})
            result = reader.inspect_status(tmp)
            self.assertEqual(result["material_loss"]["status"], "unbilled_skip")

    def test_malformed_loss_meta_reports_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = make_complete_dir(tmp)
            write_json(folder / "损耗指标.json", {"day": {"日期": ["bad"]}, "month": {}})
            result = reader.inspect_status(tmp)
            self.assertEqual(result["material_loss"]["status"], "error")
            self.assertEqual(result["material_loss"]["missing_files"], [])


class CloudBlocks(unittest.TestCase):
    def test_cloud_ledger_and_snapshot_99_ok(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = make_complete_dir(tmp)
            fake_bin = Path(tmp) / "gsheets-fixture.exe"
            fake_bin.write_bytes(b"fixture-only")
            ledger_rows = [
                ["业务日期", "星期", "月份", "剔去冰MTD损耗率(%)", "含去冰MTD损耗率(%)", "去冰少冰损耗(%)", "拟合上限(%)", "距上限安全垫(%)", "单日剔去冰损耗率(%)", "单日含去冰损耗率(%)", "SKU停售率_MTD(%)", "SKU停售率_单日(%)", "SPU停售率_MTD(%)", "SPU停售率_单日(%)"],
                ["2026-12-22", "周二", "2026-12", "8.00", "8.10", "0.10", "10.53", "2.53", "1.10", "1.20", "1.90", "2.20", "6.00", "7.00"],
                ["2026-12-23", "周三", "2026-12", "8.50", "8.60", "0.10", "10.53", "2.03", "1.25", "1.35", "2.50", "3.75", "6.50", "8.00"],
            ]
            snap = snapshot_rows("2026-12-23T18:10:00")

            def fake_run(command, **kwargs):
                self.assertIn("readonly", command)
                self.assertNotIn("mutate", command)
                self.assertEqual(command[1:3], ["readonly", "read"])
                cell_range = command[4]
                if "'01_每日大盘流水'" in cell_range:
                    values = ledger_rows
                elif "'99_看板快照'" in cell_range:
                    values = snap
                else:
                    raise AssertionError(cell_range)
                return subprocess.CompletedProcess(command, 0, stdout=json.dumps({"values": values}, ensure_ascii=False), stderr="")

            with patch.object(reader.subprocess, "run", side_effect=fake_run) as run:
                result = reader.inspect_status(
                    tmp, loss_sheet_id="fixture_loss_sheet", gsheets_bin=str(fake_bin), check_cloud=True
                )
            self.assertEqual(result["cloud_ledger"]["status"], "ok")
            self.assertEqual(result["cloud_ledger"]["settled_date"], "2026-12-23")
            self.assertEqual(result["cloud_ledger"]["daily_loss_rate"], 1.25)
            self.assertEqual(result["cloud_ledger"]["mtd_loss_rate"], 8.5)
            self.assertEqual(result["cloud_ledger"]["daily_stopsale_rate"], 3.75)
            self.assertEqual(result["cloud_ledger"]["mtd_stopsale_rate"], 2.5)
            self.assertEqual(result["snapshot_99"]["status"], "ok")
            self.assertEqual(result["snapshot_99"]["updated_at"], "2026-12-23T18:10:00")
            self.assertEqual(result["snapshot_99"]["date_range"], ["2026-12-01", "2026-12-23"])
            self.assertEqual(result["snapshot_99"]["chunks"], len(snap) - 1)
            self.assertEqual(result["snapshot_99"]["reason"], "")
            self.assertEqual(run.call_count, 2)

    def test_unauthorized_cloud_degrades_without_crashing(self):
        with tempfile.TemporaryDirectory() as tmp:
            make_complete_dir(tmp)
            fake_bin = Path(tmp) / "gsheets-fixture.exe"
            fake_bin.write_bytes(b"fixture-only")

            def denied(command, **kwargs):
                return subprocess.CompletedProcess(command, 1, stdout="", stderr="not logged in")

            with patch.object(reader.subprocess, "run", side_effect=denied):
                result = reader.inspect_status(
                    tmp, loss_sheet_id="fixture_loss_sheet", gsheets_bin=str(fake_bin), check_cloud=True
                )
            self.assertEqual(result["material_loss"]["status"], "ok")
            self.assertEqual(result["stop_sale"]["status"], "ok")
            self.assertEqual(result["cloud_ledger"]["status"], "unavailable")
            self.assertIsNone(result["cloud_ledger"]["daily_loss_rate"])
            self.assertIsNone(result["cloud_ledger"]["mtd_loss_rate"])
            self.assertIsNone(result["cloud_ledger"]["daily_stopsale_rate"])
            self.assertIsNone(result["cloud_ledger"]["mtd_stopsale_rate"])
            self.assertEqual(result["snapshot_99"]["status"], "unavailable")
            self.assertEqual(result["snapshot_99"]["chunks"], 0)
            self.assertTrue(result["snapshot_99"]["reason"])

        with tempfile.TemporaryDirectory() as tmp:
            make_complete_dir(tmp)
            with patch.object(reader.subprocess, "run") as run:
                result = reader.inspect_status(tmp, check_cloud=False)
            run.assert_not_called()
            self.assertEqual(result["cloud_ledger"]["status"], "unavailable")
            self.assertEqual(result["snapshot_99"]["status"], "unavailable")

    def test_snapshot_rates_are_fallback_when_ledger_table_unavailable(self):
        with tempfile.TemporaryDirectory() as tmp:
            make_complete_dir(tmp)
            fake_bin = Path(tmp) / "gsheets-fixture.exe"
            fake_bin.write_bytes(b"fixture-only")
            snap = snapshot_rows(
                "2026-12-23T18:10:00",
                latest={
                    "day_loss_ex": 1.25, "mtd_loss_ex": 8.5,
                    "day_sku_rate": 3.75, "mtd_sku_rate": 2.5,
                },
            )

            def fake_run(command, **kwargs):
                cell_range = command[4]
                if "'01_每日大盘流水'" in cell_range:
                    return subprocess.CompletedProcess(command, 1, stdout="", stderr="unavailable")
                if "'99_看板快照'" in cell_range:
                    return subprocess.CompletedProcess(command, 0, stdout=json.dumps({"values": snap}), stderr="")
                raise AssertionError(cell_range)

            with patch.object(reader.subprocess, "run", side_effect=fake_run):
                result = reader.inspect_status(
                    tmp, loss_sheet_id="fixture_loss_sheet", gsheets_bin=str(fake_bin), check_cloud=True
                )
            self.assertEqual(result["snapshot_99"]["status"], "ok")
            self.assertEqual(result["cloud_ledger"]["status"], "ok")
            self.assertEqual(result["cloud_ledger"]["daily_loss_rate"], 1.25)
            self.assertEqual(result["cloud_ledger"]["mtd_loss_rate"], 8.5)
            self.assertEqual(result["cloud_ledger"]["daily_stopsale_rate"], 3.75)
            self.assertEqual(result["cloud_ledger"]["mtd_stopsale_rate"], 2.5)

    def test_snapshot_meta_validation_rejects_bad_chunks(self):
        rows = snapshot_rows("2026-12-23T18:10:00")
        parsed = reader.parse_snapshot_99_rows(rows)
        self.assertEqual(parsed["status"], "ok")
        broken = copy.deepcopy(rows)
        broken[0][5] = str(int(broken[0][5]) + 1)
        with self.assertRaises(ValueError):
            reader.parse_snapshot_99_rows(broken)
        missing = copy.deepcopy(rows[:-1])
        with self.assertRaises(ValueError):
            reader.parse_snapshot_99_rows(missing)

    def test_readonly_read_handles_values_null_and_rejects_invalid_json(self):
        with patch.object(
            reader.subprocess,
            "run",
            return_value=subprocess.CompletedProcess(["gsheets"], 0, stdout='{"values": null}', stderr=""),
        ):
            self.assertEqual(reader._run_readonly_read("fixture_bin", "fixture_loss_sheet", "A:B"), [])
        for bad in ("not-json", '{"error": {"message": "boom"}}', '{"values": "bad"}'):
            with patch.object(
                reader.subprocess,
                "run",
                return_value=subprocess.CompletedProcess(["gsheets"], 0, stdout=bad, stderr=""),
            ):
                with self.assertRaises(ValueError, msg=bad):
                    reader._run_readonly_read("fixture_bin", "fixture_loss_sheet", "A:B")


class CliContract(unittest.TestCase):
    def test_cli_emits_single_json_with_four_blocks(self):
        with tempfile.TemporaryDirectory() as tmp:
            make_complete_dir(tmp)
            proc = subprocess.run(
                [sys.executable, "-B", reader.__file__, "--audit-root", tmp],
                capture_output=True, text=True, encoding="utf-8", check=False,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            data = json.loads(proc.stdout)
            self.assertEqual(set(data), {"stop_sale", "material_loss", "cloud_ledger", "snapshot_99", "daily_avg_cups"})
            self.assertEqual(data["stop_sale"]["status"], "ok")
            self.assertEqual(data["material_loss"]["status"], "ok")
            self.assertEqual(data["material_loss"]["settled_date"], "2026-12-23")
            self.assertEqual(data["daily_avg_cups"], {"value": None, "source": "none"})


class DailyAvgCupsExtraction(unittest.TestCase):
    def test_extracts_from_snapshot_direct_or_series_or_local_card(self):
        self.assertEqual(
            reader._extract_daily_avg_cups({"daily_avg_cups": 328.44}, {}),
            {"value": 328.4, "source": "snapshot"},
        )
        self.assertEqual(
            reader._extract_daily_avg_cups(
                {"daily_series": [{"date": "2026-12-01", "cups": 200}, {"date": "2026-12-02", "cups": 300}]},
                {},
            ),
            {"value": 250.0, "source": "snapshot"},
        )
        self.assertEqual(
            reader._extract_daily_avg_cups(
                {},
                {"month": {"卡片": [{"title": "本月日均现制杯量", "value": "412.6"}]}},
            ),
            {"value": 412.6, "source": "local_audit"},
        )
        self.assertEqual(
            reader._extract_daily_avg_cups({}, {}),
            {"value": None, "source": "none"},
        )


if __name__ == "__main__":
    unittest.main()
