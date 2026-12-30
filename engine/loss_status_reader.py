"""Read-only four-slot loss collection status probe.

The output is a single JSON object designed for direct consumption by a status
panel.  Nothing is written anywhere and every cloud failure degrades to an
``unavailable`` slot instead of crashing the probe.
"""
from __future__ import annotations

import argparse
import csv
import json
import math
import os
import re
import subprocess
import sys
from datetime import date, timedelta
from decimal import Decimal, InvalidOperation
from pathlib import Path

SLICES = ("A", "B", "C")
DATE_PATTERN = re.compile(r"(\d{4})[-_]?(\d{2})[-_]?(\d{2})")
UNBILLED_TOKEN = re.compile(
    r"未出账|尚未出账|未结算|暂缓同步|unbilled|not[_ -]?settled|pending[_ -]?settlement",
    re.IGNORECASE,
)
MARKER_NAME_TOKENS = ("未出账", "未结算", "unbilled", "not_settled", "pending_settlement")
LOSS_HEADERS = (
    "业务日期",
    "单日剔去冰损耗率(%)",
    "剔去冰MTD损耗率(%)",
    "SKU停售率_单日(%)",
    "SKU停售率_MTD(%)",
)


def _ensure_utf8_stdio():
    """Make JSON output UTF-8 even on legacy Windows console code pages."""
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is None:
            continue
        try:
            reconfigure(encoding="utf-8", errors="replace")
        except (OSError, ValueError):
            pass


def _empty_cloud_ledger(settled_date, reason=""):
    return {
        "status": "unavailable",
        "reason": reason,
        "settled_date": settled_date,
        "daily_loss_rate": None,
        "mtd_loss_rate": None,
        "daily_stopsale_rate": None,
        "mtd_stopsale_rate": None,
    }


def _empty_snapshot(reason):
    return {
        "status": "unavailable",
        "updated_at": None,
        "date_range": None,
        "chunks": 0,
        "reason": reason,
    }


def parse_dir_date(name):
    match = DATE_PATTERN.search(str(name or ""))
    if not match:
        return None
    try:
        return date(int(match.group(1)), int(match.group(2)), int(match.group(3))).isoformat()
    except ValueError:
        return None


def parse_iso_date(value):
    if type(value) in (int, float) and 1 <= value < 2958466:
        return (date(1899, 12, 30) + timedelta(days=int(value))).isoformat()
    if value is None:
        return None
    text = str(value).strip()
    if not text:
        return None
    match = DATE_PATTERN.search(text[:10])
    if not match:
        return None
    try:
        return date(int(match.group(1)), int(match.group(2)), int(match.group(3))).isoformat()
    except ValueError:
        return None


def _looks_like_audit_dir(path):
    if not path:
        return False
    try:
        path = Path(path)
    except (TypeError, ValueError):
        return False
    if not path.is_dir():
        return False
    names = {
        "A.json", "B.json", "C.json", "损耗指标.json",
    }
    if any((path / name).is_file() for name in names):
        return True
    try:
        return any(child.is_file() and child.suffix.lower() == ".csv" for child in path.iterdir())
    except OSError:
        return False


def locate_audit_dir(audit_root, target_date=None):
    """Find the target dated directory (or return None, never raise)."""
    # Path("") is Path(".") on Windows: an unset dataWorkDir must not scan the
    # Electron working directory or pick up unrelated CSV files.
    if not isinstance(audit_root, (str, os.PathLike)):
        return None, target_date
    text = os.fspath(audit_root).strip()
    if not text:
        return None, target_date
    try:
        root = Path(text).expanduser()
    except (TypeError, ValueError):
        return None, target_date
    if not root.is_absolute() or '..' in root.parts or not desktop.direct_path(root) or not root.is_dir():
        return None, target_date
    target = parse_iso_date(target_date) if target_date else None
    root_date = parse_dir_date(root.name)
    direct = _looks_like_audit_dir(root)

    if target:
        if root_date == target and direct:
            return root, target
        dated = []
        try:
            children = list(root.iterdir())
        except OSError:
            children = []
        for child in children:
            try:
                if child.is_dir() and parse_dir_date(child.name) == target:
                    dated.append(child)
            except OSError:
                continue
        if dated:
            dated.sort(key=lambda item: (0 if item.name.startswith("yinzhou_") else 1, item.name))
            return dated[0], target
        if direct and root_date in (None, target):
            return root, target
        if direct:
            # Also allow --date to name the settled business day inside a
            # directly supplied audit directory whose name is the run date.
            for filename in ("损耗指标.json", "B.json", "A.json"):
                meta_path = root / filename
                if not meta_path.is_file():
                    continue
                obj = _load_json(meta_path)
                if not isinstance(obj, dict):
                    continue
                pair = None
                if filename == "损耗指标.json" and isinstance(obj.get("day"), dict):
                    pair = _slice_date_pair(obj["day"])
                else:
                    pair = _slice_date_pair(obj)
                if pair and target in pair:
                    return root, target
        return None, target

    dated = []
    undated = []
    try:
        children = list(root.iterdir())
    except OSError:
        children = []
    for child in children:
        try:
            if not child.is_dir():
                continue
            parsed = parse_dir_date(child.name)
            if parsed:
                dated.append((parsed, child))
            elif _looks_like_audit_dir(child):
                undated.append(child)
        except OSError:
            continue
    if dated:
        dated.sort(key=lambda pair: (pair[0], pair[1].name))
        chosen_date, chosen = dated[-1]
        return chosen, chosen_date
    if direct:
        return root, root_date
    if undated:
        undated.sort(key=lambda item: item.stat().st_mtime_ns, reverse=True)
        return undated[0], parse_dir_date(undated[0].name)
    return None, None


