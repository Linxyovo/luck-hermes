"""Built-in generic ``99_看板快照`` and ``97_消耗异动快照`` refresher.

Used automatically whenever no external whitelisted ``refresh_snapshots.py``
is present in ``scriptDir``. Supports dual-track fresh-fruit estimation:
- Financial truth in ``02`` col F stays blank when exact conversion is missing.
- Operational projections in ``99`` / ``97`` may cite ``估算参考系数`` from
  ``01_SKU字典`` and explicitly tag the SKU with ``estimated: true``.
"""
from __future__ import annotations

import json
import re
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation

LOCAL_TZ = timezone(timedelta(hours=8))
CHUNK_SIZE = 40000
SHEET_01 = "01_SKU字典"
SHEET_02 = "02_每日实盘与报损流"
SHEET_03 = "03_订货观察日志"
SHEET_04 = "04_到货实收核销流"
SHEET_05 = "05_低值易耗编码库"
SHEET_99 = "99_看板快照"
SHEET_97 = "97_消耗异动快照"

_QTY_UNIT_RE = re.compile(r"([0-9]+(?:\.[0-9]+)?)\s*([A-Za-z\u4e00-\u9fff]+)")


def _to_dec(value):
    if value is None or value == "":
        return None
    try:
        d = Decimal(str(value).strip().replace(",", ""))
        return d if d.is_finite() else None
    except (InvalidOperation, ValueError):
        return None


def _parse_iso(ts):
    if not ts:
        return None
    try:
        dt = datetime.fromisoformat(str(ts).replace("/", "-").replace("Z", "+00:00"))
        return dt if dt.tzinfo else dt.replace(tzinfo=LOCAL_TZ)
    except ValueError:
        return None


def _next_timestamp(*previous_rows):
    now = datetime.now(LOCAL_TZ).replace(microsecond=0)
    latest = None
    for rows in previous_rows:
        if rows and isinstance(rows[0], list) and len(rows[0]) >= 4 and str(rows[0][0]).strip() == "META":
            dt = _parse_iso(rows[0][3])
            if dt and (latest is None or dt > latest):
                latest = dt
    if latest is not None and now <= latest:
        now = latest + timedelta(seconds=1)
    return now.isoformat(timespec="seconds")


def _cell(row, idx):
    if not isinstance(row, (list, tuple)) or idx >= len(row) or row[idx] is None:
        return ""
    return str(row[idx]).strip()


def _estimate_from_text(text, ref_factor, base_unit=None):
    """Best-effort estimate from raw inventory text × reference factor."""
    raw = str(text or "").strip()
    if not raw or ref_factor is None or ref_factor <= 0:
        return None
    clean_match = re.search(r"\+清洗\s*([0-9]+(?:\.[0-9]+)?)", raw)
    cleaned = Decimal(clean_match.group(1)) if clean_match else Decimal(0)
    base_part = re.sub(r"\+清洗\s*[0-9]+(?:\.[0-9]+)?\s*[A-Za-z\u4e00-\u9fff]*", "", raw)
    matches = _QTY_UNIT_RE.findall(base_part)
    if not matches:
        return float(cleaned) if cleaned > 0 else None
    total = Decimal(0)
    for num_text, unit in matches:
        qty = _to_dec(num_text)
        if qty is not None and qty >= 0:
            # Loose fruit and washed pieces are already counted individually.
            total += qty if base_unit == "个" and unit in ("个", "支") else qty * ref_factor
    total += cleaned
    return round(float(total), 2)


def _chunk_rows(payload, store_name, ds, updated_at, include_header=False):
    raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    chunks = [raw[i:i + CHUNK_SIZE] for i in range(0, len(raw), CHUNK_SIZE)] or ["{}"]
    meta = ["META", store_name or "门店", ds, updated_at, len(chunks), len(raw)]
    rows = [meta]
    if include_header:
        rows.append(["序号", "分块JSON"])
    for idx, chunk in enumerate(chunks, 1):
        rows.append([idx, chunk])
    return rows


def _gs_cell(value):
    if value is None or value == "":
        return {}
    if isinstance(value, bool):
        return {"userEnteredValue": {"boolValue": value}}
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return {"userEnteredValue": {"numberValue": value}}
    return {"userEnteredValue": {"stringValue": str(value)}}


