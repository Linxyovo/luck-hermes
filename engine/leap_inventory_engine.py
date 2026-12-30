"""Portable, read-only-first LEAP inventory reconciliation engine.

The engine never contains store names, spreadsheet IDs, credentials, or private
workspace paths.  Live reads use a strict endpoint whitelist over the local CDP
session: one request at a time, at least 2.4 seconds apart, with no generic URL
or write operation.  ``--dry-run`` is the default and only writes a local audit
report.  ``--apply`` writes idempotent ledger rows through ``gsheets``, verifies
the readback, and triggers the configured 99/97 snapshot refresh hook.
"""
from __future__ import annotations

import argparse
import base64
import copy
import hashlib
import http.client
import json
import math
import os
import re
import socket
import sqlite3
import struct
import subprocess
import sys
import tempfile
import time
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
from pathlib import Path
from urllib.parse import urlsplit

# Python -I does not add the packaged script directory to sys.path.
if __package__:
    from . import gsheets_auth as desktop
    from . import inventory_verifier as verifier
    from . import sheet_lock as lease_lock
    from . import sku_bootstrap
    from . import snapshot_refresher as builtin_refresher
else:
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import gsheets_auth as desktop
    import inventory_verifier as verifier
    import sheet_lock as lease_lock
    import sku_bootstrap
    import snapshot_refresher as builtin_refresher

LOCAL_TZ = timezone(timedelta(hours=8))
DEFAULT_CDP_URL = "http://127.0.0.1:9222"
ALL_MODULES = ("inventory", "order", "arrival", "thaw")
DEFAULT_MODULES = ",".join(ALL_MODULES)
REQUEST_INTERVAL = 2.4
SHEET_02 = "02_每日实盘与报损流"
SHEET_03 = "03_订货观察日志"
SHEET_04 = "04_到货实收核销流"
LEDGER_SHEETS = (SHEET_02, SHEET_03, SHEET_04)
IDEMPOTENCY = {
    SHEET_02: {"label": "业务日+GS", "columns": (0, 2)},
    SHEET_03: {"label": "订货单号+GS", "columns": (2, 6)},
    SHEET_04: {"label": "到货单号+GS", "columns": (1, 2)},
}
HEADERS = {
    SHEET_02: [
        "业务日期", "星期", "GS编码", "简称", "原始盘点文本", "基准数值",
        "效期报损量", "口径标记",
    ],
    SHEET_03: [
        "订货日期", "星期", "订货单号", "单据类型(自动单/手动单)", "期望到货日",
        "覆盖天数", "GS编码", "单据原始品名", "简称", "是否常规主表项",
        "订前库存快照", "系统原始建议量", "订货单位", "是否灰显锁定",
        "店长最终提交量", "人为修正Delta", "备注",
    ],
    SHEET_04: [
        "到货日期", "到货单号", "GS编码", "单据原始品名", "简称",
        "T-2自动单提交量", "T-2手动单提交量", "应到总量", "实际到货量",
        "单位", "仓配差额Delta", "状态标记",
    ],
}
MODULE_TO_SHEET = {"inventory": SHEET_02, "order": SHEET_03, "arrival": SHEET_04}
SHORT_TO_SHEET = {"02": SHEET_02, "03": SHEET_03, "04": SHEET_04}
CLOSED_TAG = "闭店实盘"
AUTO_NOTE = "系统自动默认提交(未修改)"
OFF_PATTERN = re.compile(
    r"周边|桌贴|桌牌|跳跳卡|中帆|立牌|窗贴|特调卡|温湿度计|奶油枪(?!用?气弹)|"
    r"底料勺|定量勺|活动贴纸|宣传品|海报|器具"
)
PENDING_PATTERN = re.compile(
    r"咖啡|果|粉|奶|食品|面包|糕|茶|糖|饮|酱|杯|盖|手提袋|纸袋|打包袋|杯套|"
    r"杯托|吸管|巧克力|贝果|乳|汁|轻食|三明治|甜点|小料|拿铁|美式|摩卡|"
    r"瑞纳冰|奶茶|椰|柠檬|橙|莓|桃|葡萄|芒果|抹茶|可可|谷物|燕麦|可颂|"
    r"司康|吐司|软欧|恰巴塔|蛋糕|曲奇|饼干|坚果|果干|小食|包装"
)
FRUIT_KEYWORDS = ("鲜橙", "香水柠檬", "鲜柠")
PACKAGING_RE = re.compile(
    r"1\s*([A-Za-z\u4e00-\u9fff]+)\s*=\s*([0-9]+(?:\.[0-9]+)?)\s*([A-Za-z\u4e00-\u9fff]+)"
)

# The only network endpoints this engine can ask the page to fetch.
LEAP_ORIGIN_STOCK = "https://stockweb.lkcoffee.com"
LEAP_ORIGIN_ORDER = "https://stockorderweb.lkcoffee.com"
READ_ENDPOINTS = {
    "inventory": (LEAP_ORIGIN_STOCK, "POST", "/luckystockweb/check/shop/query/listCheckOrder"),
    "pd": (LEAP_ORIGIN_STOCK, "GET", "/luckystockweb/check/shop/new/getOrderDetail.do_"),
    "order": (LEAP_ORIGIN_ORDER, "POST", "/luckystockorderweb/order/shop/query/listOrders"),
    "dhd": (LEAP_ORIGIN_ORDER, "GET", "/luckystockorderweb/order/shop/create/query/getOrderItemList.do_"),
    "arrival": (LEAP_ORIGIN_STOCK, "POST", "/luckystockweb/delivery/query/list"),
    "ags": (LEAP_ORIGIN_STOCK, "POST", "/luckystockweb/delivery/query/getById"),
    "thaw": (LEAP_ORIGIN_STOCK, "POST", "/luckystockweb/shopunfreeze/listAll"),
    "fixed": (LEAP_ORIGIN_STOCK, "GET", "/luckystockweb/shopunfreeze/listShopUnfreezeDetailFixed"),
    "final": (LEAP_ORIGIN_STOCK, "GET", "/luckystockweb/shopunfreeze/listShopUnfreezeDetailFinal"),
    "unit": (LEAP_ORIGIN_STOCK, "POST", "/luckystockweb/goods/goodsunit/getAllUnit"),
    "spec": (LEAP_ORIGIN_STOCK, "POST", "/luckystockweb/shopstock/getShopStockSpecDetailShow"),
}
LEAP_PAGE_HOST = "leap.lkcoffee.com"


class EngineError(Exception):
    """A fixed, safe-to-display engine failure."""


class ReadOnlyViolation(EngineError):
    """Raised when code attempts an endpoint outside the read whitelist."""


def _ensure_utf8_stdio():
    """Make JSON and JSONL output UTF-8 even on legacy Windows code pages."""
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is None:
            continue
        try:
            reconfigure(encoding="utf-8", errors="replace")
        except (OSError, ValueError):
            pass


def emit_progress(percent, step, detail=""):
    try:
        value = max(0, min(100, int(percent)))
    except (TypeError, ValueError):
        value = 0
    try:
        print(
            json.dumps(
                {"type": "progress", "percent": value, "step": str(step), "detail": str(detail or "")},
                ensure_ascii=False,
            ),
            file=sys.stderr,
            flush=True,
        )
    except Exception:
        pass


# ---------------------------------------------------------------------------
# Numeric and table helpers
# ---------------------------------------------------------------------------

def _extract_rows(table):
    if isinstance(table, dict):
        table = table.get("values", table.get("rows", []))
    return table if isinstance(table, list) else []


def _cell(row, index):
    if not isinstance(row, (list, tuple)) or index >= len(row):
        return ""
    value = row[index]
    return "" if value is None else str(value).strip()


def _num(value, default=None):
    if value is None or value == "":
        return default
    if isinstance(value, bool):
        raise EngineError("数值字段格式异常")
    text = str(value).strip().replace(",", "")
    if not text:
        return default
    try:
        number = Decimal(text)
    except (InvalidOperation, ValueError):
        raise EngineError("数值字段格式异常") from None
    if not number.is_finite():
        raise EngineError("数值字段格式异常")
    return number


def _fmt(number):
    if number is None:
        return ""
    value = _num(number, Decimal(0))
    normalized = value.normalize()
    if normalized == 0:
        return "0"
    return format(normalized, "f")


def _float(number):
    if number is None:
        return None
    value = float(number)
    if math.isnan(value) or math.isinf(value):
        raise EngineError("数值字段不是有限数")
    return value


def _weekday(ds):
    return "周" + "一二三四五六日"[date.fromisoformat(ds).weekday()]


def _canon(value):
    if value is None or value == "":
        return ""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float, Decimal)):
        try:
            number = _num(value)
            return _fmt(number) if number is not None else ""
        except EngineError:
            return str(value)
    text = str(value).strip()
    if re.fullmatch(r"[+-]?\d+(?:\.\d+)?", text.replace(",", "")):
        try:
            return _fmt(_num(text))
        except EngineError:
            return text
    return text


def _rows_equal(left, right):
    width = max(len(left), len(right))
    return all(
        _canon(left[i] if i < len(left) else None) == _canon(right[i] if i < len(right) else None)
        for i in range(width)
    )


def _gs_code(record):
    for key in ("gs", "gs_code", "goodsSpecCode", "specCode", "spec_code"):
        value = record.get(key)
        if value is not None and str(value).strip():
            return str(value).strip()
    return ""


def _day_text(value):
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return datetime.fromtimestamp(value / 1000.0, LOCAL_TZ).date().isoformat()
    text = str(value or "")
    match = re.search(r"\d{4}-\d{2}-\d{2}", text)
    if match:
        return match.group(0)
    return text[:10]


# ---------------------------------------------------------------------------
# SKU dictionary, low-value codes, conversion, and preprocessing merge
# ---------------------------------------------------------------------------

def _parse_ref_factor(value):
    text = str(value or "").strip()
    if not text:
        return None
    eq_match = re.search(r"=\s*([0-9]+(?:\.[0-9]+)?)", text)
    raw = eq_match.group(1) if eq_match else text.replace(",", "")
    if not re.fullmatch(r"[0-9]+(?:\.[0-9]+)?", raw):
        return None
    try:
        dec = Decimal(raw)
    except (InvalidOperation, ValueError):
        return None
    return dec if dec.is_finite() and dec > 0 else None


def parse_dictionary(table):
    rows = _extract_rows(table)
    if not rows or [_cell(rows[0], i) for i in range(3)] != ["GS编码", "原始品名", "备忘录简称"]:
        raise EngineError("01_SKU字典 表头变更")
    header = [str(cell or "").strip() for cell in rows[0]]
    ref_col = None
    for idx in range(9, len(header)):
        if any(tok in header[idx] for tok in ("估算参考系数", "参考换算", "参考系数")):
            ref_col = idx
            break
    if ref_col is None and any(isinstance(r, (list, tuple)) and len(r) > 9 for r in rows[1:]):
        ref_col = 9
    result = {}
    for row_num, raw in enumerate(rows[1:], start=2):
        if not isinstance(raw, (list, tuple)):
            continue
        code = _cell(raw, 0)
        if not code or not code.startswith("GS"):
            continue
        if code in result:
            prev_row = result[code].get("row_num")
            raise EngineError(
                f"01_SKU字典 GS 重复，需复核 [GS={code}, 行号=第{prev_row}行/第{row_num}行]"
            )
        width = max(10, (ref_col + 1) if ref_col is not None else 10)
        padded = list(raw) + [""] * max(0, width - len(raw))
        ref_raw = str(padded[ref_col] or "").strip() if ref_col is not None and ref_col < len(padded) else ""
        result[code] = {
            "gs": code,
            "row_num": row_num,
            "raw_name": str(padded[1] or "").strip(),
            "short_name": str(padded[2] or "").strip(),
            "category": str(padded[3] or "").strip(),
            "order_unit": str(padded[4] or "").strip(),
            "check_unit": str(padded[5] or "").strip(),
            "conversion": str(padded[6] or "").strip(),
            "status": str(padded[7] or "").strip(),
            "recipe_item": str(padded[8] or "").strip(),
            "ref_factor": _parse_ref_factor(ref_raw),
            "ref_factor_raw": ref_raw,
            "raw_row": padded,
        }
    return result


def parse_low_value_codes(table):
    rows = _extract_rows(table)
    if not rows:
        return set()
    start = 0
    first = _cell(rows[0], 0)
    if first and ("编码" in first or ("代码" in first and not first.startswith("GS"))):
        start = 1
    elif first and not first.startswith("GS") and len(rows[0]) > 1:
        start = 1
    codes = set()
    for raw in rows[start:]:
        if not isinstance(raw, (list, tuple)):
            continue
        code = _cell(raw, 0)
        if code:
            codes.add(code)
    return codes


def _coerce_dictionary(dictionary):
    if isinstance(dictionary, dict) and all(
        isinstance(value, dict) and "gs" in value for value in dictionary.values()
    ):
        return dictionary
    return parse_dictionary(dictionary)


def _coerce_low(low_codes):
    if isinstance(low_codes, (set, frozenset, list, tuple)):
        if isinstance(low_codes, (list, tuple)) and low_codes and isinstance(low_codes[0], (list, tuple)):
            return parse_low_value_codes(low_codes)
        return {str(code).strip() for code in low_codes if str(code).strip()}
    return parse_low_value_codes(low_codes)


def packaging_unit_and_factors(entry):
    text = entry.get("conversion") or ""
    edges = PACKAGING_RE.findall(text)
    if edges:
        base_unit = edges[-1][2]
    else:
        units = [part.strip() for part in str(entry.get("check_unit") or "").split("/") if part.strip()]
        base_unit = units[-1] if units else ""
    if not base_unit:
        raise EngineError(str(entry.get("gs") or "SKU") + " 缺少字典基准单位")
    factors = {base_unit.lower(): Decimal(1)}
    for _ in range(len(edges)):
        changed = False
        for source, ratio_text, target in edges:
            source_key, target_key = source.lower(), target.lower()
            if target_key in factors:
                ratio = _num(ratio_text) * factors[target_key]
                if ratio <= 0:
                    raise EngineError(str(entry.get("gs") or "SKU") + " 字典换算冲突")
                if source_key in factors and factors[source_key] != ratio:
                    raise EngineError(str(entry.get("gs") or "SKU") + " 字典换算冲突")
                if source_key not in factors:
                    factors[source_key] = ratio
                    changed = True
        if not changed:
            break
    return base_unit, factors


def dictionary_base(row, entry, missing_factors=None, estimated_out=None):
    """Convert a LEAP check row using only the dictionary packaging chain."""
    base_unit, factors = packaging_unit_and_factors(entry)
    if row.get("realCheckStock") is None and row.get("realCheckPurchaseStock") is None:
        raise EngineError(str(entry.get("gs") or "SKU") + " 实盘缺失")
    total = Decimal(0)
    missing = set()
    missing_counts = []
    explicit_sources = {source.lower() for source, _, _ in PACKAGING_RE.findall(entry.get("conversion") or "")}
    if base_unit == "个" and "支" not in factors and "支" not in explicit_sources:
        factors["支"] = Decimal(1)

    def checked_unit(value):
        if not isinstance(value, str):
            return ""
        text = value.strip().lower()
        if not re.fullmatch(r"[A-Za-z\u4e00-\u9fff]+(?:[A-Za-z0-9\u4e00-\u9fff /·.-]*[A-Za-z0-9\u4e00-\u9fff])?", text):
            return ""
        return text

    for field, unit_field in (
        ("realCheckStock", "shopCheckUnitName"),
        ("realCheckPurchaseStock", "purchaseUnitName"),
    ):
        count = _num(row.get(field), Decimal(0))
        if count < 0:
            raise EngineError(str(entry.get("gs") or "SKU") + " 实盘数量不可为负")
        if count == 0:
            continue
        source_unit = checked_unit(row.get(unit_field))
        if source_unit not in factors:
            if missing_factors is None or not source_unit:
                raise EngineError(
                    "%s 无法将 %s 折算为 %s" % (entry.get("gs") or "SKU", source_unit or "?", base_unit)
                )
            missing.add(source_unit)
            missing_counts.append((source_unit, count))
        else:
            total += count * factors[source_unit]
    if missing:
        # All supplied quantities must remain valid, including display-only frozen/fresh splits.
        for prefix in ("freeze", "unfreeze"):
            for suffix, unit_field in (("Stock", "shopCheckUnitName"), ("PurchaseStock", "purchaseUnitName")):
                count = _num(row.get(prefix + "RealCheck" + suffix))
                if count is not None and (count < 0 or (count != 0 and not checked_unit(row.get(unit_field)))):
                    raise EngineError(str(entry.get("gs") or "SKU") + " 实盘数量或单位异常")
        ref_factor = entry.get("ref_factor")
        if isinstance(ref_factor, Decimal) and ref_factor > 0:
            est_total = total + sum((cnt * ref_factor for _, cnt in missing_counts), Decimal(0))
            if estimated_out is not None:
                estimated_out.append({
                    "gs": entry["gs"],
                    "short_name": entry.get("short_name") or entry["gs"],
                    "estimated_value": _float(est_total),
                    "unit": base_unit,
                    "ref_factor": _float(ref_factor),
                    "estimated": True,
                })
            missing_factors.extend(
                f"物料 {entry['gs']} 缺字典精确换算({source}→{base_unit})，F列留空；估算·参考系数={_fmt(ref_factor)} → 约{_fmt(est_total)}{base_unit}"
                for source in sorted(missing)
            )
        else:
            missing_factors.extend(
                f"物料 {entry['gs']} 缺字典换算因子({source}→{base_unit})，单位未匹配字典换算，已保留原文并将基准数值留空"
                for source in sorted(missing)
            )
        return None, base_unit
    return total, base_unit