def _load_json(path):
    try:
        value = json.loads(Path(path).read_text(encoding="utf-8-sig"))
        return value if isinstance(value, dict) else None
    except (OSError, ValueError, UnicodeError, RecursionError):
        return None


def _slice_date_pair(obj):
    if not isinstance(obj, dict):
        return None
    raw = obj.get("日期")
    if not isinstance(raw, (list, tuple)) or len(raw) != 2:
        return None
    first, second = parse_iso_date(raw[0]), parse_iso_date(raw[1])
    if not first or not second or first > second:
        return None
    return [first, second]


def _derive_settled(folder, slice_objs, loss_meta, dir_date, explicit_date=None):
    if isinstance(loss_meta, dict):
        day = loss_meta.get("day")
        if isinstance(day, dict):
            pair = _slice_date_pair(day)
            if pair:
                return pair[0]
    if isinstance(slice_objs.get("B"), dict):
        pair = _slice_date_pair(slice_objs["B"])
        if pair and pair[0] == pair[1]:
            return pair[0]
    if isinstance(slice_objs.get("A"), dict):
        pair = _slice_date_pair(slice_objs["A"])
        if pair:
            return pair[1]
    if isinstance(slice_objs.get("C"), dict):
        pair = _slice_date_pair(slice_objs["C"])
        if pair:
            try:
                return (date.fromisoformat(pair[1]) - timedelta(days=1)).isoformat()
            except ValueError:
                pass
    base = dir_date or parse_iso_date(explicit_date)
    if base:
        try:
            return (date.fromisoformat(base) - timedelta(days=1)).isoformat()
        except ValueError:
            return None
    return None


def _csv_rows(path):
    """Return (ok, nonempty rows, has_header)."""
    try:
        with Path(path).open("r", encoding="utf-8-sig", newline="") as handle:
            reader = csv.reader(handle)
            rows = []
            for row in reader:
                if any(str(cell).strip() for cell in row):
                    rows.append(row)
        if not rows:
            return False, [], False
        return True, rows, True
    except (OSError, UnicodeError, csv.Error):
        return False, [], False


def _find_dated_csv(folder, prefix, settled, allow_empty_tail=True):
    """Locate a collector CSV with tolerant suffix variants."""
    if folder is None:
        return None
    try:
        candidates = sorted(
            child for child in Path(folder).iterdir()
            if child.is_file() and child.name.startswith(prefix) and child.suffix.lower() == ".csv"
        )
    except OSError:
        return None
    if settled:
        day_text = date.fromisoformat(settled).isoformat()
        suffix = day_text[-2:]
        compact = day_text.replace("-", "")
        allowed = {suffix, day_text, compact, "-" + suffix, "_" + suffix}
        if allow_empty_tail:
            allowed.add("")
        matches = []
        for child in candidates:
            tail = child.stem[len(prefix):].strip("_- ")
            if tail in allowed:
                matches.append(child)
        if not matches:
            return None
        # Prefer the canonical short suffix first, then remaining variants.
        canonical = Path(folder) / f"{prefix}{suffix}.csv"
        if canonical in matches:
            return canonical
        matches.sort(key=lambda item: (len(item.stem), item.name))
        return matches[0]
    if len(candidates) == 1 and allow_empty_tail:
        return candidates[0]
    return None