def _write_snapshot_request(sheet_id, new_rows, old_len):
    width = max((len(r) for r in new_rows), default=6)
    total_rows = max(len(new_rows), old_len)
    padded = []
    for i in range(total_rows):
        row = list(new_rows[i]) if i < len(new_rows) else []
        row += [""] * max(0, width - len(row))
        padded.append({"values": [_gs_cell(v) for v in row]})
    return {
        "updateCells": {
            "range": {
                "sheetId": sheet_id,
                "startRowIndex": 0,
                "endRowIndex": total_rows,
                "startColumnIndex": 0,
                "endColumnIndex": width,
            },
            "rows": padded,
            "fields": "userEnteredValue",
        }
    }


def _sheet_props(info):
    out = {}
    sheets = info.get("sheets") if isinstance(info, dict) else None
    if not isinstance(sheets, list):
        return out
    for item in sheets:
        props = item.get("properties") if isinstance(item, dict) else None
        if isinstance(props, dict) and props.get("title"):
            out[str(props["title"])] = props
    return out


def refresh_builtin_snapshots(client, spreadsheet_id, ds, store_name="", props=None):
    """Recompute and write ``99_看板快照`` and ``97_消耗异动快照`` using built-in logic."""
    if __package__:
        from . import leap_inventory_engine as eng
    else:
        import leap_inventory_engine as eng

    sheet_props = dict(props) if props else _sheet_props(client.info(spreadsheet_id))
    missing = [s for s in (SHEET_99, SHEET_97) if s not in sheet_props]
    if missing:
        raise eng.EngineError("缺少快照工作表（" + "、".join(missing) + "），请在系统设置点击「初始化门店底表」")

    dict_rows = client.read(spreadsheet_id, f"'{SHEET_01}'!A:J")
    dictionary = eng.parse_dictionary(dict_rows)
    low_codes = set()
    if SHEET_05 in sheet_props:
        try:
            low_codes = eng.parse_low_value_codes(client.read(spreadsheet_id, f"'{SHEET_05}'!A:Z"))
        except Exception:
            low_codes = set()

    rows_02 = client.read(spreadsheet_id, f"'{SHEET_02}'!A:H")
    rows_03 = client.read(spreadsheet_id, f"'{SHEET_03}'!A:Q")
    rows_04 = client.read(spreadsheet_id, f"'{SHEET_04}'!A:L")
    if not rows_02 or not eng._headers_match(rows_02[0], eng.HEADERS[SHEET_02]):
        raise eng.EngineError(SHEET_02 + " 表头不符，内置刷新已中止（请核对或初始化门店底表）")
    if not rows_03 or not eng._headers_match(rows_03[0], eng.HEADERS[SHEET_03]):
        raise eng.EngineError(SHEET_03 + " 表头不符，内置刷新已中止（请核对或初始化门店底表）")
    if not rows_04 or not eng._headers_match(rows_04[0], eng.HEADERS[SHEET_04]):
        raise eng.EngineError(SHEET_04 + " 表头不符，内置刷新已中止（请核对或初始化门店底表）")

    prev_99 = []
    prev_97 = []
    try:
        prev_99 = client.read(spreadsheet_id, f"'{SHEET_99}'!A:Z", "FORMATTED_VALUE")
    except Exception:
        prev_99 = []
    try:
        prev_97 = client.read(spreadsheet_id, f"'{SHEET_97}'!A:F", "FORMATTED_VALUE")
    except Exception:
        prev_97 = []

    updated_at = _next_timestamp(prev_99, prev_97)

    # Gather stock history per SKU (excluding low-value and isolated merchandise)
    stock_by_sku = defaultdict(list)
    estimated_skus = set()
    for row in rows_02[1:]:
        d_txt = _cell(row, 0)
        code = _cell(row, 2)
        if not d_txt or not code or code in low_codes:
            continue
        entry = dictionary.get(code)
        if not entry or str(entry.get("status") or "").startswith("隔离"):
            continue
        base_val = _to_dec(_cell(row, 5))
        estimated = False
        if base_val is not None:
            qty = float(base_val)
        else:
            ref_factor = entry.get("ref_factor")
            base_unit = eng.packaging_unit_and_factors(entry)[0] if ref_factor else None
            est = _estimate_from_text(_cell(row, 4), ref_factor, base_unit)
            if est is None:
                continue
            qty = est
            estimated = True
            estimated_skus.add(code)
        loss_val = float(_to_dec(_cell(row, 6)) or Decimal(0))
        stock_by_sku[code].append((d_txt, qty, loss_val, estimated))

    # Gather in-transit orders (ordered on/before ds, expected after ds)
    in_transit = defaultdict(float)
    for row in rows_03[1:]:
        order_date = _cell(row, 0)
        arrival_date = _cell(row, 4)
        code = _cell(row, 6)
        qty = _to_dec(_cell(row, 14))
        if not code or qty is None or qty <= 0:
            continue
        if order_date <= ds and (not arrival_date or arrival_date > ds):
            in_transit[code] += float(qty)

    # Gather received arrivals by (date, sku)
    arrivals = defaultdict(float)
    for row in rows_04[1:]:
        arr_date = _cell(row, 0)
        code = _cell(row, 2)
        qty = _to_dec(_cell(row, 8))
        if arr_date and code and qty is not None and qty > 0:
            arrivals[(arr_date, code)] += float(qty)

    items = []
    anomalies = []
    for code in sorted(stock_by_sku):
        entry = dictionary[code]
        series = sorted(stock_by_sku[code], key=lambda x: x[0])
        latest_date, latest_stock, _latest_loss, latest_est = series[-1]
        daily_consumptions = []
        for idx in range(1, len(series)):
            prev_d, prev_q, _prev_l, prev_e = series[idx - 1]
            cur_d, cur_q, cur_l, cur_e = series[idx]
            try:
                span_days = max(1, (datetime.fromisoformat(cur_d) - datetime.fromisoformat(prev_d)).days)
            except ValueError:
                span_days = 1
            rec = arrivals.get((cur_d, code), 0.0)
            used = (prev_q + rec - cur_q - cur_l) / span_days
            if used >= 0:
                daily_consumptions.append((cur_d, round(used, 2), prev_e or cur_e))
        avg_use = (
            round(sum(x[1] for x in daily_consumptions[-14:]) / len(daily_consumptions[-14:]), 2)
            if daily_consumptions
            else 0.0
        )
        days_supply = round(latest_stock / avg_use, 1) if avg_use > 0 else None
        is_est = latest_est or any(x[2] for x in daily_consumptions[-14:])
        items.append({
            "gs": code,
            "name": entry.get("short_name") or entry.get("raw_name") or code,
            "category": entry.get("category") or "",
            "date": latest_date,
            "stock": round(latest_stock, 2),
            "in_transit": round(in_transit.get(code, 0.0), 2),
            "avg_daily_use": avg_use,
            "days_of_supply": days_supply,
            "estimated": is_est,
        })
        if len(daily_consumptions) >= 2 and avg_use > 0:
            last_d, last_use, last_est = daily_consumptions[-1]
            ratio = round(last_use / avg_use, 2)
            if ratio >= 1.5 or ratio <= 0.5:
                anomalies.append({
                    "gs": code,
                    "name": entry.get("short_name") or entry.get("raw_name") or code,
                    "date": last_d,
                    "daily_use": last_use,
                    "avg_daily_use": avg_use,
                    "ratio": ratio,
                    "estimated": last_est or is_est,
                })

    payload_99 = {
        "meta": {"latest_date": ds, "updated_at": updated_at, "engine": "builtin", "estimated_count": len(estimated_skus)},
        "items": items,
        "daily_series": [{"date": ds, "sku_count": len(items)}],
    }
    payload_97 = {
        "meta": {"latest_date": ds, "updated_at": updated_at, "engine": "builtin"},
        "anomalies": anomalies,
    }
    rows_99_new = _chunk_rows(payload_99, store_name, ds, updated_at, include_header=True)
    rows_97_new = _chunk_rows(payload_97, store_name, ds, updated_at, include_header=False)

    sid_99 = sheet_props[SHEET_99].get("sheetId")
    sid_97 = sheet_props[SHEET_97].get("sheetId")
    if type(sid_99) is not int or type(sid_97) is not int:
        raise eng.EngineError("快照工作表 sheetId 缺失，内置刷新已中止")

    client.batch_update(
        spreadsheet_id,
        [
            _write_snapshot_request(sid_99, rows_99_new, len(prev_99)),
            _write_snapshot_request(sid_97, rows_97_new, len(prev_97)),
        ],
    )
    check_99 = eng.parse_snapshot_metadata(client.read(spreadsheet_id, f"'{SHEET_99}'!A:Z", "FORMATTED_VALUE"))
    check_97 = eng.parse_snapshot_metadata(client.read(spreadsheet_id, f"'{SHEET_97}'!A:F", "FORMATTED_VALUE"))
    if check_99.get("status") != "ok" or check_97.get("status") != "ok":
        raise eng.EngineError("内置 99/97 刷新后回读校验未通过")
    return {
        "via": "builtin",
        "updated_at": updated_at,
        "items": len(items),
        "anomalies": len(anomalies),
        "estimated_skus": sorted(estimated_skus),
    }