def _amount_text(value, unit):
    if value is None:
        return ""
    return _fmt(_num(value, Decimal(0))) + (str(unit) if unit else "?")


def inventory_text(row):
    large = row.get("purchaseUnitName")
    small = row.get("shopCheckUnitName")

    def parts(prefix):
        def key(end):
            return prefix + "RealCheck" + end if prefix else "realCheck" + end

        return (
            _amount_text(row.get(key("PurchaseStock")), large)
            + _amount_text(row.get(key("Stock")), small)
        )

    cold = parts("freeze")
    fresh = parts("unfreeze")
    if cold or fresh:
        return "冷冻" + cold + " 冷藏" + fresh
    return parts("")


def is_excluded(code, name, low_codes):
    return not code or code in low_codes or bool(OFF_PATTERN.search(str(name or "")))


def is_potential_new_sku(name):
    return bool(PENDING_PATTERN.search(str(name or "")))


def _pending_collect(store, code, name, module):
    if not code:
        return
    record = store.setdefault(code, {"gs": code, "name": str(name or ""), "modules": set()})
    if not record["name"] and name:
        record["name"] = str(name)
    if module not in record["modules"]:
        record["modules"].add(module)


def _pending_list(store):
    result = []
    for code in sorted(store):
        item = store[code]
        result.append(
            {"gs": code, "name": item.get("name") or "", "modules": sorted(item.get("modules") or [])}
        )
    return result


def _norm_match_key(text):
    return re.sub(r"[\s\-_·/\\（）()【】\[\]:：]+", "", str(text or "")).lower()


def _explicit_prep_gs(prep, valid_entries):
    valid_codes = {entry["gs"] for entry, _, _ in valid_entries}
    for value in (
        _gs_code(prep),
        prep.get("main_gs"),
        prep.get("matched_gs"),
    ):
        code = str(value or "").strip()
        if code:
            return code
    material_code = str(prep.get("materialCode") or prep.get("material_code") or "").strip()
    if material_code.startswith("GS") and material_code in valid_codes:
        return material_code
    return ""


def _fruit_prep_match_detailed(prep_name, valid_entries):
    name = str(prep_name or "")
    if "清洗" not in name and "预处理" not in name:
        return [], "", ""
    matched = []
    seen = set()
    if "橙" in name:
        clean_key = "鲜橙"
        match_rule = "fruit_orange"
        for entry, _spec, _row in valid_entries:
            hay = entry["raw_name"] + " " + entry["short_name"]
            if "橙" in hay and ("鲜" in hay or "鲜橙" in hay) and entry["gs"] not in seen:
                seen.add(entry["gs"])
                matched.append(entry)
        return matched, clean_key, match_rule
    if "柠檬" in name:
        clean_key = "鲜柠檬"
        match_rule = "fruit_lemon"
        for entry, _spec, _row in valid_entries:
            hay = entry["raw_name"] + " " + entry["short_name"]
            if "柠檬" in hay and ("鲜" in hay or "香水柠檬" in hay) and entry["gs"] not in seen:
                seen.add(entry["gs"])
                matched.append(entry)
        return matched, clean_key, match_rule
    norm_name = _norm_match_key(name)
    hit_keys = []
    for entry, _spec, _row in valid_entries:
        short_norm = _norm_match_key(entry.get("short_name") or "")
        if short_norm and short_norm in norm_name and entry["gs"] not in seen:
            seen.add(entry["gs"])
            matched.append(entry)
            if short_norm not in hit_keys:
                hit_keys.append(short_norm)
    clean_key = "/".join(hit_keys) or norm_name
    return matched, clean_key, "short_name"


def _format_mapping_conflict(conflict):
    parts = []
    for cand in conflict.get("candidates") or []:
        row_tag = (
            f"第{cand['row_num']}行"
            if cand.get("row_num") is not None
            else ("自动建典" if cand.get("source") == "auto_bootstrap" else "字典行")
        )
        short = cand.get("short_name") or cand.get("raw_name") or ""
        parts.append(f"{cand['gs']}({row_tag}/{short})" if short else f"{cand['gs']}({row_tag})")
    prep_label = conflict.get("material_name") or conflict.get("material_code") or "未知"
    return (
        f"清洗预处理对应多个主 SKU，请核对字典 "
        f"[模块={conflict.get('module') or 'inventory'}, "
        f"清洗键={conflict.get('clean_key') or prep_label}, "
        f"预处理={prep_label}, 候选={'、'.join(parts)}]"
    )


def _wash_group(prep_name, rule, matches):
    """Only LEAP's own fresh-fruit group can share an unbranded wash count."""
    if rule not in ("fruit_lemon", "fruit_orange") or "清洗" not in prep_name or not matches:
        return None
    fruit = "香水柠檬" if rule == "fruit_lemon" else "鲜橙"
    if not re.search(re.escape(fruit) + r"[\s·\-－]*清洗", prep_name):
        return None
    group_ids = {str(raw.get("goodsId") or "").strip() for _, raw, _ in matches}
    if len(group_ids) != 1 or "" in group_ids:
        return None
    if any(_norm_match_key(raw.get("goodsName")) != fruit or computed["unit"] != "个"
           for _, raw, computed in matches):
        return None
    return fruit


def _wash_breakdown(name, members, ready, carrier):
    # Preserve physical packs, including ones with no reliable pieces-per-bag factor.
    units = {}
    details = []
    for entry, raw, computed in members:
        details.append({"gs": entry["gs"], "text": computed["unwashed"]})
        for field, unit_field in (("realCheckPurchaseStock", "purchaseUnitName"),
                                  ("realCheckStock", "shopCheckUnitName")):
            qty = _num(raw.get(field), Decimal(0))
            if qty:
                unit = str(raw.get(unit_field) or "").strip()
                units[unit] = units.get(unit, Decimal(0)) + qty

    def display():
        return " + ".join(_fmt(units[u]) + u for u in sorted(units, key=lambda u: (u == "个", u))) or "0个"

    unwashed = display()
    if ready:
        units["个"] = units.get("个", Decimal(0)) + ready
    return {"name": name, "unwashed": unwashed, "ready": _fmt(ready) + "个",
            "total": display(), "members": details, "ledger_gs": carrier}


def normalize_inventory(
    ds,
    dictionary,
    low_codes,
    inventory_rows,
    prepared_rows=None,
    pending=None,
    isolate_conflicts=True,
    auto_new_codes=None,
):
    dic = _coerce_dictionary(dictionary)
    low = _coerce_low(low_codes)
    pending_store = pending if isinstance(pending, dict) else {}
    prepared_rows = list(prepared_rows or [])
    inventory_rows = list(inventory_rows or [])
    auto_new = {str(c).strip() for c in (auto_new_codes or ()) if str(c).strip()}
    filtered = 0
    issues = []
    warnings = []
    mapping_conflicts = []
    isolated_count = 0

    grouped = {}
    doc_order = []
    for raw in inventory_rows:
        if not isinstance(raw, dict):
            continue
        document = str(
            raw.get("document") or raw.get("inventory_no") or raw.get("inventoryNo") or raw.get("code") or ""
        )
        if document not in grouped:
            grouped[document] = []
            doc_order.append(document)
        grouped[document].append(raw)

    prep_by_doc = {}
    fallback_document = doc_order[0] if len(doc_order) == 1 else ""
    for prep in prepared_rows:
        document = str(prep.get("document") or prep.get("inventory_no") or prep.get("inventoryNo") or "")
        if not document and fallback_document:
            document = fallback_document
        material_key = str(
            prep.get("materialCode") or prep.get("material_code") or prep.get("materialName") or ""
        )
        key = (document, material_key)
        if key in prep_by_doc:
            raise EngineError("预制批次重复")
        prep_by_doc[key] = prep

    output = []
    index = {}
    merged_count = 0
    wash_stock = []
    estimated_refs = []
    documents = len(doc_order)
    for document in doc_order:
        valid = []
        for raw in grouped[document]:
            code = _gs_code(raw)
            entry = dic.get(code)
            spec_name = str(raw.get("specName") or raw.get("spec_name") or raw.get("goodsName") or "")
            if entry:
                full_name = spec_name + " " + entry["raw_name"] + " " + entry["short_name"]
                isolated = str(entry.get("status") or "").startswith("隔离")
            else:
                full_name = spec_name
                isolated = False
            if entry is None or isolated or is_excluded(code, full_name, low):
                filtered += 1
                if entry is None and code and code not in low and not OFF_PATTERN.search(full_name):
                    if is_potential_new_sku(full_name):
                        _pending_collect(pending_store, code, spec_name, "inventory")
                continue
            row_est = []
            value, unit = dictionary_base(raw, entry, missing_factors=warnings, estimated_out=row_est)
            estimated_refs.extend(row_est)
            if any(
                key in raw
                for key in (
                    "realCheckStock", "realCheckPurchaseStock", "freezeRealCheckStock",
                    "freezeRealCheckPurchaseStock", "unfreezeRealCheckStock",
                    "unfreezeRealCheckPurchaseStock",
                )
            ):
                text = inventory_text(raw)
            else:
                text = str(raw.get("text") or "").strip()
            if not text:
                raise EngineError(code + " 盘点文本缺失")
            valid.append((entry, raw, {"value": value, "unit": unit, "text": text,
                                       "unwashed": text, "est": row_est[0] if row_est else None}))

        preps = [prep for (doc_key, _material), prep in prep_by_doc.items() if doc_key == document]
        washes = {}
        for prep in preps:
            prep_name = str(prep.get("materialName") or prep.get("material_name") or prep.get("name") or "")
            material_code = str(prep.get("materialCode") or prep.get("material_code") or "").strip()
            explicit = _explicit_prep_gs(prep, valid)
            if explicit:
                matched_entries = [entry for entry, _, _ in valid if entry["gs"] == explicit][:1]
                clean_key = explicit
                match_rule = "exact_gs"
            else:
                matched_entries, clean_key, match_rule = _fruit_prep_match_detailed(prep_name, valid)
            targets = [entry["gs"] for entry in matched_entries]
            if not targets:
                if "清洗" in prep_name and any(k in prep_name for k in FRUIT_KEYWORDS):
                    warnings.append("清洗水果没有同单可核对的原果，请核对品名及字典，未自动计入")
                continue
            members = [item for item in valid if item[0]["gs"] in targets]
            if len(members) != len(targets):
                raise EngineError("同一盘点单水果规格重复，请核对原果明细")
            fruit = _wash_group(prep_name, match_rule, members)
            if len(targets) > 1 and not fruit:
                conflict_key = f"inventory|{document}|{material_code or clean_key}|{clean_key}"[:160]
                conflict = {
                    "conflict_key": conflict_key,
                    "kind": "ambiguous_sku_mapping",
                    "label": "多主映射冲突",
                    "module": "inventory",
                    "document": document,
                    "material_code": material_code,
                    "material_name": prep_name,
                    "clean_key": clean_key,
                    "match_rule": match_rule,
                    "action": "isolated_skip",
                    "candidates": [
                        {
                            "gs": entry["gs"],
                            "row_num": None if entry["gs"] in auto_new else entry.get("row_num"),
                            "short_name": entry.get("short_name") or "",
                            "raw_name": entry.get("raw_name") or "",
                            "source": "auto_bootstrap" if entry["gs"] in auto_new else "dictionary",
                        }
                        for entry in matched_entries
                    ],
                }
                detail = _format_mapping_conflict(conflict)
                if not isolate_conflicts:
                    raise EngineError(detail)
                mapping_conflicts.append(conflict)
                warnings.append(detail)
                isolated_count += 1
                continue
            # 02 is keyed by day and GS. Carry the shared quantity exactly once
            # on an exact-count row, preferring the earliest dictionary entry.
            # This is a ledger location only, never evidence of supplier origin.
            target_item = min(members, key=lambda item: (
                item[2]["value"] is None, item[0].get("row_num") or float("inf"), item[0]["gs"]))
            entry, raw, computed = target_item
            qty = _num(prep.get("realCheckStock"))
            if qty is None:
                raise EngineError("清洗预处理缺少实盘数量")
            prep_unit = str(
                prep.get("unit") or prep.get("useUnitName") or prep.get("unitName") or ""
            ).strip()
            if computed["unit"] != "个" or prep_unit != "个":
                raise EngineError("清洗单位异常")
            batches = prep.get("batches") or []
            if batches:
                batch_total = Decimal(0)
                seen_batches = set()
                for batch in batches:
                    number = str(batch.get("batchNo") or "").strip() if isinstance(batch, dict) else ""
                    part = _num(batch.get("realCheckStock")) if isinstance(batch, dict) else None
                    if part is None or part < 0 or (number and number in seen_batches):
                        raise EngineError("清洗批次数量异常或批次重复")
                    if number:
                        seen_batches.add(number)
                    batch_total += part
                if batch_total != qty:
                    raise EngineError("清洗批次合计不一致")
            if qty < 0:
                raise EngineError("清洗预处理实盘数量不可为负")
            key = tuple(sorted(targets))
            group = washes.setdefault(key, {
                "name": fruit or str(raw.get("goodsName") or entry["short_name"]),
                "members": members, "carrier": target_item, "ready": Decimal(0),
            })
            group["ready"] += qty
            merged_count += 1

        for group in washes.values():
            entry, _, computed = group["carrier"]
            qty = group["ready"]
            wash_stock.append(_wash_breakdown(group["name"], group["members"], qty, entry["gs"]))
            computed["washed"] = computed.get("washed", Decimal(0)) + qty
        for _, _, computed in valid:
            if "washed" not in computed:
                continue
            qty = computed["washed"]
            if computed["value"] is not None:
                computed["value"] += qty
            elif computed.get("est") is not None:
                computed["est"]["estimated_value"] = _float(Decimal(str(computed["est"]["estimated_value"])) + qty)
            computed["text"] += "+清洗" + _fmt(qty) + "个"

        for entry, raw, computed in valid:
            code = entry["gs"]
            row = [
                ds, _weekday(ds), code, entry["short_name"], computed["text"],
                _float(computed["value"]), None, CLOSED_TAG,
            ]
            key = ds + "|" + code
            if key in index:
                if not _rows_equal(index[key], row):
                    raise EngineError("02 幂等键出现不同内容：" + key)
                continue
            index[key] = row
            output.append(row)

    return {
        "rows": output,
        "documents": documents,
        "filtered_misc": filtered,
        "prepared_merged": merged_count,
        "wash_stock": wash_stock,
        "prepared_isolated": isolated_count,
        "prepared_ignored": len(prep_by_doc) - merged_count - isolated_count,
        "mapping_conflicts": mapping_conflicts,
        "issues": list(dict.fromkeys(issues + warnings)),
        "warnings": list(dict.fromkeys(warnings)),
        "estimated_references": estimated_refs,
        "pending_new_skus": _pending_list(pending_store),
    }


# ---------------------------------------------------------------------------
# Order / arrival / thaw normalization
# ---------------------------------------------------------------------------