def _find_loss_csv(folder, kind, settled):
    if folder is None:
        return None
    if not settled:
        if kind == "day":
            candidates = []
            for child in sorted(Path(folder).glob("损耗单日明细*.csv")):
                if child.is_file():
                    candidates.append(child)
            return candidates[0] if len(candidates) == 1 else None
        candidates = []
        for child in sorted(Path(folder).glob("损耗明细*.csv")):
            if child.is_file():
                candidates.append(child)
        return candidates[0] if len(candidates) == 1 else None
    settled = date.fromisoformat(settled).isoformat()
    suffix = settled[-2:]
    compact = settled.replace("-", "")
    if kind == "day":
        return _find_dated_csv(folder, "损耗单日明细", settled, allow_empty_tail=True)
    canonical = Path(folder) / f"损耗明细01-{suffix}.csv"
    if canonical.is_file():
        return canonical
    try:
        candidates = sorted(
            child for child in Path(folder).iterdir()
            if child.is_file() and child.name.startswith("损耗明细") and child.suffix.lower() == ".csv"
        )
    except OSError:
        return None
    allowed = {f"01-{suffix}", settled, compact, suffix, "-" + suffix, "_" + suffix, ""}
    matches = []
    for child in candidates:
        tail = child.stem[len("损耗明细"):].strip("_- ")
        if tail in allowed:
            matches.append(child)
    if not matches:
        return None
    matches.sort(key=lambda item: (0 if item.name == canonical.name else 1, len(item.stem), item.name))
    return matches[0]


def _find_any_csv(folder, prefix):
    if folder is None:
        return None
    try:
        found = sorted(
            child for child in Path(folder).iterdir()
            if child.is_file() and child.name.startswith(prefix) and child.suffix.lower() == ".csv"
        )
    except (OSError, TypeError, ValueError):
        return None
    return found[0] if len(found) == 1 else None


def event_date_errors(folder, settled, strict=False):
    """Check event dates, not just the date in the filename or B card."""
    errors = []
    for prefix in ("商品", "有库存", "库存不足"):
        path = _find_dated_csv(folder, prefix, settled, False)
        if not path:
            if strict:
                errors.append(prefix + "明细缺失")
            continue
        ok, rows, _ = _csv_rows(path)
        if not ok:
            errors.append(prefix + "明细无法读取")
        elif "停售时间" in rows[0]:
            index = rows[0].index("停售时间")
            bad = sum(len(row) <= index or row[index].strip()[:10] != settled for row in rows[1:])
            if bad:
                errors.append(f"{prefix} {bad} 行非结算日")
        elif strict:
            errors.append(prefix + "缺少停售时间列")
    return errors


STOP_COUNTS = ("店均停售SKU数量", "店均停售SPU数量")


def check_stop_day(folder, day, b):
    """An empty export is not evidence of zero sales stops by itself."""
    metrics = {}
    for raw in (b or {}).get("卡片") or []:
        parts = str(raw).splitlines()
        if len(parts) >= 2:
            name = parts[0].strip()
            if name in metrics:
                return "uncertain"
            metrics[name] = parts[1].strip()
    required = {
        "商品": {"停售关键词", "停售时间", "商品名称"},
        "货物": {"停售关键词", "停售商品数量"},
        "有库存": {"货物名称", "停售时间"},
        "库存不足": {"货物名称", "停售时间"},
    }
    headers_ok, has_events = True, False
    for prefix, fields in required.items():
        path = _find_dated_csv(folder, prefix, day, False)
        ok, rows, _ = _csv_rows(path) if path else (False, [], False)
        headers_ok &= bool(ok and fields.issubset(rows[0]))
        has_events |= len(rows) > 1
    stores_zero = _to_number(metrics.get("停售门店数量")) == 0
    if has_events:
        return "uncertain" if stores_zero else "ordinary"
    if not (headers_ok and stores_zero and b.get("日期") == [day, day]
            and sorted(b.get("上下市状态") or []) == sorted(["新品", "常规品"])
            and all(_to_number(metrics.get(k)) == 0 for k in ("SKU停售率", "SPU停售率"))
            and all(metrics.get(k) in ("-", "—") or _to_number(metrics.get(k)) == 0
                    for k in (*STOP_COUNTS, "平均停售时长"))):
        return "uncertain"
    # The downstream reader also looks for a legacy cumulative product file.
    legacy = folder / ("商品01-" + day[-2:] + ".csv")
    if legacy.exists():
        ok, rows, _ = _csv_rows(legacy)
        if not ok or "停售时间" not in rows[0]:
            return "uncertain"
        idx = rows[0].index("停售时间")
        if any(len(row) <= idx or row[idx][:10] == day for row in rows[1:]):
            return "uncertain"
    return "zero"


def _stop_sale_status(folder, slice_objs, loss_meta, settled, dir_date, explicit_date):
    slices = {}
    missing = []
    invalid = []
    dates = {}
    for letter in SLICES:
        name = letter + ".json"
        path = folder / name if folder is not None else None
        if path is None or not path.is_file():
            slices[letter] = False
            missing.append(name)
            continue
        obj = _load_json(path)
        if obj is None:
            slices[letter] = False
            invalid.append(name)
            continue
        pair = _slice_date_pair(obj)
        if not pair:
            slices[letter] = False
            invalid.append(name)
            continue
        dates[letter] = pair
        slices[letter] = True

    suffix = settled[-2:] if settled else None
    item_name = f"商品{suffix}.csv" if suffix else "商品明细.csv"
    goods_name = f"货物{suffix}.csv" if suffix else "货物明细.csv"
    item_path = _find_dated_csv(folder, "商品", settled) if settled else _find_any_csv(folder, "商品")
    goods_path = _find_dated_csv(folder, "货物", settled) if settled else _find_any_csv(folder, "货物")
    if item_path is None:
        missing.append(item_name)
    if goods_path is None:
        missing.append(goods_name)

    item_rows = goods_rows = 0
    csv_invalid = []
    if item_path is not None:
        ok, rows, _ = _csv_rows(item_path)
        if ok:
            item_rows = max(0, len(rows) - 1)
        else:
            csv_invalid.append(item_path.name)
    if goods_path is not None:
        ok, rows, _ = _csv_rows(goods_path)
        if ok:
            goods_rows = max(0, len(rows) - 1)
        else:
            csv_invalid.append(goods_path.name)

    mismatch = []
    if not missing:
        pair_a, pair_b, pair_c = dates.get("A"), dates.get("B"), dates.get("C")
        if pair_b and pair_b[0] != pair_b[1]:
            mismatch.append("B")
        if settled:
            if pair_a and pair_a[1] != settled:
                mismatch.append("A")
            if pair_b and pair_b[0] != settled:
                mismatch.append("B")
            if pair_c and pair_c[1] < settled:
                mismatch.append("C")
        if pair_a and pair_c and pair_a[0] != pair_c[0]:
            mismatch.append("A/C")
        if isinstance(loss_meta, dict):
            day = loss_meta.get("day")
            if isinstance(day, dict):
                loss_pair = _slice_date_pair(day)
                if loss_pair and settled and loss_pair[0] != settled:
                    mismatch.append("损耗指标")
        if folder is not None and (folder / "损耗指标.json").is_file() and loss_meta is None:
            mismatch.append("损耗指标")

    event_errors = event_date_errors(folder, settled) if folder and settled else []
    if event_errors:
        status = "pending"
        label = "停售日期不符 · " + " / ".join(event_errors)
    elif missing:
        status = "missing"
        label = "停售数据缺失"
    elif invalid or csv_invalid or mismatch:
        status = "pending"
        label = "停售切片或明细待核对"
    else:
        kind = check_stop_day(folder, settled, slice_objs.get("B")) if settled else "uncertain"
        status = "pending" if kind == "uncertain" else "ok"
        label = {"ordinary": "停售数据已齐备", "zero": "已核实零停售",
                 "uncertain": "停售指标和明细无法相互印证，暂缓写入"}[kind]
    return {
        "status": status,
        "label": label,
        "slices": slices,
        "item_rows": item_rows,
        "goods_rows": goods_rows,
        "missing_files": missing,
    }


def _looks_unbilled(folder, last_exit_code):
    if last_exit_code == 10:
        return True
    if folder is None:
        return False
    try:
        entries = list(Path(folder).iterdir())
    except OSError:
        return False
    for child in entries:
        try:
            if not child.is_file():
                continue
        except OSError:
            continue
        lowered = child.name.lower()
        if any(token in lowered for token in MARKER_NAME_TOKENS):
            return True
        if child.suffix.lower() not in {".json", ".txt", ".md", ".flag"}:
            continue
        if child.name.startswith(("商品", "货物", "原因", "有库存", "库存不足", "损耗明细", "损耗单日明细", "损耗汇总")):
            continue
        try:
            if child.stat().st_size > 128 * 1024:
                continue
            text = child.read_text(encoding="utf-8-sig", errors="replace")
        except OSError:
            continue
        if UNBILLED_TOKEN.search(text):
            return True
    return False


def repeated_material(folder, day, prior=None):
    """Compare complete detail, never infer stale data from rate or row count alone."""
    if not day or day.endswith("-01"):
        return False
    daily = _find_loss_csv(folder, "day", day)
    month = _find_loss_csv(folder, "mtd", day)
    if not daily or not month:
        return False
    a, b = daily.read_bytes(), month.read_bytes()
    if a and a == b:
        return True
    if prior:
        previous = _find_loss_csv(prior, "mtd", (date.fromisoformat(day)-timedelta(days=1)).isoformat())
        return bool(previous and previous.read_bytes() in (a, b))
    return False