def normalize_orders(ds, dictionary, low_codes, order_rows):
    dic = _coerce_dictionary(dictionary)
    low = _coerce_low(low_codes)
    grouped = {}
    doc_order = []
    for raw in order_rows or []:
        if not isinstance(raw, dict):
            continue
        number = str(
            raw.get("document") or raw.get("order_no") or raw.get("orderNo") or raw.get("no") or ""
        )
        if not number:
            raise EngineError("订货单号缺失")
        if number not in grouped:
            grouped[number] = []
            doc_order.append(number)
        grouped[number].append(raw)

    output = []
    index = {}
    filtered_zero = 0
    filtered_misc = 0
    pending_store = {}
    issues = []
    source_items = 0
    for number in doc_order:
        items = grouped[number]
        source_items += len(items)
        pairs = []
        for raw in items:
            qty = _num(raw.get("orderQuantity", raw.get("qty")))
            suggestion = _num(raw.get("suggestQuantity", raw.get("suggestion")))
            pairs.append((qty, suggestion))
        unchanged = bool(pairs) and all(
            qty is not None and suggestion is not None and qty == suggestion for qty, suggestion in pairs
        )
        for raw, (qty, suggestion) in zip(items, pairs):
            if qty is None:
                raise EngineError("订货数量缺失")
            code = _gs_code(raw)
            spec_name = str(raw.get("specName") or raw.get("spec_name") or raw.get("goodsName") or "")
            kind = str(raw.get("type") or raw.get("typeDesc") or raw.get("kind") or "")
            entry = dic.get(code)
            if qty == 0 and suggestion == 0:
                filtered_zero += 1
                if (
                    entry is None and code and code not in low
                    and not OFF_PATTERN.search(spec_name)
                    and is_potential_new_sku(spec_name)
                ):
                    _pending_collect(pending_store, code, spec_name, "order")
                continue
            main = (
                entry is not None
                and not str(entry.get("status") or "").startswith("隔离")
                and not is_excluded(
                    code, spec_name + " " + (entry["raw_name"] if entry else "") + " " + (entry["short_name"] if entry else ""), low
                )
            )
            company = kind == "公司统一补货"
            if not code or (not main and not company):
                filtered_misc += 1
                if (
                    entry is None and code and code not in low
                    and not OFF_PATTERN.search(spec_name)
                    and is_potential_new_sku(spec_name)
                ):
                    _pending_collect(pending_store, code, spec_name, "order")
                continue
            if (
                entry is None and code and code not in low
                and not OFF_PATTERN.search(spec_name)
                and is_potential_new_sku(spec_name)
            ):
                _pending_collect(pending_store, code, spec_name, "order")
            short = entry["short_name"] if main and entry else str(raw.get("goodsName") or spec_name)
            note = AUTO_NOTE if unchanged else ""
            if not main:
                note = (note + " 公司配货·表外").strip()
            tag = {"自动订货": "自动单", "手动订货": "手动单"}.get(kind, kind)
            delta = _float(qty - suggestion) if suggestion is not None else None
            row = [
                ds,
                _weekday(ds),
                number,
                tag,
                raw.get("arrival", raw.get("dlyTimePlan")),
                raw.get("coverage", raw.get("dlyDaysNum")),
                code,
                spec_name,
                short,
                "是" if main else "否",
                None,
                _float(suggestion) if suggestion is not None else None,
                raw.get("unit", ""),
                None,
                _float(qty),
                delta,
                note,
            ]
            key = number + "|" + code
            if key in index:
                if not _rows_equal(index[key], row):
                    raise EngineError("03 幂等键出现不同内容：" + key)
                continue
            index[key] = row
            output.append(row)
    return {
        "rows": output,
        "documents": len(doc_order),
        "source_items": source_items,
        "filtered_zero": filtered_zero,
        "filtered_misc": filtered_misc,
        "issues": issues,
        "pending_new_skus": _pending_list(pending_store),
    }


def normalize_arrivals(ds, dictionary, low_codes, arrival_rows):
    dic = _coerce_dictionary(dictionary)
    low = _coerce_low(low_codes)
    output = []
    index = {}
    pending_store = {}
    issues = []
    documents = set()
    zero_arrivals = 0
    outside = 0
    for raw in arrival_rows or []:
        if not isinstance(raw, dict):
            continue
        number = str(
            raw.get("document") or raw.get("arrival_no") or raw.get("arrivalNo")
            or raw.get("dlyNo") or raw.get("no") or ""
        )
        if not number:
            raise EngineError("到货单号缺失")
        documents.add(number)
        code = _gs_code(raw)
        spec_name = str(raw.get("specName") or raw.get("spec_name") or raw.get("name") or raw.get("goodsName") or "")
        entry = dic.get(code)
        main = (
            entry is not None
            and not str(entry.get("status") or "").startswith("隔离")
            and not is_excluded(
                code, spec_name + " " + (entry["raw_name"] if entry else "") + " " + (entry["short_name"] if entry else ""), low
            )
        )
        due = None
        for key in ("due", "expected", "dlyQuantity", "orderQuantity"):
            if raw.get(key) is not None and str(raw.get(key)).strip() != "":
                due = _num(raw.get(key))
                break
        received = None
        for key in ("received", "actual", "actualQuantity", "recQuantity"):
            if raw.get(key) is not None and str(raw.get(key)).strip() != "":
                received = _num(raw.get(key))
                break
        if due is None or received is None:
            raise EngineError("到货应到或实收数量缺失")
        unit = str(raw.get("unit") or "").strip()
        if not unit:
            raise EngineError("到货单位缺失")
        delta = received - due
        tag = raw.get("tag")
        if not tag:
            if received == 0 and due > 0:
                tag = "零到货"
            elif delta < 0:
                tag = "短到"
            elif delta > 0:
                tag = "多到"
            else:
                tag = "已核销"
        tag = str(tag)
        if not main:
            tag += "·表外" + ("低值易耗" if code in low else "宣传物料")
            outside += 1
            if (
                entry is None and code and code not in low
                and not OFF_PATTERN.search(spec_name)
                and is_potential_new_sku(spec_name)
            ):
                _pending_collect(pending_store, code, spec_name, "arrival")
        elif entry is None and code and code not in low and not OFF_PATTERN.search(spec_name) and is_potential_new_sku(spec_name):
            _pending_collect(pending_store, code, spec_name, "arrival")
        short = entry["short_name"] if main and entry else ""
        row_code = code or "待盘点补码"
        auto = raw.get("auto")
        manual = raw.get("manual")
        row = [
            ds,
            number,
            row_code,
            spec_name,
            short,
            _float(_num(auto)) if auto is not None and str(auto) != "" else None,
            _float(_num(manual)) if manual is not None and str(manual) != "" else None,
            _float(due),
            _float(received),
            unit,
            _float(delta),
            tag,
        ]
        key = number + "|" + row_code
        if key in index:
            if not _rows_equal(index[key], row):
                raise EngineError("04 幂等键出现不同内容：" + key)
            continue
        index[key] = row
        output.append(row)
        if received == 0:
            zero_arrivals += 1
    return {
        "rows": output,
        "documents": len(documents),
        "zero_arrivals": zero_arrivals,
        "outside_dictionary": outside,
        "issues": issues,
        "pending_new_skus": _pending_list(pending_store),
    }


def normalize_thaw(thaw_rows):
    rows = [row for row in (thaw_rows or []) if isinstance(row, dict)]
    documents = {
        str(row.get("document") or row.get("unfreezeNo") or row.get("no") or "")
        for row in rows
        if row.get("document") or row.get("unfreezeNo") or row.get("no")
    }
    return {
        "documents": len(documents),
        "rows": len(rows),
        "usage": "仅核对冷冻转可售，不增加总库存",
    }


def _merge_pending(*lists):
    merged = {}
    for items in lists:
        for item in items or []:
            code = item.get("gs") or ""
            if not code:
                continue
            record = merged.setdefault(code, {"gs": code, "name": item.get("name") or "", "modules": set()})
            if not record["name"] and item.get("name"):
                record["name"] = item["name"]
            record["modules"].update(item.get("modules") or [])
    return _pending_list(merged)


def candidate_sheets(reconciled):
    mapping = {}
    for module, sheet in MODULE_TO_SHEET.items():
        if module in reconciled.get("rows", {}):
            mapping[sheet] = reconciled["rows"][module]
    return mapping


def reconcile(ds, dictionary_table, low_table, docs, modules=None, auto_new_codes=None, isolate_conflicts=True):
    """Pure reconciliation of collected documents into candidate ledger rows."""
    dictionary = parse_dictionary(dictionary_table)
    low_codes = parse_low_value_codes(low_table)
    docs = docs or {}
    selected = set(ALL_MODULES if modules is None else modules)
    result = {
        "date": ds,
        "rows": {},
        "counts": {},
        "filtered_misc": 0,
        "filtered_zero": 0,
        "filtered_details": {
            "inventory_excluded": 0,
            "order_excluded": 0,
            "order_zero": 0,
            "arrival_outside_dictionary": 0,
        },
        "pending_new_skus": [],
        "mapping_conflicts": [],
        "estimated_references": [],
        "issues": [],
        "warnings": [],
    }
    pending_lists = []
    if "inventory" in selected:
        inv = normalize_inventory(
            ds,
            dictionary,
            low_codes,
            docs.get("inventory", []),
            docs.get("prepared", []),
            isolate_conflicts=isolate_conflicts,
            auto_new_codes=auto_new_codes,
        )
        result["rows"]["inventory"] = inv["rows"]
        result["wash_stock"] = inv["wash_stock"]
        result["counts"]["inventory"] = {
            "documents": inv["documents"],
            "rows": len(inv["rows"]),
            "prepared_merged": inv["prepared_merged"],
            "prepared_isolated": inv.get("prepared_isolated", 0),
            "mapping_conflicts": len(inv.get("mapping_conflicts") or []),
        }
        result["filtered_details"]["inventory_excluded"] = inv["filtered_misc"]
        result["filtered_misc"] += inv["filtered_misc"]
        result["mapping_conflicts"].extend(inv.get("mapping_conflicts") or [])
        result["issues"].extend(inv["issues"])
        result["warnings"].extend(inv["warnings"])
        result["estimated_references"].extend(inv.get("estimated_references") or [])
        pending_lists.append(inv["pending_new_skus"])
        for row in inv["rows"]:
            if row[2] in low_codes or row[2] not in dictionary:
                raise EngineError("02 白名单校验失败：包含非字典或低值易耗编码")
    else:
        result["counts"]["inventory"] = {
            "documents": 0,
            "rows": 0,
            "prepared_merged": 0,
            "prepared_isolated": 0,
            "mapping_conflicts": 0,
        }
    if "order" in selected:
        orders = normalize_orders(ds, dictionary, low_codes, docs.get("order", []))
        result["rows"]["order"] = orders["rows"]
        result["counts"]["order"] = {
            "documents": orders["documents"],
            "rows": len(orders["rows"]),
            "source_items": orders["source_items"],
            "filtered_zero": orders["filtered_zero"],
            "filtered_misc": orders["filtered_misc"],
        }
        result["filtered_details"]["order_excluded"] = orders["filtered_misc"]
        result["filtered_details"]["order_zero"] = orders["filtered_zero"]
        result["filtered_misc"] += orders["filtered_misc"]
        result["filtered_zero"] += orders["filtered_zero"]
        result["issues"].extend(orders["issues"])
        pending_lists.append(orders["pending_new_skus"])
    else:
        result["counts"]["order"] = {"documents": 0, "rows": 0, "filtered_zero": 0}
    if "arrival" in selected:
        arrivals = normalize_arrivals(ds, dictionary, low_codes, docs.get("arrival", []))
        result["rows"]["arrival"] = arrivals["rows"]
        result["counts"]["arrival"] = {
            "documents": arrivals["documents"],
            "rows": len(arrivals["rows"]),
            "zero_arrivals": arrivals["zero_arrivals"],
            "outside_dictionary": arrivals["outside_dictionary"],
        }
        result["filtered_details"]["arrival_outside_dictionary"] = arrivals["outside_dictionary"]
        result["issues"].extend(arrivals["issues"])
        pending_lists.append(arrivals["pending_new_skus"])
    else:
        result["counts"]["arrival"] = {"documents": 0, "rows": 0, "zero_arrivals": 0}
    if "thaw" in selected:
        result["counts"]["thaw"] = normalize_thaw(docs.get("thaw", []))
    else:
        result["counts"]["thaw"] = {"documents": 0, "rows": 0, "usage": "仅核对冷冻转可售，不增加总库存"}
    result["pending_new_skus"] = _merge_pending(*pending_lists)
    return result


# ---------------------------------------------------------------------------
# Pure-stdlib CDP WebSocket client and read-only LEAP collector
# ---------------------------------------------------------------------------

def _exact(stream, count):
    data = stream.read(count)
    if data is None or len(data) != count:
        raise OSError("incomplete WebSocket frame")
    return data


class _StdlibWebSocket:
    def __init__(self, ws_url, timeout=30.0):
        parsed = urlsplit(ws_url)
        if parsed.scheme != "ws" or not parsed.hostname:
            raise EngineError("非本机调试 WebSocket 地址")
        if parsed.hostname not in ("127.0.0.1", "localhost", "::1"):
            raise EngineError("仅支持本机调试 WebSocket")
        port = parsed.port or 80
        if not re.fullmatch(r"/devtools/(?:page|browser)/[A-Za-z0-9_-]+", parsed.path):
            raise EngineError("非法的调试页地址")
        self.sock = socket.create_connection((parsed.hostname, port), timeout=timeout)
        self.stream = self.sock.makefile("rb")
        key = base64.b64encode(os.urandom(16)).decode("ascii")
        host_header = parsed.hostname + (":" + str(port) if port not in (80, 443) else "")
        request = (
            "GET %s HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\n"
            "Connection: Upgrade\r\nSec-WebSocket-Version: 13\r\n"
            "Sec-WebSocket-Key: %s\r\n\r\n" % (parsed.path, host_header, key)
        )
        self.sock.sendall(request.encode("ascii"))
        status = self.stream.readline(256)
        if b" 101 " not in status:
            self.close()
            raise OSError("WebSocket upgrade failed")
        headers = http.client.parse_headers(self.stream)
        digest = hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode("ascii")).digest()
        if headers.get("Sec-WebSocket-Accept") != base64.b64encode(digest).decode("ascii"):
            self.close()
            raise OSError("WebSocket handshake failed")

    def _send_frame(self, opcode, payload):
        length = len(payload)
        first = 0x80 | (opcode & 0x0F)
        if length < 126:
            header = bytes([first, 0x80 | length])
        elif length < 65536:
            header = bytes([first, 0xFE]) + struct.pack("!H", length)
        else:
            header = bytes([first, 0xFF]) + struct.pack("!Q", length)
        mask = os.urandom(4)
        masked = bytes(byte ^ mask[idx % 4] for idx, byte in enumerate(payload))
        self.sock.sendall(header + mask + masked)

    def send_json(self, obj):
        self._send_frame(1, json.dumps(obj, ensure_ascii=False).encode("utf-8"))

    def recv_json(self):
        chunks = []
        message_opcode = None
        total = 0
        for _ in range(4096):
            flags, second = _exact(self.stream, 2)
            fin = bool(flags & 0x80)
            opcode = flags & 0x0F
            masked = bool(second & 0x80)
            size = second & 0x7F
            if size == 126:
                size = struct.unpack("!H", _exact(self.stream, 2))[0]
            elif size == 127:
                size = struct.unpack("!Q", _exact(self.stream, 8))[0]
            mask = _exact(self.stream, 4) if masked else None
            if size > 64 * 1024 * 1024:
                raise ValueError("WebSocket frame too large")
            payload = _exact(self.stream, size)
            if mask:
                payload = bytes(byte ^ mask[idx % 4] for idx, byte in enumerate(payload))
            if opcode == 9:  # ping
                self._send_frame(10, payload)
                continue
            if opcode == 10:  # pong
                continue
            if opcode == 8:
                raise OSError("WebSocket closed")
            if opcode in (1, 2):
                if message_opcode is not None:
                    raise ValueError("unexpected data frame")
                message_opcode = opcode
                chunks = [payload]
                total = len(payload)
            elif opcode == 0:
                if message_opcode is None:
                    raise ValueError("unexpected continuation frame")
                chunks.append(payload)
                total += len(payload)
            else:
                raise ValueError("unsupported WebSocket opcode")
            if total > 64 * 1024 * 1024:
                raise ValueError("WebSocket message too large")
            if fin and message_opcode is not None:
                data = b"".join(chunks)
                if message_opcode != 1:
                    raise ValueError("WebSocket message is not text")
                return json.loads(data.decode("utf-8"))
        raise OSError("WebSocket frame limit exceeded")

    def close(self):
        try:
            if getattr(self, "stream", None):
                self.stream.close()
        except Exception:
            pass
        try:
            if getattr(self, "sock", None):
                self.sock.close()
        except Exception:
            pass