def _material_rate(section):
    card = section["卡片"][0]
    lines = card.splitlines() if isinstance(card, str) else []
    return _to_number(lines[1]) if len(lines) >= 2 and "原料损耗率" in lines[0] else None


def _material_loss_status(folder, last_exit_code, slice_objs, settled, dir_date, explicit_date):
    unbilled = _looks_unbilled(folder, last_exit_code)
    suffix = settled[-2:] if settled else None
    meta_name = "损耗指标.json"
    day_name = f"损耗单日明细{suffix}.csv" if suffix else "损耗单日明细.csv"
    mtd_name = f"损耗明细01-{suffix}.csv" if suffix else "损耗明细.csv"
    meta_path = folder / meta_name if folder is not None else None
    day_path = _find_loss_csv(folder, "day", settled) if folder is not None else None
    mtd_path = _find_loss_csv(folder, "mtd", settled) if folder is not None else None

    missing = []
    if meta_path is None or not meta_path.is_file():
        missing.append(meta_name)
    if day_path is None:
        missing.append(day_name)
    if mtd_path is None:
        missing.append(mtd_name)

    daily_rows = mtd_rows = 0
    csv_bad = []
    if day_path is not None:
        ok, rows, _ = _csv_rows(day_path)
        if ok:
            daily_rows = max(0, len(rows) - 1)
        else:
            csv_bad.append(day_path.name)
    if mtd_path is not None:
        ok, rows, _ = _csv_rows(mtd_path)
        if ok:
            mtd_rows = max(0, len(rows) - 1)
        else:
            csv_bad.append(mtd_path.name)

    if unbilled:
        return {
            "status": "unbilled_skip",
            "label": "昨日尚未出账，安全跳过",
            "settled_date": settled,
            "daily_rows": daily_rows,
            "mtd_rows": mtd_rows,
            "missing_files": missing,
        }
    if missing:
        return {
            "status": "missing",
            "label": "损耗明细缺失",
            "settled_date": settled,
            "daily_rows": daily_rows,
            "mtd_rows": mtd_rows,
            "missing_files": missing,
        }

    meta = _load_json(meta_path)
    error = False
    if meta is None:
        error = True
    else:
        day = meta.get("day")
        month = meta.get("month")
        day_pair = _slice_date_pair(day) if isinstance(day, dict) else None
        month_pair = _slice_date_pair(month) if isinstance(month, dict) else None
        if not day_pair or not month_pair:
            error = True
        else:
            if day_pair[0] != day_pair[1]:
                error = True
            if settled and day_pair[0] != settled:
                error = True
            if month_pair[1] != day_pair[0] or month_pair[0] > month_pair[1]:
                error = True
            if not isinstance(day.get("卡片"), list) or not day.get("卡片"):
                error = True
            if not isinstance(month.get("卡片"), list) or not month.get("卡片"):
                error = True
    if csv_bad:
        error = True
    if error:
        return {
            "status": "error",
            "label": "损耗数据解析异常",
            "settled_date": settled,
            "daily_rows": daily_rows,
            "mtd_rows": mtd_rows,
            "missing_files": [],
        }
    repeated = repeated_material(folder, settled)
    return {
        "status": "error" if repeated else "ok",
        "label": "单日和月累计明细完全相同，请重查物料" if repeated else "损耗明细已齐备",
        "daily_rate": None if repeated else _material_rate(day),
        "mtd_rate": None if repeated else _material_rate(month),
        "settled_date": settled,
        "daily_rows": daily_rows,
        "mtd_rows": mtd_rows,
        "missing_files": [],
    }


# Python -I does not add the packaged script directory to sys.path.
if __package__:
    from . import gsheets_auth as desktop
else:
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import gsheets_auth as desktop


def _locate_gsheets(explicit=None):
    return desktop.native_binary(explicit, exact=False) if explicit else desktop.locate_binary()


def _run_readonly_read(binary, sheet_id, cell_range, render="FORMATTED_VALUE", timeout=15.0):
    if not desktop.sheet_id_valid(sheet_id):
        raise ValueError("无效表格 ID")
    kwargs = {}
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
    if flags:
        kwargs["creationflags"] = flags
    proc = subprocess.run(
        [
            str(binary), "readonly", "read", str(sheet_id), cell_range,
            "--value-render-option", render, "--json",
        ],
        capture_output=True,
        text=True,
        encoding="utf-8-sig",
        errors="replace",
        timeout=timeout,
        **kwargs,
    )
    if proc.returncode != 0:
        raise RuntimeError("gsheets readonly read failed")
    return desktop.parse_gsheets_read_payload(proc.stdout)


def _to_number(value):
    if value is None:
        return None
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        if isinstance(value, float) and (math.isnan(value) or math.isinf(value)):
            return None
        return float(value)
    text = str(value).strip().replace(",", "")
    if not text or text in ("-", "—", "--", "N/A", "null", "None"):
        return None
    if text.endswith("%"):
        text = text[:-1].strip()
    try:
        number = float(Decimal(text))
    except (InvalidOperation, ValueError, OverflowError):
        return None
    if math.isnan(number) or math.isinf(number):
        return None
    return number


def _cloud_ledger_status(binary, loss_sheet_id, target_date, check_cloud):
    if not check_cloud:
        return _empty_cloud_ledger(target_date, "未开启云端检查")
    if not binary:
        return _empty_cloud_ledger(target_date, "未找到 gsheets 可执行文件")
    if not loss_sheet_id or not str(loss_sheet_id).strip():
        return _empty_cloud_ledger(target_date, "缺少 loss-sheet-id")
    try:
        rows = _run_readonly_read(binary, loss_sheet_id, "'01_每日大盘流水'!A:L", "UNFORMATTED_VALUE")
    except Exception:
        return _empty_cloud_ledger(target_date, "未能读取台账，请检查网络、表格权限和连接")
    if not rows or not isinstance(rows[0], list):
        return _empty_cloud_ledger(target_date, "云端台账为空")
    header = [str(cell).strip() for cell in rows[0]]
    indices = {}
    for key, predicate in (
        ("date", lambda cell: cell == "业务日期" or ("日期" in cell and "截止" not in cell)),
        ("daily_loss_rate", lambda cell: "单日" in cell and "剔去冰" in cell and "损耗率" in cell),
        ("mtd_loss_rate", lambda cell: "MTD" in cell.upper() and "剔去冰" in cell and "损耗率" in cell),
        ("daily_stopsale_rate", lambda cell: "SKU停售率" in cell.upper() and "单日" in cell),
        ("mtd_stopsale_rate", lambda cell: "SKU停售率" in cell.upper() and "MTD" in cell.upper()),
    ):
        found = next((idx for idx, cell in enumerate(header) if cell and predicate(cell)), None)
        if found is not None:
            indices[key] = found
    fallback = {
        "date": 0, "daily_loss_rate": 8, "mtd_loss_rate": 3,
        "daily_stopsale_rate": 11, "mtd_stopsale_rate": 10,
    }
    for key, idx in fallback.items():
        indices.setdefault(key, idx)
    data_rows = [row for row in rows[1:] if isinstance(row, list) and any(str(cell).strip() for cell in row)]
    if not data_rows:
        return _empty_cloud_ledger(target_date, "云端台账没有数据行")
    target = parse_iso_date(target_date) if target_date else None
    picked = None
    if target:
        for row in data_rows:
            idx = indices["date"]
            cell = row[idx] if idx < len(row) else None
            if parse_iso_date(cell) == target:
                picked = row
                break
        if picked is None:
            return _empty_cloud_ledger(target, "云端台账未找到对应结算日")
    else:
        def row_date(row):
            idx = indices["date"]
            if idx < len(row):
                return parse_iso_date(row[idx]) or ""
            return ""
        picked = max(data_rows, key=row_date)
        target = row_date(picked) or None
    def cell_at(key):
        idx = indices[key]
        return picked[idx] if idx < len(picked) else None
    if not target or all(_to_number(cell_at(k)) is None for k in fallback if k != "date"):
        return _empty_cloud_ledger(target, "对应结算日尚无数据")
    return {
        "status": "ok",
        "settled_date": target,
        "daily_loss_rate": _to_number(cell_at("daily_loss_rate")),
        "mtd_loss_rate": _to_number(cell_at("mtd_loss_rate")),
        "daily_stopsale_rate": _to_number(cell_at("daily_stopsale_rate")),
        "mtd_stopsale_rate": _to_number(cell_at("mtd_stopsale_rate")),
    }