def _validate_cdp_url(cdp_url):
    parsed = urlsplit(str(cdp_url or ""))
    if parsed.scheme != "http" or not parsed.hostname:
        raise EngineError("CDP 地址需为 http://127.0.0.1:9222 形式")
    if parsed.username is not None or parsed.password is not None:
        raise EngineError("CDP 地址不得包含凭据")
    try:
        port = parsed.port
    except ValueError:
        raise EngineError("CDP 端口无效") from None
    if port is None:
        port = 80
    if parsed.hostname not in ("127.0.0.1", "localhost", "::1"):
        raise EngineError("仅支持本机 CDP 调试地址")
    if parsed.path.strip("/") or parsed.query or parsed.fragment:
        raise EngineError("CDP 地址仅允许本机端口")
    base_path = parsed.path.rstrip("/")
    return parsed.scheme, parsed.hostname, port, base_path


def _discover_ws_url(cdp_url):
    _, host, port, _ = _validate_cdp_url(cdp_url)
    def local_json(endpoint):
        conn = http.client.HTTPConnection(host, port, timeout=4)
        try:
            conn.request("GET", endpoint)
            response = conn.getresponse()
            if response.status != 200:
                raise ValueError()
            return json.loads(response.read(4 * 1024 * 1024))
        except Exception as exc:
            raise EngineError("请启动专用 Chrome 并登录 LEAP") from exc
        finally:
            conn.close()

    pages = local_json("/json/list")
    if not isinstance(pages, list):
        raise EngineError("调试页列表格式异常")
    origins = {"https://" + LEAP_PAGE_HOST, LEAP_ORIGIN_STOCK, LEAP_ORIGIN_ORDER}
    tab = None
    for item in pages:
        if not isinstance(item, dict) or item.get("type") != "page":
            continue
        try:
            page = urlsplit(str(item.get("url") or ""))
        except ValueError:
            continue
        if page.scheme + "://" + page.netloc in origins:
            tab = item
            break
    # A valid browser session need not have any LEAP tab open.
    if tab is None:
        tab = local_json("/json/version")
    ws_url = str(tab.get("webSocketDebuggerUrl") or "")
    try:
        ws = urlsplit(ws_url)
        ws_host = ws.hostname
        ws_port = ws.port or 80
    except ValueError:
        raise EngineError("调试会话地址异常") from None
    allowed_hosts = {host}
    if host in ("127.0.0.1", "localhost", "::1"):
        allowed_hosts.update({"127.0.0.1", "localhost", "::1"})
    if ws.username or ws.password or ws.query or ws.fragment or ws.scheme != "ws" or ws_host not in allowed_hosts or ws_port != port:
        raise EngineError("非本机调试会话")
    if not re.fullmatch(r"/devtools/(?:page|browser)/[A-Za-z0-9_-]+", ws.path):
        raise EngineError("非法的调试页地址")
    return ws_url


class LeapReadOnlyClient:
    """Strict whitelist client with serial >= 2.4s spacing and zero write APIs."""

    def __init__(self, cdp_url=DEFAULT_CDP_URL, min_interval=REQUEST_INTERVAL,
                 clock=time.monotonic, sleep=time.sleep, timeout=30.0, ws_factory=None):
        self.cdp_url = cdp_url or DEFAULT_CDP_URL
        ws_url = _discover_ws_url(self.cdp_url)
        factory = ws_factory if ws_factory is not None else (lambda url: _StdlibWebSocket(url, timeout=timeout))
        self.factory = factory
        self.control = self.ws = factory(ws_url)
        self.page_url = ws_url.split("/devtools/")[0] + "/devtools/page/"
        self.temporary = None
        self.min_interval = max(REQUEST_INTERVAL, float(min_interval))
        self.clock = clock
        self.sleep = sleep
        self.contexts = {}
        self.audit = []
        self._seq = 0
        self._last = None
        try:
            if "/devtools/page/" in ws_url:
                self._call("Runtime.enable")
        except Exception:
            self.close()
            raise

    def _prepare(self, origin):
        # Use the same browser profile. Supply an inert document locally via CDP,
        # never load a portal, its scripts, forms, favicons or service workers.
        if not self.temporary:
            target = self._call("Target.createTarget", {"url": "about:blank", "background": True})
            tid = target.get("targetId", "")
            if not re.fullmatch("[a-zA-Z0-9_-]+", tid):
                raise EngineError("无法创建临时只读页")
            self.temporary = tid
            self.ws = self.factory(self.page_url + tid)
            self._call("Network.setBypassServiceWorker", {"bypass": True})
            self._call("Page.enable")
        self.contexts.clear()
        self._call("Fetch.enable", {"patterns": [{"resourceType": "Document"}]})
        self._call("Page.navigate", {"url": origin + "/"})
        self._call("Fetch.disable")
        self._call("Runtime.disable")
        self._call("Runtime.enable")
        if origin not in self.contexts:
            raise EngineError("无法建立 LEAP 只读上下文，请检查专用 Chrome 登录状态")

    def _call(self, method, params=None):
        self._seq += 1
        request_id = self._seq
        message = {"id": request_id, "method": method}
        if params is not None:
            message["params"] = params
        self.ws.send_json(message)
        for _ in range(10000):
            response = self.ws.recv_json()
            if not isinstance(response, dict):
                continue
            event = response.get("method")
            if event == "Fetch.requestPaused" and self.temporary:
                # Do not call _call recursively here: navigate may finish first.
                self._seq += 1
                self.ws.send_json({"id": self._seq, "method": "Fetch.fulfillRequest", "params": {
                    "requestId": response["params"]["requestId"], "responseCode": 200,
                    "responseHeaders": [{"name": "Content-Type", "value": "text/html"},
                                        {"name": "Cache-Control", "value": "no-store"}],
                    "body": base64.b64encode(b'<!doctype html><link rel="icon" href="data:,">').decode(),
                }})
            if event == "Runtime.executionContextsCleared":
                self.contexts.clear()
            if event == "Runtime.executionContextDestroyed":
                dead = response["params"].get("executionContextId")
                self.contexts = {k: v for k, v in self.contexts.items() if v != dead}
            if event == "Runtime.executionContextCreated":
                context = response.get("params", {}).get("context", {})
                if context.get("auxData", {}).get("isDefault") and context.get("origin"):
                    self.contexts.setdefault(context["origin"], context.get("id"))
            if response.get("id") == request_id:
                if "result" not in response:
                    raise EngineError("LEAP 会话上下文已变化，请重试")
                return response["result"]
        raise EngineError("CDP 响应超时")

    def query(self, key, **params):
        if key not in READ_ENDPOINTS:
            raise ReadOnlyViolation("不允许的只读接口：" + str(key))
        origin, method, path = READ_ENDPOINTS[key]
        allowed_methods = {entry[1] for entry in READ_ENDPOINTS.values()}
        if method not in ("GET", "POST") or method not in allowed_methods:
            raise ReadOnlyViolation("只读接口方法异常")
        if origin not in self.contexts:
            self._prepare(origin)
        if key == "ags":
            path += "?id=" + str(int(params["id"]))
        wait = 0.0
        if self._last is not None:
            wait = self._last + self.min_interval - self.clock()
            if wait > 0:
                self.sleep(wait)
        expression = """(async ([origin, path, method, params, duplicate]) => {
          if (location.origin !== origin) return null;
          const q = new URLSearchParams(params);
          if (duplicate) for (const [k,v] of Object.entries(params)) q.set('params['+k+']',v);
          const res = await fetch(origin + path + (method==='GET'?'?'+q:''), {
            method, mode:'same-origin', redirect:'error', cache:'no-store',
            headers:{'X-Requested-With':'XMLHttpRequest'},
            ...(method==='POST'?{body:q}:{})});
          return res.ok ? await res.json() : null;
        })(""" + json.dumps(
            [origin, path, method, params, method == "POST" and key != "thaw"],
            ensure_ascii=False,
        ) + ")"
        try:
            response = self._call(
                "Runtime.evaluate",
                {
                    "contextId": self.contexts[origin],
                    "returnByValue": True,
                    "awaitPromise": True,
                    "expression": expression,
                },
            )
        finally:
            # A failed request still belongs to the serial pacing window.
            self._last = self.clock()
        value = response.get("result", {}).get("value")
        if value is None:
            raise EngineError(key + " 未返回数据，请在专用 Chrome 登录 LEAP 后重试")
        if isinstance(value, dict) and "success" in value:
            if not value.get("success") or value.get("data") is None:
                raise EngineError(key + " 只读查询失败，请检查 LEAP 登录状态与权限")
            value = value["data"]
        self.audit.append({"api": key, "page": params.get("page"), "method": method})
        return value

    def pages(self, key, **params):
        if key not in READ_ENDPOINTS:
            raise ReadOnlyViolation("不允许的只读接口：" + str(key))
        size = 10 if key == "inventory" else 30
        rows = []
        total = None
        prev_part = None
        for page in range(1, 1001):
            query = dict(page=page, rows=size, **params)
            if key in ("inventory", "order"):
                query.update(pageNo=page, pageSize=size)
            data = self.query(key, **query)
            if not isinstance(data, dict) or "total" not in data or "rows" not in data:
                raise EngineError(key + " 列表结构异常")
            count_value = data["total"]
            try:
                count = int(count_value)
                if isinstance(count_value, bool) or _num(count_value) != count or count < 0:
                    raise ValueError
            except (TypeError, ValueError, OverflowError, EngineError):
                raise EngineError(key + " 列表结构异常") from None
            if total not in (None, count):
                raise EngineError(key + " 分页总数变动")
            total = count
            part = data["rows"]
            if not isinstance(part, list):
                raise EngineError(key + " 列表结构异常")
            if self.audit:
                self.audit[-1].update(rows=len(part), total=count)
            if page > 1 and part and part == prev_part:
                raise EngineError(key + " 分页未前进，已中止防死循环")
            rows.extend(part)
            if not part or total == 0 or len(rows) >= total or len(part) < size:
                id_field = "specId" if key == "spec" else "id"
                ids = [row.get(id_field) for row in rows if isinstance(row, dict)]
                if any(i in (None, "") for i in ids) or len(ids) != len(rows) or len(set(map(str, ids))) != len(rows):
                    raise EngineError(key + " 分页重复或缺少主键")
                return rows
            prev_part = part
        raise EngineError(key + " 超出预期分页上限")

    def close(self):
        if self.temporary:
            if self.ws is not self.control:
                self.ws.close()
            self.ws = self.control
            try:
                self._call("Target.closeTarget", {"targetId": self.temporary})
            except Exception:
                pass
            self.temporary = None
        self.control.close()


class LeapCollector:
    """Collect the four business modules and preserve raw row provenance."""

    DETAIL_FIELDS = (
        "id specId goodsName specName goodsSpecUnifiedCode suggestQuantity orderQuantity "
        "oldQuantity split purchaseUnitName purchaseUseRatio buyUnitName buyPurchaseRatio"
    )
    ARRIVAL_FIELDS = (
        "id specId specName goodsName orderQuantity dlyQuantity actualQuantity recQuantity "
        "purchaseUseRatio purchaseUnit useUnit buyPurchaseRatio buyUnit"
    )
    INVENTORY_SPEC_FIELDS = (
        "id specId specName brandName realCheckStock realCheckPurchaseStock shopCheckUnitName "
        "purchaseUnitName shopCheckUseRatio purchaseUseRatio freezeRealCheckStock "
        "freezeRealCheckPurchaseStock unfreezeRealCheckStock unfreezeRealCheckPurchaseStock correntValue"
    )
    INVENTORY_GROUP_FIELDS = (
        "goodsId goodsName theoryTotal checkResultName checkDiffValue realCheckTotal "
        "freezeRealCheckTotal unfreezeRealCheckTotal"
    )
    MATERIAL_FIELDS = "materialCode materialName realCheckStock checkDiffValue checkResult goodsSpecCode specCode"
    THAW_FIELDS = (
        "goodsName goodsSpecName batchNo useUnitName purchaseUnitName shopCheckUnitName "
        "shopCheckUseRatio currentFrozenQuantity actualQuantity finalQuantity"
    )

    def __init__(self, reader, ds, store_name="", code_map=None):
        self.reader = reader
        self.ds = ds
        self.store_name = str(store_name or "").strip()
        self.codes = dict(code_map or {})
        self.searched = set()
        self.docs = {"inventory": [], "prepared": [], "order": [], "arrival": [], "thaw": []}
        self.seen = {}
        self.unresolved = []
        self.issues = []
        self.listing = []
        self.history = {}
        self.stock_units = {}
        self.counts = {}
        self.shop_id = ""

    @staticmethod
    def _pick(row, names):
        wanted = names.split() if isinstance(names, str) else names
        return {key: row.get(key) for key in wanted}

    def register(self, spec, code):
        code = str(code or "").strip()
        if spec is not None and str(spec).strip() and code:
            key = str(spec)
            existing = self.codes.get(key)
            if existing is not None and existing != code:
                raise EngineError("同一 specId 返回冲突的 GS 编码")
            self.codes[key] = code
        return code

    def lookup(self, good, spec):
        if spec is not None and str(spec) not in self.codes and good and str(good) not in self.searched:
            self.searched.add(str(good))
            params = {"goodsId": int(good)}
            if self.shop_id and str(self.shop_id).isdigit():
                params["shopId"] = int(self.shop_id)
            rows = self.reader.pages("spec", **params)
            for row in rows:
                if str(row.get("goodsId")) != str(good):
                    raise EngineError("规格详情货物 ID 不一致")
                self.register(row.get("specId"), row.get("specCode"))
        return self.codes.get(str(spec), "")

    def _scoped(self, record):
        if not self.store_name:
            return True
        names = [
            record.get(key)
            for key in ("shopName", "shopDepName", "storeName", "shopDeptName")
            if record.get(key) not in (None, "")
        ]
        if not names:
            return bool(self.shop_id and self.shop_id in {
                str(record.get(k) or "") for k in ("shopId","shopDepId","shopDeptId")})
        return all(str(name).strip() == self.store_name for name in names)

    def filtered(self, key, **params):
        raw = self.reader.pages(key, **params)
        result = [row for row in raw if isinstance(row, dict) and self._scoped(row)]
        if raw and self.store_name and not result:
            raise EngineError(key + " 门店范围不符")
        if not self.shop_id:
            for row in result:
                value = row.get("shopId") or row.get("shopDepId") or row.get("shopDeptId")
                if value not in (None, ""):
                    self.shop_id = str(value)
                    break
        self.listing.append({"module": key, "total": len(raw), "scoped": len(result)})
        return result

    def record(self, module, number, code, name, data):
        payload = dict(data)
        payload.update(document=number, gs=str(code or "").strip())
        self.docs[module].append(payload)
        if code:
            rec = self.seen.setdefault(code, {"gs": code, "name": name, "modules": []})
            if module not in rec["modules"]:
                rec["modules"].append(module)
        else:
            self.unresolved.append(
                {"module": module, "document": number, "name": name, "spec": payload.get("specId")}
            )

    def _unit_map(self, data):
        result = {}
        if isinstance(data, dict):
            for key, value in data.items():
                if isinstance(value, str) and value.strip():
                    result[str(key)] = value.strip()
                elif isinstance(value, dict):
                    uid = value.get("id", value.get("unitId", value.get("unitCode", value.get("code"))))
                    uname = value.get("unitName", value.get("name", value.get("unit", value.get("label"))))
                    if uid is not None and uname:
                        result[str(uid)] = str(uname)
        elif isinstance(data, list):
            for item in data:
                if not isinstance(item, dict):
                    continue
                uid = item.get("id", item.get("unitId", item.get("unitCode", item.get("code", item.get("value")))))
                uname = item.get("unitName", item.get("name", item.get("unit", item.get("label"))))
                if uid is not None and uname:
                    result[str(uid)] = str(uname)
        return result

    def _unit_name(self, unit_id, fallback=""):
        if unit_id is not None:
            key = str(unit_id)
            if key in self.stock_units:
                return self.stock_units[key]
            if not key.isdigit() and not fallback:
                return key.strip()
        return str(fallback or "").strip()

    def orders(self, history=False):
        ds = self.ds
        period = (
            {"dlyTimePlanStart": ds, "dlyTimePlanEnd": ds}
            if history
            else {"createTimeStart": ds + " 00:00:00", "createTimeEnd": ds + " 23:59:59"}
        )
        source = self.filtered("order", **period)
        documents = 0
        count = 0
        changed = 0
        for order in source:
            expected_day = order.get("dlyTimePlan") if history else _day_text(order.get("createdTime"))
            if expected_day != ds:
                raise EngineError("订货日期筛选失效")
            status_name = str(order.get("statusName") or "")
            if status_name in ("已撤销", "已取消", "已作废", "待提交", "已新建"):
                self.listing.append({"excluded": order.get("orderNo"), "status": status_name})
                continue
            if status_name not in ("已汇总", "已提交", "已完成"):
                raise EngineError("未验证的订货状态，请先复核")
            number = str(order.get("orderNo") or "").strip()
            kind = str(order.get("typeDesc") or "").strip()
            if not number or not kind:
                raise EngineError("订货单号或单据类型缺失")
            items = self.reader.query("dhd", orderId=int(order["id"]))
            if not isinstance(items, list) or not items:
                raise EngineError("已汇总单明细为空")
            documents += 1
            count += len(items)
            for item in items:
                if str(item.get("orderId")) != str(order.get("id")):
                    raise EngineError("订货明细串单")
                code = self.register(item.get("specId"), item.get("goodsSpecCode") or item.get("specCode"))
                if item.get("split") not in (0, 1):
                    raise EngineError("订货单位拆分标记异常")
                qty = item.get("orderQuantity")
                unit = item.get("buyUnitName") if item.get("split") == 0 else item.get("purchaseUnitName")
                if qty is None or not unit:
                    raise EngineError("订货数量或单位缺失")
                if history:
                    self.history.setdefault(code, []).append(
                        {"no": number, "kind": kind, "qty": qty, "unit": unit, "created": _day_text(order.get("createdTime"))}
                    )
                    continue
                raw = self._pick(item, self.DETAIL_FIELDS)
                raw.update(
                    coverage=order.get("dlyDaysNum"),
                    type=kind,
                    unit=unit,
                    arrival=order.get("dlyTimePlan"),
                    status=status_name,
                )
                self.record("order", number, code, str(item.get("specName") or ""), raw)
                try:
                    changed += _num(item.get("suggestQuantity")) != _num(qty)
                except EngineError:
                    changed += 1
        key = "T-2参考" if history else "order"
        self.counts[key] = {"documents": documents, "rows": count}
        if not history:
            self.counts[key]["changed"] = changed

    def arrival(self):
        ds = self.ds
        source = self.filtered("arrival", orderBy="id", receiveTimeBegin=ds, receiveTimeEnd=ds)
        accepted = [row for row in source if row.get("status") == 4]
        if accepted:
            self.orders(True)
        zero = 0
        count = 0
        for header in accepted:
            number = str(header.get("dlyNo") or "")
            detail = self.reader.query(
                "ags", id=int(header["id"]), drivenType=int(header.get("drivenType", 0) or 0)
            )
            if not (
                isinstance(detail, dict)
                and self._scoped(detail)
                and detail.get("dlyNo") == number
                and detail.get("status") == 4
                and _day_text(detail.get("receiveTime")) == ds
            ):
                raise EngineError("配货单门店、收货日或状态不一致")
            items = detail.get("items")
            if not isinstance(items, list) or not items:
                raise EngineError("已签收配货明细为空")
            grouped = {}
            for line, item in enumerate(items, 1):
                code = self.register(item.get("specId"), item.get("specCode"))
                unit = self._unit_name(item.get("purchaseUnit"))
                buy = self._unit_name(item.get("buyUnit"))
                missing = []

                def checked_num(field, label):
                    try:
                        value = _num(item.get(field))
                    except EngineError:
                        raise EngineError(f"收货第{line}行 物料编码 {code or '未知'}：{label}格式异常") from None
                    return value

                factor = checked_num("purchaseUseRatio", "换算(purchaseUseRatio)")
                received_qty = checked_num("recQuantity", "签收量(recQuantity)")
                original_qty = checked_num("orderQuantity", "原订量(orderQuantity)")
                fallback = original_qty is None
                if fallback:
                    original_qty = checked_num("dlyQuantity", "配送量(dlyQuantity)")
                if not unit:
                    missing.append("收货单位(purchaseUnit)")
                if factor is None or factor <= 0:
                    missing.append("换算(purchaseUseRatio)")
                if received_qty is None:
                    missing.append("签收量(recQuantity)")
                if original_qty is None:
                    missing.append("原订与配送量(orderQuantity & dlyQuantity)")
                order_units = {ref["unit"] for ref in self.history.get(code, [])}
                if buy and buy != unit and order_units == {buy}:
                    ratio = checked_num("buyPurchaseRatio", "换算(buyPurchaseRatio)")
                    if ratio is None or ratio <= 0:
                        missing.append("换算(buyPurchaseRatio)")
                    elif factor is not None:
                        factor *= ratio
                    if unit:
                        unit = buy
                if missing:
                    raise EngineError(f"收货第{line}行 物料编码 {code or '未知'}：缺失或无效字段 " + "、".join(missing))
                received = received_qty / factor
                due = original_qty / factor
                name = str(item.get("specName") or item.get("goodsName") or "")
                count += 1
                if received == 0:
                    zero += 1
                key = number + "|" + (code or str(item.get("specId")))
                sums = grouped.setdefault(key, [code, name, unit, Decimal(0), Decimal(0), False])
                if sums[2] != unit:
                    raise EngineError("配货单位异常")
                sums[3] += due
                sums[4] += received
                sums[5] = sums[5] or fallback
            previous = (date.fromisoformat(ds) - timedelta(days=2)).isoformat()
            for key, (code, name, unit, due, actual, fallback) in grouped.items():
                references = [
                    ref for ref in self.history.get(code, [])
                    if ref["created"] == previous and ref["unit"] == unit
                ]
                auto = sum((_num(ref["qty"], Decimal(0)) for ref in references if ref["kind"] == "自动订货"), Decimal(0))
                manual = sum((_num(ref["qty"], Decimal(0)) for ref in references if ref["kind"] == "手动订货"), Decimal(0))
                company = sum((_num(ref["qty"], Decimal(0)) for ref in references if ref["kind"] == "公司统一补货"), Decimal(0))
                delta = actual - due
                if actual == 0 and due > 0:
                    tag = "零到货"
                elif delta < 0:
                    tag = "短到"
                elif delta > 0:
                    tag = "多到"
                else:
                    tag = "已核销"
                if company:
                    tag += "·公司配货"
                if auto + manual + company != due:
                    self.issues.append(key + " T-2 不一致，按配货单原订量列示")
                    tag += "·待复核"
                if fallback:
                    tag += "·原订量缺失·待复核"
                self.docs["arrival"].append(
                    {
                        "document": number,
                        "date": ds,
                        "gs": code,
                        "specName": name,
                        "shortName": "",
                        "auto": _float(auto) if references else None,
                        "manual": _float(manual) if references else None,
                        "due": _float(due),
                        "received": _float(actual),
                        "unit": unit,
                        "delta": _float(delta),
                        "tag": tag,
                    }
                )
        self.counts["arrival"] = {"documents": len(accepted), "rows": count, "zero": zero}

    def inventory(self):
        ds = self.ds
        docs = self.filtered(
            "inventory",
            createdTimeStart=ds + " 00:00:00",
            createdTimeEnd=ds + " 23:59:59",
        )
        documents = goods = specs = materials = 0
        for header in docs:
            if header.get("statusDesc") != "已完成":
                continue
            number = str(header.get("code") or "")
            detail = self.reader.query("pd", orderId=int(header["id"]), doAct="detail")
            if not (
                isinstance(detail, dict)
                and self._scoped(detail)
                and detail.get("code") == number
                and _day_text(detail.get("createdTime")) == ds
                and detail.get("statusDesc") == "已完成"
            ):
                raise EngineError("盘点单门店、单号或日期异常")
            goods_list = detail.get("goodsItemList") or []
            material_list = detail.get("materialItemList") or []
            if not goods_list and not material_list:
                raise EngineError("已完成盘点单无明细")
            documents += 1
            for group in goods_list:
                goods += 1
                spec_list = group.get("specList")
                if not spec_list:
                    raise EngineError("货物行缺少规格，不可忽略")
                for item in spec_list:
                    code = self.lookup(group.get("goodsId"), item.get("specId"))
                    raw = self._pick(item, self.INVENTORY_SPEC_FIELDS)
                    raw.update(self._pick(group, self.INVENTORY_GROUP_FIELDS))
                    text = inventory_text(item) or str(item.get("text") or "").strip()
                    if not text:
                        raise EngineError("盘点单位或数量缺失")
                    raw.update(
                        text=text,
                        specId=item.get("specId"),
                        specName=item.get("specName") or group.get("goodsName") or "",
                    )
                    self.record("inventory", number, code, str(item.get("specName") or ""), raw)
                    specs += 1
            for item in material_list:
                raw = self._pick(item, self.MATERIAL_FIELDS)
                raw.update(
                    document=number,
                    unit=self._unit_name(item.get("useUnit"), item.get("useUnitName") or item.get("unitName") or ""),
                    batches=[self._pick(batch, "batchNo realCheckStock") for batch in (item.get("batchList") or []) if isinstance(batch, dict)],
                    materialName=item.get("materialName"),
                    materialCode=item.get("materialCode"),
                    realCheckStock=item.get("realCheckStock"),
                )
                self.docs["prepared"].append(raw)
                materials += 1
        self.counts["inventory"] = {
            "documents": documents,
            "goods": goods,
            "specs": specs,
            "prepared": materials,
            "rows": goods + materials,
        }

    def thaw(self):
        ds = self.ds
        docs = self.filtered("thaw", startTimeBegin=ds + " 00:00", startTimeEnd=ds + " 23:59")
        groups = count = 0
        for header in docs:
            if _day_text(header.get("startTime")) != ds:
                raise EngineError("开始解冻时间筛选失效")
            key = {20: "fixed", 30: "final"}.get(header.get("status"))
            if not key:
                raise EngineError("出现未测绘的解冻单状态，请人工复核")
            rows = self.reader.query(key, unfreezeId=int(header["id"]), unfreezeStatus=0)
            if not isinstance(rows, list) or not rows:
                raise EngineError("解冻单详情为空")
            for group in rows:
                groups += 1
                items = group.get("shopUnfreezeSpecItemVoList") or [group]
                for item in items:
                    code = self.lookup(item.get("goodsId"), item.get("goodsSpecId"))
                    raw = self._pick(item, self.THAW_FIELDS)
                    raw.update(
                        specId=item.get("goodsSpecId"),
                        suggested=group.get("suggestQuantity"),
                        status=header.get("status"),
                        start=header.get("startTime"),
                        end=header.get("planEndTime"),
                        specName=item.get("goodsSpecName") or item.get("goodsName") or "",
                    )
                    self.record("thaw", str(header.get("unfreezeNo") or ""), code, str(item.get("goodsSpecName") or ""), raw)
                    count += 1
        self.counts["thaw"] = {
            "documents": len(docs),
            "groups": groups,
            "rows": count,
            "usage": "仅核对冷冻转可售，不增加总库存",
        }

    STATE_KEYS = ("docs", "seen", "unresolved", "issues", "listing", "history",
                  "stock_units", "counts", "codes", "shop_id")

    def export_state(self):
        state = {key: getattr(self, key) for key in self.STATE_KEYS}
        state["searched"] = sorted(self.searched)
        return state

    def import_state(self, state):
        for key in self.STATE_KEYS:
            if key in state:
                setattr(self, key, copy.deepcopy(state[key]))
        self.searched = set(state.get("searched") or [])

    def run(self, modules=None, progress=None, cache=None):
        selected = set(ALL_MODULES if modules is None else modules)
        progress = progress or emit_progress
        done = set()
        if cache is not None:
            restored = cache.load()
            if restored:
                self.import_state(restored["state"])
                done = set(restored["completed"]) & selected
        if selected.intersection({"inventory", "arrival"}) and not self.stock_units:
            self.stock_units = self._unit_map(self.reader.query("unit"))
        plan = (
            ("order", 15, "按新建日期读取已提交订货明细", self.orders),
            ("arrival", 33, "按签收日核对配货单与 T-2 订货单", self.arrival),
            ("inventory", 65, "核对盘点货物组、规格和清洗预处理批次", self.inventory),
            ("thaw", 80, "核对两种解冻详情，不重复计入总库存", self.thaw),
        )
        total_groups = len([item for item in plan if item[0] in selected])
        finished = 0
        for name, percent, step, action in plan:
            if name not in selected:
                continue
            if name in done:
                finished += 1
                progress(percent, "已复用缓存分组 · " + name, "%d/%d 组" % (finished, total_groups))
                continue
            progress(percent, step, "只读分页" if name == "order" else "只读详情")
            action()
            finished += 1
            done.add(name)
            if cache is not None:
                cache.save(self.export_state(), sorted(done))
            progress(percent, "已完成采集分组 · " + name, "%d/%d 组" % (finished, total_groups))
        for key, summary in list(self.counts.items()):
            if isinstance(summary, dict) and summary.get("documents") == 0:
                summary["reason"] = "当日无单据（跳过）"
                progress(91, key + " 当日无单据（跳过）", "")
        return {
            "docs": self.docs,
            "counts": self.counts,
            "seen": self.seen,
            "unresolved": self.unresolved,
            "issues": self.issues,
            "requests": getattr(self.reader, "audit", []),
            "listing": self.listing,
        }


class ModuleCache:
    """Per-module collection cache so a long LEAP run can resume after an interruption."""

    TTL_SECONDS = 24 * 3600

    def __init__(self, path, ds, discard=False, now=None):
        self.path = Path(path)
        self.ds = ds
        self.now = now or time.time
        if discard:
            try:
                self.path.unlink()
            except OSError:
                pass

    def load(self):
        try:
            if not desktop.direct_path(self.path) or not self.path.is_file():
                return None
            data = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        if not isinstance(data, dict) or data.get("date") != self.ds:
            return None
        saved = data.get("saved_at")
        if not isinstance(saved, (int, float)) or self.now() - saved > self.TTL_SECONDS:
            return None
        state, completed = data.get("state"), data.get("completed")
        if not isinstance(state, dict) or not isinstance(completed, list):
            return None
        return {"state": state, "completed": [str(x) for x in completed]}

    def save(self, state, completed):
        try:
            _write_json_atomic(self.path, {
                "date": self.ds, "saved_at": self.now(),
                "completed": list(completed), "state": state,
            })
        except (OSError, ValueError, TypeError, EngineError):
            pass  # cache is an optimisation; never break the collection


# ---------------------------------------------------------------------------
# GSheets CLI adapter, readback, and idempotent cloud planning
# ---------------------------------------------------------------------------

def _creationflags():
    return getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0


def _sanitize_gsheets_snippet(text, limit=160):
    value = desktop.ANSI_RE.sub("", str(text or ""))
    value = desktop.EMAIL_RE.sub("[email]", value)
    value = re.sub(r"(?i)\bBearer\s+\S+", "Bearer [redacted]", value)
    value = re.sub(r"\bya29\.[A-Za-z0-9._-]+", "[redacted]", value)
    value = re.sub(r"\b1//[A-Za-z0-9._-]+", "[redacted]", value)
    value = re.sub(r"\bAIza[A-Za-z0-9_-]+", "[redacted]", value)
    value = re.sub(
        r"""(?i)\b(access_token|refresh_token|client_secret|token)\s*[:=]\s*["']?[^\s"',}]+""",
        r"\1=[redacted]",
        value,
    )
    value = re.sub(r"""[A-Za-z]:\\[^\s"'<>|]+""", "[path]", value)
    value = re.sub(r"""/(?:Users|home|tmp|var|etc)/[^\s"'<>|]+""", "[path]", value)
    value = re.sub(r"\b[A-Za-z0-9_-]{32,}\b", "[id]", value)
    value = re.sub(r"\s+", " ", value).strip()
    if len(value) > limit:
        return value[:limit] + "..."
    return value


def _describe_cell_range(cell_range):
    text = str(cell_range or "").strip()
    if "!" in text:
        sheet, ref = text.split("!", 1)
        text = sheet.strip("'") + "!" + ref
    return text[:64]


_parse_gsheets_read_payload = desktop.parse_gsheets_read_payload