def _parse_snapshot_99(rows):
    """Validate META + numbered chunks and return (panel block, decoded snapshot)."""
    if not rows or not isinstance(rows, list):
        raise ValueError("empty snapshot")
    meta = rows[0]
    if not isinstance(meta, list) or len(meta) < 6 or str(meta[0]).strip() != "META":
        raise ValueError("bad META row")
    try:
        chunk_count = int(str(meta[4]).strip().replace(",", ""))
        total_length = int(str(meta[5]).strip().replace(",", ""))
    except (ValueError, TypeError, OverflowError):
        raise ValueError("bad META counts") from None
    if chunk_count < 1 or total_length < 0:
        raise ValueError("bad META range")
    by_index = {}
    for row in rows[1:]:
        if not isinstance(row, list) or len(row) < 2:
            continue
        try:
            index = int(float(str(row[0]).strip().replace(",", "")))
        except (ValueError, TypeError, OverflowError):
            continue
        if 1 <= index <= chunk_count:
            if index in by_index:
                raise ValueError("duplicate chunk")
            chunk = row[1]
            if not isinstance(chunk, str):
                chunk = str(chunk)
            by_index[index] = chunk
    if len(by_index) != chunk_count or any(index not in by_index for index in range(1, chunk_count + 1)):
        raise ValueError("missing chunks")
    raw = "".join(by_index[index] for index in range(1, chunk_count + 1))
    if len(raw) != total_length:
        raise ValueError("length mismatch")
    # META and chunk length/count are the authoritative metadata.  Decode the
    # JSON only to enrich date_range; a panel can still show a valid snapshot
    # header even if an individual chunk payload is not parseable here.
    try:
        snapshot = json.loads(raw)
    except (ValueError, TypeError, RecursionError):
        snapshot = {}
    if not isinstance(snapshot, dict):
        snapshot = {}
    dates = []
    series = snapshot.get("daily_series")
    if isinstance(series, list):
        for item in series:
            if isinstance(item, dict):
                parsed = parse_iso_date(item.get("date"))
                if parsed:
                    dates.append(parsed)
    for key in ("stopsale_by_date", "loss_mtd_by_date", "loss_daily_by_date"):
        container = snapshot.get(key)
        if isinstance(container, dict):
            for date_key in container:
                parsed = parse_iso_date(date_key)
                if parsed:
                    dates.append(parsed)
    meta_date = parse_iso_date(meta[2])
    if meta_date:
        dates.append(meta_date)
    dates = sorted(set(dates))
    date_range = [dates[0], dates[-1]] if dates else ([meta_date, meta_date] if meta_date else None)
    return {
        "status": "ok",
        "updated_at": str(meta[3]).strip() if meta[3] not in (None, "") else None,
        "date_range": date_range,
        "chunks": chunk_count,
        "reason": "",
    }, snapshot


def parse_snapshot_99_rows(rows):
    """Validate META + numbered JSON chunks and return the four-slot shape."""
    block, _snapshot = _parse_snapshot_99(rows)
    return block


def _ledger_from_snapshot(snapshot, target_date):
    series = snapshot.get("daily_series") if isinstance(snapshot, dict) else None
    if not isinstance(series, list):
        return None
    rows = []
    for item in series:
        if not isinstance(item, dict):
            continue
        parsed = parse_iso_date(item.get("date"))
        if parsed:
            rows.append((parsed, item))
    if not rows:
        return None
    target = parse_iso_date(target_date) if target_date else None
    picked = None
    if target:
        picked = next((item for day_text, item in rows if day_text == target), None)
        if picked is None:
            return None
        settled = target
    else:
        settled, picked = max(rows, key=lambda pair: pair[0])
    daily_loss = picked.get("day_loss_ex")
    mtd_loss = picked.get("mtd_loss_ex")
    values = {
        "daily_loss_rate": _to_number(daily_loss),
        "mtd_loss_rate": _to_number(mtd_loss),
        "daily_stopsale_rate": _to_number(picked.get("day_sku_rate")),
        "mtd_stopsale_rate": _to_number(picked.get("mtd_sku_rate")),
    }
    if all(value is None for value in values.values()):
        return None
    return {"status": "ok", "settled_date": settled, **values}


def _snapshot_99_status(binary, loss_sheet_id, check_cloud):
    if not check_cloud:
        return _empty_snapshot("未开启云端检查"), {}
    if not binary:
        return _empty_snapshot("未找到 gsheets 可执行文件"), {}
    if not loss_sheet_id or not str(loss_sheet_id).strip():
        return _empty_snapshot("缺少 loss-sheet-id"), {}
    try:
        rows = _run_readonly_read(binary, loss_sheet_id, "'99_看板快照'!A:F", "FORMATTED_VALUE")
        return _parse_snapshot_99(rows)
    except Exception:
        return _empty_snapshot("99_看板快照 读取失败或元信息异常"), {}