class GSheetsClient:
    """Read-only by default; ``batch_update`` is only called on --apply."""

    def __init__(self, binary, timeout=30.0):
        if not binary:
            raise EngineError("未找到 gsheets 可执行文件")
        self.binary = str(binary)
        self.timeout = float(timeout)

    def _run(self, args, timeout=None, context=""):
        ctx = f"{context}，" if context else ""
        try:
            proc = subprocess.run(
                [self.binary, *[str(arg) for arg in args]],
                capture_output=True,
                text=True,
                encoding="utf-8-sig",
                errors="replace",
                timeout=timeout or self.timeout,
                creationflags=_creationflags(),
            )
        except subprocess.TimeoutExpired:
            raise EngineError(f"gsheets 请求超时（{context}）" if context else "gsheets 请求超时") from None
        except OSError:
            raise EngineError(f"gsheets 无法执行（{context}）" if context else "gsheets 无法执行") from None
        if proc.returncode != 0:
            detail = ((proc.stdout or "") + " " + (proc.stderr or "")).lower()
            if any(
                token in detail
                for token in ("no credentials", "not logged in", "invalid_grant", "not authenticated", "auth login")
            ):
                raise EngineError("Google Sheets 尚未授权或授权已失效")
            snippet = _sanitize_gsheets_snippet((proc.stderr or "").strip() or (proc.stdout or "").strip())
            extra = f"，摘要={snippet}" if snippet else ""
            raise EngineError(f"gsheets 请求失败（{ctx}退出码 {proc.returncode}{extra}）")
        return proc.stdout

    @staticmethod
    def _validate_id(spreadsheet_id):
        text = str(spreadsheet_id or "").strip()
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]*", text):
            raise EngineError("表格 ID 格式异常")
        return text

    def info(self, spreadsheet_id):
        value = self._run(
            ["readonly", "info", self._validate_id(spreadsheet_id), "--json"],
            context="读取工作簿元数据",
        )
        parsed = desktop._json_from_text(value)
        if not isinstance(parsed, dict) or "error" in parsed:
            snippet = _sanitize_gsheets_snippet(value)
            raise EngineError(
                f"gsheets 元数据返回格式异常（读取工作簿元数据，摘要={snippet or '<empty>'}）"
            )
        return parsed

    def read(self, spreadsheet_id, cell_range, render="FORMATTED_VALUE"):
        target = _describe_cell_range(cell_range)
        value = self._run(
            [
                "readonly", "read", self._validate_id(spreadsheet_id), str(cell_range),
                "--value-render-option", render, "--json",
            ],
            context=f"读取 {target}",
        )
        try:
            return _parse_gsheets_read_payload(value)
        except ValueError as exc:
            snippet = _sanitize_gsheets_snippet(value)
            raise EngineError(
                f"gsheets 读取返回格式异常（范围={target}，原因={exc}，摘要={snippet or '<empty>'}）"
            ) from None

    def batch_update(self, spreadsheet_id, requests):
        if not requests:
            return
        payload = {"requests": requests}
        temp_path = None
        try:
            with tempfile.NamedTemporaryFile("w", suffix=".json", encoding="utf-8", delete=False) as handle:
                temp_path = handle.name
                json.dump(payload, handle, ensure_ascii=False, allow_nan=False)
            self._run(
                [
                    "mutate", "raw-batch", self._validate_id(spreadsheet_id),
                    "--file", temp_path,
                ],
                timeout=max(self.timeout, 60.0),
                context="批量写入工作簿",
            )
        finally:
            if temp_path:
                try:
                    os.unlink(temp_path)
                except OSError:
                    pass


def _sheet_properties(info):
    result = {}
    sheets = info.get("sheets") if isinstance(info, dict) else None
    if not isinstance(sheets, list):
        return result
    for item in sheets:
        if not isinstance(item, dict):
            continue
        props = item.get("properties")
        if isinstance(props, dict) and props.get("title"):
            result[str(props["title"])] = props
    return result


def _headers_match(header, expected):
    actual = [str(cell).strip() if cell is not None else "" for cell in (header or [])]
    actual += [""] * max(0, len(expected) - len(actual))
    return actual[: len(expected)] == list(expected)


def _read_ledger_tables(client, spreadsheet_id, titles=None):
    tables = {}
    for sheet, end_col in ((SHEET_02, "H"), (SHEET_03, "Q"), (SHEET_04, "L")):
        if titles is not None and sheet not in titles:
            tables[sheet] = [list(HEADERS[sheet])]
            continue
        rows = client.read(spreadsheet_id, f"'{sheet}'!A:{end_col}")
        if not rows or not all(isinstance(row, (list, tuple)) for row in rows):
            raise EngineError(sheet + " 缺少表头或存在异常行")
        if not _headers_match(rows[0], HEADERS[sheet]):
            raise EngineError(sheet + " 表头变更")
        tables[sheet] = rows
    return tables


def _load_inventory_inputs(client, spreadsheet_id):
    info = client.info(spreadsheet_id)
    props = _sheet_properties(info)
    if props:
        for required in ("01_SKU字典", "05_低值易耗编码库"):
            if required not in props:
                raise EngineError("工作簿缺少 " + required)
    dictionary_rows = client.read(spreadsheet_id, "'01_SKU字典'!A:J")
    low_rows = client.read(spreadsheet_id, "'05_低值易耗编码库'!A:Z")
    tables = _read_ledger_tables(client, spreadsheet_id, props if props else None)
    snapshot_rows = {}
    snapshot_errors = {}
    for title, cell_range in (("99_看板快照", "A:Z"), ("97_消耗异动快照", "A:F")):
        if props and title not in props:
            snapshot_errors[title] = "工作簿缺少 " + title
            snapshot_rows[title] = []
            continue
        try:
            snapshot_rows[title] = client.read(spreadsheet_id, f"'{title}'!{cell_range}", "FORMATTED_VALUE")
        except Exception:
            snapshot_rows[title] = []
            snapshot_errors[title] = title + " 读取失败"
    return {
        "info": info,
        "props": props,
        "dictionary": dictionary_rows,
        "low": low_rows,
        "tables": tables,
        "snapshot_rows": snapshot_rows,
        "snapshot_errors": snapshot_errors,
    }


def _equal_or_preserve_cloud_loss(sheet, hit, candidate):
    if _rows_equal(hit, candidate):
        return True
    if sheet != SHEET_02 or len(hit) < 7 or len(candidate) < 7:
        return False
    if not _rows_equal(hit[:6]+hit[7:], candidate[:6]+candidate[7:]):
        return False
    try:
        old_g = _num(hit[6], Decimal(0))
        new_g = _num(candidate[6], Decimal(0))
    except EngineError:
        return False
    # Only an already-recorded nonzero expiry write-off in G may be retained.
    return old_g != 0 and new_g == 0


def plan_idempotent_rows(existing_tables, candidates):
    """Return append-only changes; identical keys are noops, conflicts fail."""
    candidate_map = {}
    for key, rows in (candidates or {}).items():
        if key in HEADERS:
            candidate_map[key] = list(rows or [])
        elif key in MODULE_TO_SHEET:
            candidate_map[MODULE_TO_SHEET[key]] = list(rows or [])
        elif key in SHORT_TO_SHEET:
            candidate_map[SHORT_TO_SHEET[key]] = list(rows or [])
    tables_copy = {}
    changes = []
    metrics = {}
    for sheet in LEDGER_SHEETS:
        source_rows = existing_tables.get(sheet)
        if source_rows is None:
            source_rows = existing_tables.get(sheet[:2])
        rows = [list(row) for row in (source_rows or []) if isinstance(row, (list, tuple))]
        if not rows:
            rows = [list(HEADERS[sheet])]
        if not _headers_match(rows[0], HEADERS[sheet]):
            raise EngineError(sheet + " 表头变更")
        width = len(HEADERS[sheet])
        left, right = IDEMPOTENCY[sheet]["columns"]
        index = {}
        skipped_cloud_missing_keys = 0
        cloud_duplicate_keys = 0
        for row_index, row in enumerate(rows[1:], start=1):
            if not any(str(cell).strip() for cell in row if cell is not None):
                continue
            padded = row + [""] * max(0, width - len(row))
            key = (_canon(padded[left]), _canon(padded[right]))
            if not key[0] or not key[1]:
                # Historical ledger rows may contain manual/legacy gaps; skip
                # them from the append-only idempotency index instead of aborting.
                skipped_cloud_missing_keys += 1
                continue
            bucket = index.get(key)
            if bucket is None:
                index[key] = [padded]
            else:
                cloud_duplicate_keys += 1
                bucket.append(padded)
        added = unchanged = 0
        for raw_row in candidate_map.get(sheet, []):
            row = list(raw_row)
            if len(row) != width:
                raise EngineError(sheet + " 行宽不符")
            key = (_canon(row[left]), _canon(row[right]))
            if not key[0] or not key[1]:
                raise EngineError(sheet + " 缺失幂等主键")
            hits = index.get(key)
            if hits:
                if all(_equal_or_preserve_cloud_loss(sheet, hit, row) for hit in hits):
                    unchanged += 1
                    continue
                raise EngineError(sheet + " 幂等键出现不同内容")
            row_index = len(rows)
            rows.append(row)
            index[key] = [row]
            changes.append({"sheet": sheet, "row_index": row_index, "row": row, "key": list(key)})
            added += 1
        metrics[sheet[:2]] = {
            "added": added,
            "unchanged": unchanged,
            "updated": 0,
            "skipped_cloud_missing_keys": skipped_cloud_missing_keys,
            "cloud_duplicate_keys": cloud_duplicate_keys,
        }
        tables_copy[sheet] = rows
    return {"changes": changes, "metrics": metrics, "tables": tables_copy}


def _gsheet_cell(value):
    if value is None or value == "":
        return {}
    if isinstance(value, bool):
        return {"userEnteredValue": {"boolValue": value}}
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        if isinstance(value, float) and (math.isnan(value) or math.isinf(value)):
            return {}
        return {"userEnteredValue": {"numberValue": value}}
    return {"userEnteredValue": {"stringValue": str(value)}}


def apply_plan(client, spreadsheet_id, sheet_props, plan):
    if not plan.get("changes"):
        return {"requests": 0}
    requests = []
    for sheet in LEDGER_SHEETS:
        rows = [c["row"] for c in plan["changes"] if c["sheet"] == sheet]
        if not rows:
            continue
        sid = sheet_props.get(sheet, {}).get("sheetId")
        if type(sid) is not int:
            raise EngineError("工作簿缺少目标工作表 " + sheet)
        # Let Sheets append atomically after the last populated row. Never
        # overwrite a concurrent submission at a stale local row index.
        requests.append({"appendCells": {
            "sheetId": sid, "fields": "userEnteredValue",
            "rows": [{"values": [_gsheet_cell(v) for v in row]} for row in rows],
        }})
    client.batch_update(spreadsheet_id, requests)
    return {"requests": len(requests)}


def verify_readback(client, spreadsheet_id, candidates, titles):
    after = _read_ledger_tables(client, spreadsheet_id, titles if titles else None)
    plan = plan_idempotent_rows(after, candidates)
    if plan["changes"]:
        raise EngineError("云端回读不一致，行未确认落表")
    # plan() only verifies candidate noops if all candidate sheets are present;
    # explicitly compare every candidate row against the readback index.
    for sheet, candidate_rows in candidates.items():
        if sheet not in HEADERS:
            continue
        rows = after.get(sheet) or []
        width = len(HEADERS[sheet])
        left, right = IDEMPOTENCY[sheet]["columns"]
        index = {}
        for row in rows[1:]:
            if not any(str(cell).strip() for cell in row if cell is not None):
                continue
            padded = list(row) + [""] * max(0, width - len(row))
            key = (_canon(padded[left]), _canon(padded[right]))
            if not key[0] or not key[1]:
                continue
            index.setdefault(key, []).append(padded)
        for candidate in candidate_rows:
            key = (_canon(candidate[left]), _canon(candidate[right]))
            hits = index.get(key)
            if not hits or not all(_equal_or_preserve_cloud_loss(sheet, hit, candidate) for hit in hits):
                raise EngineError(sheet + " 回读校验未通过")
    return after


# ---------------------------------------------------------------------------
# Snapshot metadata and refresh hook
# ---------------------------------------------------------------------------

def _snapshot_unavailable(reason):
    return {
        "status": "unavailable",
        "updated_at": None,
        "date": None,
        "chunks": 0,
        "length": 0,
        "reason": reason,
    }


def parse_snapshot_metadata(rows, trend=None, allow_empty_timestamp=False):
    return verifier.parse_snapshot_metadata(
        rows, trend=trend, allow_empty_timestamp=allow_empty_timestamp
    )


def _advanced(before, after):
    if before.get("status") != "ok" or after.get("status") != "ok":
        return False
    try:
        after_raw = str(after.get("updated_at") or "").strip()
        if not after_raw:
            return False
        after_ts = verifier.instant(after_raw)
        before_raw = str(before.get("updated_at") or "").strip()
        if not before_raw:
            # Cold-start bootstrapped sheet had no timestamp yet; first valid write advances it.
            return True
        return after_ts > verifier.instant(before_raw)
    except (ValueError, KeyError, OverflowError):
        return False


def _snap_diag(title, before, after, unit_label):
    b_ts = str(before.get("updated_at") or "").strip() or "缺失"
    a_ts = str(after.get("updated_at") or "").strip() or "缺失"
    b_n = before.get("rows", before.get("chunks", 0))
    a_n = after.get("rows", after.get("chunks", 0))
    if after.get("status") != "ok":
        reason = after.get("reason") or "元数据不完整"
        if reason.startswith(title + "："):
            reason = reason[len(title) + 1:]
        return f"{title}: {b_ts}→不可用({reason})"
    if before.get("status") != "ok":
        reason = before.get("reason") or "元数据不完整"
        if reason.startswith(title + "："):
            reason = reason[len(title) + 1:]
        return f"{title}: 基线不可用({reason})→{a_ts} ({unit_label}={a_n})"
    state = "已推进" if _advanced(before, after) else "时间未推进"
    return f"{title}: {b_ts}→{a_ts} ({unit_label}={b_n}→{a_n}, {state})"


def _format_snapshot_verify_error(before_99, after_99, before_97, after_97):
    return (
        "99 / 97 双快照验真未通过 ["
        + _snap_diag("99_看板快照", before_99, after_99, "rows")
        + "; "
        + _snap_diag("97_消耗异动快照", before_97, after_97, "blocks")
        + "]"
    )


def snapshot_99_codes(rows):
    """Extract visible GS codes from the 99 snapshot rows (header/chunk rows skipped)."""
    codes = set()
    for row in rows or []:
        if isinstance(row, (list, tuple)) and row:
            cell = str(row[0] or "").strip()
            if cell.startswith("GS"):
                codes.add(cell)
    return codes


def _read_snapshot_metadata(client, spreadsheet_id, title, cell_range, trend=None):
    try:
        rows = client.read(spreadsheet_id, f"'{title}'!{cell_range}", "FORMATTED_VALUE")
        result = parse_snapshot_metadata(rows, trend=trend)
        if result["status"] != "ok":
            result["reason"] = title + "：" + result["reason"]
        return result
    except Exception:
        return _snapshot_unavailable(title + " 读取失败")


REFRESH_NAMES = {"refresh_snapshots.py", "snapshot_refresh.py", "refresh_snapshot.py"}


def _split_command(command, root=None):
    if not isinstance(command, str) or not root:
        raise EngineError("请配置可信快照刷新脚本")
    path = Path(command)
    base = Path(root)
    if (not base.is_absolute() or not path.is_absolute() or path.parent != base or
            path.name not in REFRESH_NAMES or ".." in path.parts or
            (os.name == "nt" and not re.fullmatch("[A-Za-z]:", path.drive)) or
            not desktop.direct_path(path) or not path.is_file() or path.stat().st_nlink != 1):
        raise EngineError("快照刷新脚本路径不可信")
    return [sys.executable, "-I", "-B", "-X", "utf8", str(path)]


def run_refresh_command(command, context, timeout=300.0, root=None):
    argv = _split_command(command, root)
    try:
        proc = subprocess.run(
            argv,
            input=json.dumps(context, ensure_ascii=False).encode("utf-8"),
            capture_output=True,
            timeout=timeout,
            env=dict(os.environ, PYTHONIOENCODING="utf-8"),
            creationflags=_creationflags(),
        )
    except subprocess.TimeoutExpired:
        raise EngineError("99/97 刷新器执行超时") from None
    except OSError:
        raise EngineError("99/97 刷新器无法执行") from None
    if proc.returncode != 0:
        raise EngineError("99/97 刷新器执行失败（退出码 %d）" % proc.returncode)
    text = (proc.stdout or b"").decode("utf-8-sig", errors="replace").strip()
    if not text:
        return {}
    for candidate in (text, *reversed(text.splitlines())):
        try:
            parsed = json.loads(candidate)
        except ValueError:
            continue
        if isinstance(parsed, dict):
            return parsed
    return {}


def _write_json_atomic(path, data):
    target = Path(path)
    if not desktop.direct_path(target):
        raise EngineError("对账报告路径不可重定向")
    target.parent.mkdir(parents=True, exist_ok=True)
    temp_name = None
    try:
        with tempfile.NamedTemporaryFile(
            "w", encoding="utf-8", dir=str(target.parent), prefix=".tmp-", suffix=".json", delete=False
        ) as handle:
            temp_name = handle.name
            json.dump(data, handle, ensure_ascii=False, indent=2, allow_nan=False)
        os.replace(temp_name, target)
        temp_name = None
    finally:
        if temp_name:
            try:
                os.unlink(temp_name)
            except OSError:
                pass


# ---------------------------------------------------------------------------
# Pipeline and CLI
# ---------------------------------------------------------------------------

def parse_modules(text):
    raw = str(text or "").strip()
    if not raw:
        raise EngineError("至少选择一个模块")
    modules = []
    for part in raw.split(","):
        name = part.strip()
        if not name:
            continue
        if name not in ALL_MODULES:
            raise EngineError("支持 inventory,order,arrival,thaw")
        if name not in modules:
            modules.append(name)
    if not modules:
        raise EngineError("至少选择一个模块")
    return modules


def _default_date_text():
    return (datetime.now(LOCAL_TZ).date() - timedelta(days=1)).isoformat()


def _base_summary(mode, ds, store_name, modules):
    return {
        "mode": mode,
        "date": ds,
        "store_name": store_name,
        "modules": list(modules),
        "counts": {},
        "filtered_misc": 0,
        "filtered_zero": 0,
        "pending_new_skus": [],
        "mapping_conflicts": [],
        "conflicts_skipped": False,
        "snapshot_99": _snapshot_unavailable("尚未读取"),
        "snapshot_97": _snapshot_unavailable("尚未读取"),
        "audit_report_path": None,
        "idempotency": {
            "02": IDEMPOTENCY[SHEET_02]["label"],
            "03": IDEMPOTENCY[SHEET_03]["label"],
            "04": IDEMPOTENCY[SHEET_04]["label"],
        },
        "filtered_details": {},
        "changes": {"planned": 0, "metrics": {}},
        "committed": False,
        "snapshot_refresh": {"triggered": False, "via": None},
        "auto_bootstrap": {"enabled": False, "new_skus": 0, "isolated_merchandise": 0, "order_unit_backfills": 0},
        "estimated_references": [],
        "warnings": [],
        "issues": [],
    }


def _arg(args, name, default=None):
    if isinstance(args, dict):
        return args.get(name, default)
    return getattr(args, name, default)


def _report_path(audit_dir, ds, mode):
    run_dir = Path(audit_dir) / ("leap_" + ds.replace("-", ""))
    return run_dir, run_dir / (mode + "_report.json")


def _refresh_hook(args, snapshot_refresher):
    if callable(snapshot_refresher):
        return snapshot_refresher, "callable"
    command = _arg(args, "snapshot_refresh_cmd", None)
    if command:
        root = _arg(args, "script_root")
        _split_command(command, root)
        return (lambda context: run_refresh_command(command, context, root=root)), "command"
    return None, None


def _run_local_sqlite_pipeline(
    args,
    ds,
    store_name,
    modules,
    apply_mode,
    summary,
    local_db_path,
    reader_factory,
    progress,
):
    """Local-first LEAP collection -> idempotent SQLite persistence (zero Google Sheets dependency)."""
    if not local_db_path:
        raise EngineError("本地模式缺少 --local-db 数据库路径")
    db_file = Path(local_db_path)
    if not db_file.is_absolute() or ".." in db_file.parts or (db_file.exists() and db_file.is_symlink()):
        raise EngineError("本地数据库路径不合法")
    if re.match(r"^f:[\\/]luckin(?:[\\/]|$)", str(db_file), re.IGNORECASE):
        raise EngineError("禁止写入受保护的业务目录")

    reader = None
    try:
        progress(5, "检查本机只读会话与本地数据库", "纯本地 SQLite 模式，不依赖 Google 表格")
        cdp_url = _arg(args, "cdp_url", DEFAULT_CDP_URL) or DEFAULT_CDP_URL
        reader = reader_factory(cdp_url) if reader_factory is not None else LeapReadOnlyClient(cdp_url)
        collector = LeapCollector(reader, ds, store_name=store_name)
        cache_path = _arg(args, "checkpoint_cache", None)
        if cache_path:
            collected = collector.run(
                modules,
                progress=progress,
                cache=ModuleCache(cache_path, ds, discard=bool(_arg(args, "discard_cache", False))),
            )
        else:
            collected = collector.run(modules, progress=progress)

        total_docs = 0
        sku_map = {}
        inv_rows = []
        ord_rows = []
        arr_rows = []
        thaw_rows = []

        for mod in modules:
            mod_data = collected.get(mod) or {}
            docs = mod_data.get("documents") or []
            items = mod_data.get("rows") or mod_data.get("items") or []
            doc_cnt = len(docs) if isinstance(docs, list) else int(mod_data.get("document_count") or 0)
            total_docs += doc_cnt
            rows_list = items if isinstance(items, list) else []
            summary["counts"][mod] = {"rows": len(rows_list), "documents": doc_cnt}

            for raw in rows_list:
                if not isinstance(raw, dict):
                    continue
                gs = str(
                    raw.get("gs_code") or raw.get("materialCode") or raw.get("goodsCode") or raw.get("code") or ""
                ).strip()
                name = str(
                    raw.get("name") or raw.get("materialName") or raw.get("goodsName") or gs
                ).strip()
                if not gs:
                    continue
                unit = str(raw.get("unit") or raw.get("unitName") or raw.get("unit_label") or "").strip()
                category = str(raw.get("category") or raw.get("categoryName") or "").strip()
                if gs not in sku_map:
                    sku_map[gs] = (gs, name, "", category, unit, "active")

                def _num(v, default=0.0):
                    try:
                        return float(v) if v is not None and str(v).strip() != "" else default
                    except (ValueError, TypeError):
                        return default

                if mod == "inventory":
                    qty = _num(raw.get("counted_qty") if "counted_qty" in raw else raw.get("qty", raw.get("stockQty", 0)))
                    inv_rows.append((ds, gs, qty, unit, qty, "leap_local"))
                elif mod == "order":
                    ono = str(raw.get("order_no") or raw.get("orderNo") or raw.get("billNo") or "").strip()
                    raw_q = _num(raw.get("raw_qty", raw.get("suggestQty", raw.get("qty", 0))))
                    fin_q = _num(raw.get("final_qty", raw.get("orderQty", raw.get("qty", raw_q))))
                    exp_arr = str(raw.get("expected_arrival_date") or raw.get("arrivalDate") or "").strip()
                    ord_rows.append((ds, ono, str(raw.get("order_type") or "auto"), exp_arr, 1, gs, raw_q, fin_q, 1 if fin_q == 0 and raw_q > 0 else 0))
                elif mod == "arrival":
                    ono = str(raw.get("order_no") or raw.get("orderNo") or raw.get("billNo") or "").strip()
                    exp_q = _num(raw.get("expected_qty", raw.get("orderQty", 0)))
                    rec_q = _num(raw.get("received_qty", raw.get("receiveQty", raw.get("qty", 0))))
                    arr_rows.append((ds, ono, gs, exp_q, rec_q, max(0.0, exp_q - rec_q)))
                elif mod == "thaw":
                    tq = _num(raw.get("thaw_qty", raw.get("qty", 0)))
                    cq = _num(raw.get("chilled_qty", raw.get("reserveQty", 0)))
                    thaw_rows.append((ds, gs, tq, cq))

        total_rows = len(inv_rows) + len(ord_rows) + len(arr_rows) + len(thaw_rows)
        if total_docs == 0 and total_rows == 0:
            summary["no_documents"] = True
            summary["skipped_reason"] = "当日 LEAP 无盘点/订货/到货/解冻单据，已安全跳过"
            summary["committed"] = False
            summary["storage"] = "local_sqlite"
            progress(100, "当日无单据 · 已安全跳过", summary["skipped_reason"])
            return summary

        if not apply_mode:
            summary["storage"] = "local_sqlite"
            summary["changes"]["planned"] = total_rows
            progress(100, "本地干跑对账完成", "计划写入 %d 行到本地 SQLite" % total_rows)
            return summary

        progress(85, "幂等写入本地 SQLite 账本", "共 %d 行" % total_rows)
        db_file.parent.mkdir(parents=True, exist_ok=True)
        now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        conn = sqlite3.connect(str(db_file), timeout=5.0)
        try:
            conn.execute("PRAGMA journal_mode = WAL;")
            conn.execute("PRAGMA foreign_keys = ON;")
            conn.execute("PRAGMA busy_timeout = 5000;")
            with conn:
                for s in sku_map.values():
                    conn.execute(
                        """INSERT INTO sku_dictionary(gs_code, name, short_name, category, unit, status, updated_at)
                           VALUES (?, ?, ?, ?, ?, ?, ?)
                           ON CONFLICT(gs_code) DO UPDATE SET
                             name=excluded.name,
                             category=CASE WHEN excluded.category != '' THEN excluded.category ELSE sku_dictionary.category END,
                             unit=CASE WHEN excluded.unit != '' THEN excluded.unit ELSE sku_dictionary.unit END,
                             updated_at=excluded.updated_at""",
                        (*s, now_iso),
                    )
                for r in inv_rows:
                    conn.execute(
                        """INSERT INTO inventory_snapshots(business_date, gs_code, counted_qty, unit_label, base_qty, source, updated_at)
                           VALUES (?, ?, ?, ?, ?, ?, ?)
                           ON CONFLICT(business_date, gs_code) DO UPDATE SET
                             counted_qty=excluded.counted_qty, unit_label=excluded.unit_label,
                             base_qty=excluded.base_qty, source=excluded.source, updated_at=excluded.updated_at""",
                        (*r, now_iso),
                    )
                for o in ord_rows:
                    conn.execute(
                        """INSERT INTO order_logs(order_date, order_no, order_type, expected_arrival_date, coverage_days, gs_code, raw_qty, final_qty, is_locked_zero, updated_at)
                           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                           ON CONFLICT(order_date, order_no, gs_code) DO UPDATE SET
                             order_type=excluded.order_type, expected_arrival_date=excluded.expected_arrival_date,
                             coverage_days=excluded.coverage_days, raw_qty=excluded.raw_qty,
                             final_qty=excluded.final_qty, is_locked_zero=excluded.is_locked_zero, updated_at=excluded.updated_at""",
                        (*o, now_iso),
                    )
                for a in arr_rows:
                    conn.execute(
                        """INSERT INTO arrival_logs(arrival_date, order_no, gs_code, expected_qty, received_qty, short_qty, updated_at)
                           VALUES (?, ?, ?, ?, ?, ?, ?)
                           ON CONFLICT(arrival_date, order_no, gs_code) DO UPDATE SET
                             expected_qty=excluded.expected_qty, received_qty=excluded.received_qty,
                             short_qty=excluded.short_qty, updated_at=excluded.updated_at""",
                        (*a, now_iso),
                    )
                for t in thaw_rows:
                    conn.execute(
                        """INSERT INTO thaw_logs(business_date, gs_code, thaw_qty, chilled_qty, updated_at)
                           VALUES (?, ?, ?, ?, ?)
                           ON CONFLICT(business_date, gs_code) DO UPDATE SET
                             thaw_qty=excluded.thaw_qty, chilled_qty=excluded.chilled_qty, updated_at=excluded.updated_at""",
                        (*t, now_iso),
                    )
                conn.execute(
                    "DELETE FROM dashboard_manual_marks WHERE business_date = ? AND module_key = 'daily_inventory'",
                    (ds,),
                )
            # Read-back verification
            rb_inv = conn.execute("SELECT COUNT(*) FROM inventory_snapshots WHERE business_date = ?", (ds,)).fetchone()[0]
            rb_ord = conn.execute("SELECT COUNT(*) FROM order_logs WHERE order_date = ?", (ds,)).fetchone()[0]
            rb_arr = conn.execute("SELECT COUNT(*) FROM arrival_logs WHERE arrival_date = ?", (ds,)).fetchone()[0]
            rb_thaw = conn.execute("SELECT COUNT(*) FROM thaw_logs WHERE business_date = ?", (ds,)).fetchone()[0]
            if rb_inv < len({r[1] for r in inv_rows}) or rb_ord < len({(o[1], o[5]) for o in ord_rows}):
                raise EngineError("本地 SQLite 回读核验失败：写入行数不匹配")
        finally:
            conn.close()

        summary["committed"] = True
        summary["storage"] = "local_sqlite"
        summary["written_counts"] = {
            "sku_dictionary": len(sku_map),
            "inventory_snapshots": rb_inv,
            "order_logs": rb_ord,
            "arrival_logs": rb_arr,
            "thaw_logs": rb_thaw,
        }
        summary["snapshot_refresh"] = {
            "triggered": False,
            "verified": True,
            "via": "local_sqlite",
            "reason": "",
        }
        progress(100, "已幂等写入本地 SQLite 并回读核验", "共写入 %d 行" % total_rows)
        return summary
    finally:
        if reader is not None:
            try:
                reader.close()
            except Exception:
                pass