def _extract_daily_avg_cups(snapshot_data, loss_meta):
    """Best-effort read-only extraction of daily average cup volume."""
    if isinstance(snapshot_data, dict):
        for key in ("daily_avg_cups", "avg_daily_cups", "avg_cups_per_day"):
            val = _to_number(snapshot_data.get(key))
            if val is not None and val > 0:
                return {"value": round(val, 1), "source": "snapshot"}
        series = snapshot_data.get("daily_series")
        if isinstance(series, list):
            cups_vals = []
            for item in series:
                if not isinstance(item, dict):
                    continue
                for key in ("cups", "cup_count", "sale_cups", "valid_cups", "杯量"):
                    val = _to_number(item.get(key))
                    if val is not None and val > 0:
                        cups_vals.append(val)
                        break
            if cups_vals:
                return {"value": round(sum(cups_vals) / len(cups_vals), 1), "source": "snapshot"}
    if isinstance(loss_meta, dict):
        for section_name in ("month", "day"):
            section = loss_meta.get(section_name)
            cards = section.get("卡片") if isinstance(section, dict) else None
            if not isinstance(cards, list):
                continue
            for card in cards:
                if not isinstance(card, dict):
                    continue
                label = str(card.get("名称") or card.get("name") or card.get("title") or "")
                if any(tok in label for tok in ("日均杯量", "日均现制", "日均杯数")):
                    val = _to_number(card.get("值") or card.get("value"))
                    if val is not None and val > 0:
                        return {"value": round(val, 1), "source": "local_audit"}
    return {"value": None, "source": "none"}


def inspect_status(audit_root, target_date=None, last_exit_code=None, loss_sheet_id="",
                   gsheets_bin=None, check_cloud=False):
    folder, dir_date = locate_audit_dir(audit_root, target_date)
    slice_objs = {}
    if folder is not None and (not desktop.direct_path(folder) or
                               any(not desktop.direct_path(f) for f in folder.iterdir())):
        folder = None
    if folder is not None:
        for letter in SLICES:
            path = folder / (letter + ".json")
            if path.is_file():
                obj = _load_json(path)
                if obj is not None:
                    slice_objs[letter] = obj
    loss_meta = None
    if folder is not None:
        meta_path = folder / "损耗指标.json"
        if meta_path.is_file():
            loss_meta = _load_json(meta_path)
    explicit = parse_iso_date(target_date) or dir_date
    settled = _derive_settled(folder, slice_objs, loss_meta, dir_date, explicit)

    stop_sale = _stop_sale_status(folder, slice_objs, loss_meta, settled, dir_date, explicit)
    material_loss = _material_loss_status(
        folder, last_exit_code, slice_objs, settled, dir_date, explicit,
    )
    settled_for_cloud = material_loss.get("settled_date") or stop_sale.get("settled_date") or settled

    binary = _locate_gsheets(gsheets_bin) if check_cloud else None
    cloud_ledger = _cloud_ledger_status(binary, loss_sheet_id, settled_for_cloud, check_cloud)
    snapshot_99, snapshot_data = _snapshot_99_status(binary, loss_sheet_id, check_cloud)
    if (cloud_ledger["status"] != "ok" and snapshot_99["status"] == "ok" and snapshot_data
            and cloud_ledger.get("reason") not in ("云端台账未找到对应结算日", "云端台账没有数据行", "云端台账为空")):
        fallback = _ledger_from_snapshot(snapshot_data, settled_for_cloud)
        if fallback:
            fallback["source"] = "snapshot"
            cloud_ledger = fallback
    daily_avg_cups = _extract_daily_avg_cups(snapshot_data, loss_meta)
    return {
        "stop_sale": stop_sale,
        "material_loss": material_loss,
        "cloud_ledger": cloud_ledger,
        "snapshot_99": snapshot_99,
        "daily_avg_cups": daily_avg_cups,
    }


def main(argv=None):
    _ensure_utf8_stdio()
    parser = argparse.ArgumentParser(description="Read-only loss collection status probe")
    parser.add_argument("--audit-root", required=True)
    parser.add_argument("--date", default=None, help="Audit directory date YYYY-MM-DD")
    parser.add_argument("--last-exit-code", type=int, default=None)
    parser.add_argument("--loss-sheet-id", default="")
    parser.add_argument("--gsheets-bin", default=None)
    parser.add_argument("--check-cloud", action="store_true")
    args = parser.parse_args(argv)
    if args.date:
        try:
            args.date = date.fromisoformat(args.date).isoformat()
        except ValueError:
            parser.error("--date must be YYYY-MM-DD")
    if args.check_cloud and args.gsheets_bin and not desktop.native_binary(args.gsheets_bin):
        parser.error("请指定本机 gsheets.exe")
    result = inspect_status(
        args.audit_root,
        target_date=args.date,
        last_exit_code=args.last_exit_code,
        loss_sheet_id=args.loss_sheet_id,
        gsheets_bin=args.gsheets_bin,
        check_cloud=args.check_cloud,
    )
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