def run_pipeline(
    args,
    reader_factory=None,
    gsheets_factory=None,
    snapshot_refresher=None,
    progress=None,
    sleep=None,
    snapshot_verify_attempts=4,
    snapshot_verify_delay=1.0,
):
    """Execute the full workflow and return one JSON-serializable summary.

    Lists that matter for safety (read-only endpoints, idempotency conflicts,
    cloud readback, and refresh-hook failures) raise fixed messages that are
    captured in ``error`` instead of leaking raw command output.
    """
    progress = progress or emit_progress
    apply_mode = bool(_arg(args, "apply", False))
    mode = "apply" if apply_mode else "dry-run"
    raw_date = _arg(args, "date", None)
    ds = str(raw_date) if raw_date else _default_date_text()
    try:
        ds = date.fromisoformat(ds).isoformat()
    except ValueError:
        ds = _default_date_text()
    store_name = str(_arg(args, "store_name", "") or "").strip()
    try:
        modules = parse_modules(_arg(args, "modules", DEFAULT_MODULES))
    except EngineError:
        modules = list(ALL_MODULES)
    summary = _base_summary(mode, ds, store_name, modules)
    audit_dir_text = _arg(args, "audit_dir", None) or str(Path.home() / ".luck-hermes" / "audit" / "leap")
    run_dir, report_path = _report_path(Path(audit_dir_text).expanduser().absolute(), ds, mode)
    client = None
    reader = None
    try:
        if not desktop.direct_path(run_dir) or ".." in run_dir.parts:
            raise EngineError("对账目录不可重定向")
        if raw_date:
            try:
                date.fromisoformat(str(raw_date))
            except ValueError:
                raise EngineError("--date 需为 YYYY-MM-DD") from None
        modules = parse_modules(_arg(args, "modules", DEFAULT_MODULES))
        summary["modules"] = list(modules)
        storage_mode = str(_arg(args, "storage_mode", "") or "").strip().lower()
        local_db_path = str(_arg(args, "local_db", "") or "").strip()
        inventory_id = str(_arg(args, "inventory_sheet_id", "") or "").strip()
        if storage_mode == "local_only" or (local_db_path and not inventory_id):
            return _run_local_sqlite_pipeline(
                args=args,
                ds=ds,
                store_name=store_name,
                modules=modules,
                apply_mode=apply_mode,
                summary=summary,
                local_db_path=local_db_path,
                reader_factory=reader_factory,
                progress=progress,
            )
        if not inventory_id:
            raise EngineError("缺少 --inventory-sheet-id")
        progress(2, "检查参数、只读会话与工作簿", "不执行任何 LEAP 写接口")
        binary = _arg(args, "gsheets_bin", None)
        if gsheets_factory is not None:
            client = gsheets_factory(binary)
        else:
            client = GSheetsClient(desktop.locate_binary(binary))
        inputs = _load_inventory_inputs(client, inventory_id)
        low_codes = parse_low_value_codes(inputs["low"])
        baseline_overlap = snapshot_99_codes(inputs["snapshot_rows"].get("99_看板快照", [])) & low_codes
        if baseline_overlap:
            summary["warnings"].append(
                "05_低值易耗编码库与99_看板快照存在 %d 个交集" % len(baseline_overlap)
            )
        summary["snapshot_99"] = (
            _snapshot_unavailable("尚未读取")
            if "99_看板快照" not in inputs["snapshot_errors"]
            else _snapshot_unavailable(inputs["snapshot_errors"]["99_看板快照"])
        )
        summary["snapshot_97"] = (
            _snapshot_unavailable("尚未读取")
            if "97_消耗异动快照" not in inputs["snapshot_errors"]
            else _snapshot_unavailable(inputs["snapshot_errors"]["97_消耗异动快照"])
        )
        if "99_看板快照" not in inputs["snapshot_errors"]:
            summary["snapshot_99"] = parse_snapshot_metadata(
                inputs["snapshot_rows"].get("99_看板快照"),
                trend=False,
                allow_empty_timestamp=True,
            )
        if "97_消耗异动快照" not in inputs["snapshot_errors"]:
            summary["snapshot_97"] = parse_snapshot_metadata(
                inputs["snapshot_rows"].get("97_消耗异动快照"),
                trend=True,
                allow_empty_timestamp=True,
            )
        baseline_99 = copy.deepcopy(summary["snapshot_99"])
        baseline_97 = copy.deepcopy(summary["snapshot_97"])

        progress(8, "连接本机 LEAP 只读会话", "单线程串行，间隔不低于 2.4 秒")
        cdp_url = _arg(args, "cdp_url", DEFAULT_CDP_URL) or DEFAULT_CDP_URL
        reader = reader_factory(cdp_url) if reader_factory is not None else LeapReadOnlyClient(cdp_url)
        collector = LeapCollector(reader, ds, store_name=store_name)
        cache_path = _arg(args, "checkpoint_cache", None)
        if cache_path:
            collected = collector.run(
                modules, progress=progress,
                cache=ModuleCache(cache_path, ds, discard=bool(_arg(args, "discard_cache", False))),
            )
        else:
            collected = collector.run(modules, progress=progress)
        parsed_dict_initial = parse_dictionary(inputs["dictionary"])
        auto_bootstrap_enabled = bool(_arg(args, "auto_bootstrap", False)) or len(parsed_dict_initial) == 0
        bootstrap_plan = None
        reconcile_dict = inputs["dictionary"]
        if auto_bootstrap_enabled:
            bootstrap_plan = sku_bootstrap.build_bootstrap_plan(inputs["dictionary"], low_codes, collected["docs"])
            reconcile_dict = bootstrap_plan["merged_dictionary"]
            summary["auto_bootstrap"] = {
                "enabled": True,
                "dictionary_was_empty": bootstrap_plan["dictionary_was_empty"],
                "new_skus": len(bootstrap_plan["new_skus"]),
                "isolated_merchandise": len(bootstrap_plan["skipped_merchandise"]),
                "order_unit_backfills": len(bootstrap_plan["order_unit_backfills"]),
                "proposed": [item["gs"] for item in bootstrap_plan["new_skus"]],
            }
            if bootstrap_plan["new_skus"] or bootstrap_plan["skipped_merchandise"]:
                progress(
                    91,
                    "自动建典识别完成",
                    "新增 %d 个，隔离周边 %d 个" % (
                        len(bootstrap_plan["new_skus"]), len(bootstrap_plan["skipped_merchandise"])
                    ),
                )
        auto_new_codes = {item["gs"] for item in (bootstrap_plan or {}).get("new_skus") or [] if item.get("gs")}
        reconciled = reconcile(
            ds,
            reconcile_dict,
            inputs["low"],
            collected["docs"],
            modules=modules,
            auto_new_codes=auto_new_codes,
            isolate_conflicts=True,
        )
        summary["counts"] = reconciled["counts"]
        summary["wash_stock"] = reconciled.get("wash_stock", [])
        summary["filtered_misc"] = reconciled["filtered_misc"]
        summary["filtered_zero"] = reconciled["filtered_zero"]
        summary["pending_new_skus"] = reconciled["pending_new_skus"]
        summary["mapping_conflicts"] = list(reconciled.get("mapping_conflicts") or [])
        summary["estimated_references"] = list(reconciled.get("estimated_references") or [])
        summary["filtered_details"] = reconciled["filtered_details"]
        summary["issues"] = list(reconciled.get("issues") or []) + list(collected.get("issues") or [])
        if collected.get("unresolved"):
            summary["issues"].append("存在未解析编码，请核对对账报告")
        summary["warnings"] = list(summary.get("warnings") or []) + list(reconciled.get("warnings") or [])
        for conflict in summary["mapping_conflicts"]:
            progress(92, "多主映射冲突 · 已定位候选", _format_mapping_conflict(conflict))
        for warning in reconciled.get("warnings", []):
            if not warning.startswith("清洗预处理对应多个主 SKU"):
                progress(92, "盘点换算待复核", warning)
        candidates = candidate_sheets(reconciled)
        plan = plan_idempotent_rows(inputs["tables"], candidates)
        summary["changes"] = {
            "planned": len(plan["changes"]),
            "metrics": plan["metrics"],
        }
        progress(94, "按幂等键对照云端候选行", "新增 %d 行，重复行不写入" % len(plan["changes"]))

        report = {
            "summary": summary,
            "date": ds,
            "store_name": store_name,
            "modules": modules,
            "dictionary_source": "inventory_sheet",
            "auto_bootstrap": bootstrap_plan and {
                "new_skus": bootstrap_plan["new_skus"],
                "skipped_merchandise": bootstrap_plan["skipped_merchandise"],
                "order_unit_backfills": bootstrap_plan["order_unit_backfills"],
            },
            "estimated_references": summary["estimated_references"],
            "mapping_conflicts": summary["mapping_conflicts"],
            "candidates": candidates,
            "changes": plan["changes"],
            "metrics": plan["metrics"],
            "filtered_details": reconciled["filtered_details"],
            "pending_new_skus": reconciled["pending_new_skus"],
            "issues": summary["issues"],
            "requests": collected.get("requests", []),
            "listing": collected.get("listing", []),
            "unresolved": collected.get("unresolved", []),
            "baseline_snapshots": {"snapshot_99": baseline_99, "snapshot_97": baseline_97},
        }

        if not apply_mode:
            summary["snapshot_refresh"] = {"triggered": False, "via": None, "reason": "dry-run 不触发刷新"}
            summary["committed"] = False
            summary["audit_report_path"] = str(report_path)
            progress(98, "写入本地对账报告", "仅保存在本机")
            _write_json_atomic(report_path, report)
            progress(100, "干跑完成，无写入", "未调用任何云端写接口")
            return summary

        if not store_name:
            raise EngineError("apply 模式需要 --store-name")
        props = inputs["props"]
        if not props:
            raise EngineError("工作簿缺少工作表元数据，无法安全写入")
        refresh, refresh_via = _refresh_hook(args, snapshot_refresher)
        if collected.get("unresolved"):
            raise EngineError("存在未解析编码，请先核对干跑报告")

        raw_skip_keys = _arg(args, "skip_conflict_keys", None) or _arg(args, "skip_conflict_key", None) or []
        skip_keys = {str(k).strip() for k in raw_skip_keys if str(k).strip()}
        unresolved_conflicts = [
            conflict for conflict in summary["mapping_conflicts"]
            if conflict["conflict_key"] not in skip_keys
        ]
        if unresolved_conflicts:
            detail_lines = [_format_mapping_conflict(c) for c in unresolved_conflicts]
            summary["error"] = (
                f"存在 {len(unresolved_conflicts)} 项多主映射冲突，已中止正式入库，请核对 01_SKU字典 或选择跳过冲突项隔离入库；"
                + "；".join(detail_lines[:2])
            )
            summary["audit_report_path"] = str(report_path)
            report["summary"] = summary
            _write_json_atomic(report_path, report)
            progress(0, "采集或对账停止", summary["error"])
            return summary
        if summary["mapping_conflicts"]:
            summary["conflicts_skipped"] = True
            conflicted_gs = {
                cand["gs"]
                for conflict in summary["mapping_conflicts"]
                for cand in (conflict.get("candidates") or [])
                if cand.get("gs")
            }
            if bootstrap_plan:
                bootstrap_plan = dict(bootstrap_plan)
                bootstrap_plan["new_rows"] = [
                    r for r in (bootstrap_plan.get("new_rows") or [])
                    if not (r and str(r[0]).strip() in conflicted_gs)
                ]
                bootstrap_plan["new_skus"] = [
                    item for item in (bootstrap_plan.get("new_skus") or [])
                    if item.get("gs") not in conflicted_gs
                ]
                summary["auto_bootstrap"]["new_skus"] = len(bootstrap_plan["new_skus"])
                summary["auto_bootstrap"]["proposed"] = [item["gs"] for item in bootstrap_plan["new_skus"]]
                summary["auto_bootstrap"]["skipped_due_to_conflict"] = sorted(
                    code for code in auto_new_codes if code in conflicted_gs
                )

        lock = lease_lock.SheetLeaseLock(
            client,
            inventory_id,
            profile_id=_arg(args, "profile_id", "default") or "default",
            task="leap_inventory_apply",
            client_id=_arg(args, "client_id", None),
            ttl=_arg(args, "lock_ttl", lease_lock.DEFAULT_TTL_SECONDS),
        )
        lock.acquire(props)
        try:
            if _read_ledger_tables(client, inventory_id, props) != inputs["tables"]:
                raise EngineError("采集期间云端流水已变化，请重新对账")
            if bootstrap_plan and (bootstrap_plan["new_rows"] or bootstrap_plan["order_unit_backfills"]):
                progress(95, "增量补充 01_SKU字典（只增不覆写）", "新增 %d 行" % len(bootstrap_plan["new_rows"]))
                sku_bootstrap.apply_dictionary_bootstrap(client, inventory_id, props, bootstrap_plan)
            progress(96, "幂等写入库存流水", "计划新增 %d 行" % len(plan["changes"]))
            applied = apply_plan(client, inventory_id, props, plan)
            after_tables = verify_readback(client, inventory_id, candidates, props)
            summary["committed"] = True
            summary["apply_requests"] = applied["requests"]
            summary["changes"]["applied"] = len(plan["changes"])
            progress(97, "回读校验并触发 99 / 97 刷新", "刷新前快照元信息已保留")

            refresh_context = {
                "date": ds,
                "store_name": store_name,
                "inventory_sheet_id": inventory_id,
                "recipe_sheet_id": str(_arg(args, "recipe_sheet_id", "") or ""),
                "loss_sheet_id": str(_arg(args, "loss_sheet_id", "") or ""),
                "audit_dir": str(run_dir),
                "changes": len(plan["changes"]),
                "noop": len(plan["changes"]) == 0,
            }
            refresh_error = None
            request_path = run_dir / "refresh_request.json"
            if refresh is not None:
                try:
                    refresh(refresh_context)
                    refresh_via = refresh_via or "callable"
                except Exception as exc:
                    refresh_via = refresh_via or "callable"
                    refresh_error = str(exc) if isinstance(exc, EngineError) else "99/97 刷新触发失败"
            else:
                refresh_via = "builtin"
                try:
                    builtin_res = builtin_refresher.refresh_builtin_snapshots(
                        client, inventory_id, ds, store_name=store_name, props=props
                    )
                    if builtin_res.get("estimated_skus"):
                        summary["warnings"].append(
                            "内置快照已按参考系数估算 %d 个缺换算鲜果/物料" % len(builtin_res["estimated_skus"])
                        )
                except Exception as exc:
                    refresh_error = str(exc) if isinstance(exc, EngineError) else "内置 99/97 刷新失败"

            def _read_both_after():
                raw_99 = []
                try:
                    raw_99 = client.read(inventory_id, "'99_看板快照'!A:Z", "FORMATTED_VALUE")
                    meta_99 = parse_snapshot_metadata(raw_99, trend=False)
                    if meta_99["status"] != "ok":
                        meta_99["reason"] = "99_看板快照：" + meta_99["reason"]
                except Exception:
                    meta_99 = _snapshot_unavailable("99_看板快照 读取失败")
                meta_97 = _read_snapshot_metadata(client, inventory_id, "97_消耗异动快照", "A:F", trend=True)
                return raw_99, meta_99, meta_97

            overlap_after = set()
            attempts = 1 if refresh_error else max(1, int(snapshot_verify_attempts))
            wait_fn = sleep or time.sleep
            rows_99_after, refreshed_99, refreshed_97 = [], _snapshot_unavailable("尚未读取"), _snapshot_unavailable("尚未读取")
            for attempt in range(1, attempts + 1):
                rows_99_after, refreshed_99, refreshed_97 = _read_both_after()
                if _advanced(baseline_99, refreshed_99) and _advanced(baseline_97, refreshed_97):
                    break
                if attempt < attempts:
                    wait_fn(float(snapshot_verify_delay))
            if isinstance(rows_99_after, list) and rows_99_after:
                overlap_after = snapshot_99_codes(rows_99_after) & low_codes
                if overlap_after:
                    summary["warnings"].append(
                        "apply 后 05_低值易耗编码库与99_看板快照仍有 %d 个交集" % len(overlap_after)
                    )
                    if refresh_error is None:
                        refresh_error = "05_低值易耗编码库与99_看板快照存在交集"
            if not refresh_error and not (_advanced(baseline_99, refreshed_99) and _advanced(baseline_97, refreshed_97)):
                refresh_error = _format_snapshot_verify_error(baseline_99, refreshed_99, baseline_97, refreshed_97)
            summary["snapshot_99"] = refreshed_99
            summary["snapshot_97"] = refreshed_97
            summary["snapshot_refresh"] = {
                "triggered": refresh_error is None,
                "verified": refresh_error is None,
                "via": refresh_via,
                "request_path": str(request_path) if refresh_via == "request_file" else None,
                "reason": refresh_error or "",
            }
            if refresh_error:
                summary["error"] = refresh_error
            report["summary"] = summary
            report["after_tables"] = {key: len(value) for key, value in after_tables.items()}
            report["snapshot_refresh"] = summary["snapshot_refresh"]
            summary["audit_report_path"] = str(report_path)
            _write_json_atomic(report_path, report)
            if refresh_error:
                progress(0, "落表完成但刷新失败", refresh_error)
            else:
                progress(100, "已写入并回读，已触发 99 / 97 刷新", "via=" + str(refresh_via))
            return summary
        finally:
            lock.release()
    except EngineError as exc:
        summary["error"] = str(exc)
        progress(0, "采集或对账停止", str(exc))
        return summary
    except Exception:
        summary["error"] = "采集或对账未完成，请检查只读会话、参数与授权"
        progress(0, "采集或对账停止", "未预期异常，已隐藏原始细节")
        return summary
    finally:
        if reader is not None:
            try:
                reader.close()
            except Exception:
                pass


def build_parser():
    parser = argparse.ArgumentParser(
        description="Portable LEAP read-only inventory reconciliation (dry-run by default)"
    )
    parser.add_argument("--date", default=None, help="Target business date YYYY-MM-DD (default yesterday)")
    parser.add_argument("--modules", default=DEFAULT_MODULES)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true", help="Local reconciliation only (default)")
    mode.add_argument("--apply", action="store_true", help="Idempotently apply rows and trigger 99/97 refresh")
    parser.add_argument("--store-name", default="")
    parser.add_argument("--inventory-sheet-id", default="")
    parser.add_argument("--recipe-sheet-id", default="")
    parser.add_argument("--loss-sheet-id", default="")
    parser.add_argument("--audit-dir", default=None)
    parser.add_argument("--script-root", default=None)
    parser.add_argument("--gsheets-bin", default=None)
    parser.add_argument("--cdp-url", default=DEFAULT_CDP_URL)
    parser.add_argument("--checkpoint-cache", default=None, help="Per-module resume cache file")
    parser.add_argument("--discard-cache", action="store_true", help="Delete the resume cache before collecting")
    parser.add_argument("--auto-bootstrap", action="store_true", help="Auto-append newly observed SKUs without overwriting existing rows")
    parser.add_argument("--skip-conflict-key", action="append", default=[], help="Isolate and skip a specific mapping conflict key during apply")
    parser.add_argument("--profile-id", default="default", help="Active store profile namespace")
    parser.add_argument("--client-id", default=None, help="Optional lease lock client id")
    parser.add_argument("--lock-ttl", type=int, default=lease_lock.DEFAULT_TTL_SECONDS, help="Cloud lease lock TTL seconds")
    parser.add_argument(
        "--snapshot-refresh-cmd", default=None,
        help="Absolute path to an approved snapshot script in --script-root",
    )
    parser.add_argument("--local-db", default=None, help="Local SQLite store.db path for local-first storage")
    parser.add_argument("--storage-mode", default="google_sheets", choices=("google_sheets", "local_only"))
    return parser


def main(argv=None):
    _ensure_utf8_stdio()
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.date:
        try:
            args.date = date.fromisoformat(args.date).isoformat()
        except ValueError:
            parser.error("--date 需为 YYYY-MM-DD")
    try:
        parse_modules(args.modules)
    except EngineError as exc:
        parser.error(str(exc))
    result = run_pipeline(args)
    result["audit_report_path"] = None
    result.pop("store_name", None)
    result.get("snapshot_refresh", {}).pop("request_path", None)
    for key in ("snapshot_99", "snapshot_97"):
        result[key].pop("store", None)
    print(json.dumps(result, ensure_ascii=False, allow_nan=False))
    return 1 if result.get("error") else 0


if __name__ == "__main__":
    raise SystemExit(main())
