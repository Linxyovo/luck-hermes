"""Empty Google Sheet bootstrapper for new stores.

Creates ONLY missing standard worksheets and writes initial header / META rows.
Existing worksheets and all existing data rows are NEVER overwritten or cleared.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

if __package__:
    from . import gsheets_auth as desktop
else:
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import gsheets_auth as desktop

DICT_HEADER = [
    "GS编码", "原始品名", "备忘录简称", "分类", "订货单位",
    "盘点单位", "换算系数", "状态", "配方逻辑物料", "估算参考系数",
]
SHEET_02_HEADER = [
    "业务日期", "星期", "GS编码", "简称", "原始盘点文本", "基准数值",
    "效期报损量", "口径标记",
]
SHEET_03_HEADER = [
    "订货日期", "星期", "订货单号", "单据类型(自动单/手动单)", "期望到货日",
    "覆盖天数", "GS编码", "单据原始品名", "简称", "是否常规主表项",
    "订前库存快照", "系统原始建议量", "订货单位", "是否灰显锁定",
    "店长最终提交量", "人为修正Delta", "备注",
]
SHEET_04_HEADER = [
    "到货日期", "到货单号", "GS编码", "单据原始品名", "简称",
    "T-2自动单提交量", "T-2手动单提交量", "应到总量", "实际到货量",
    "单位", "仓配差额Delta", "状态标记",
]
SHEET_05_HEADER = ["GS编码", "品名", "备注"]

STANDARD_SHEET_ORDER = (
    "01_SKU字典",
    "02_每日实盘与报损流",
    "03_订货观察日志",
    "04_到货实收核销流",
    "05_低值易耗编码库",
    "99_看板快照",
    "97_消耗异动快照",
)


def initial_rows(title, store_name=""):
    label = str(store_name or "").strip() or "门店"
    if title == "01_SKU字典":
        return [list(DICT_HEADER)]
    if title == "02_每日实盘与报损流":
        return [list(SHEET_02_HEADER)]
    if title == "03_订货观察日志":
        return [list(SHEET_03_HEADER)]
    if title == "04_到货实收核销流":
        return [list(SHEET_04_HEADER)]
    if title == "05_低值易耗编码库":
        return [list(SHEET_05_HEADER)]
    if title == "99_看板快照":
        return [["META", label, "", "", 1, 2], ["序号", "分块JSON"], [1, "{}"]]
    if title == "97_消耗异动快照":
        return [["META", label, "", "", 1, 2], [1, "{}"]]
    return []


def _cell_payload(value):
    if value is None or value == "":
        return {}
    if isinstance(value, bool):
        return {"userEnteredValue": {"boolValue": value}}
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return {"userEnteredValue": {"numberValue": value}}
    return {"userEnteredValue": {"stringValue": str(value)}}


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


def bootstrap_spreadsheet(client, spreadsheet_id, store_name=""):
    """Create missing standard tabs and initial headers; never modify existing tabs."""
    info = client.info(spreadsheet_id)
    props = _sheet_props(info)
    existing = [t for t in STANDARD_SHEET_ORDER if t in props]
    missing = [t for t in STANDARD_SHEET_ORDER if t not in props]
    if not missing:
        return {
            "ok": True,
            "created_sheets": [],
            "existing_sheets": existing,
            "message": "标准底表已齐全，未做任何覆盖或修改",
        }
    client.batch_update(
        spreadsheet_id,
        [{"addSheet": {"properties": {"title": title}}} for title in missing],
    )
    updated_info = client.info(spreadsheet_id)
    updated_props = _sheet_props(updated_info)
    header_requests = []
    for title in missing:
        sid = updated_props.get(title, {}).get("sheetId")
        if type(sid) is not int:
            continue
        rows = initial_rows(title, store_name=store_name)
        if not rows:
            continue
        header_requests.append({
            "appendCells": {
                "sheetId": sid,
                "fields": "userEnteredValue",
                "rows": [{"values": [_cell_payload(v) for v in row]} for row in rows],
            }
        })
    if header_requests:
        client.batch_update(spreadsheet_id, header_requests)
    return {
        "ok": True,
        "created_sheets": missing,
        "existing_sheets": existing,
        "message": f"已初始化 {len(missing)} 张缺失工作表，保留 {len(existing)} 张既有工作表",
    }


def _ensure_utf8_stdio():
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is not None:
            try:
                reconfigure(encoding="utf-8", errors="replace")
            except (OSError, ValueError):
                pass


def main(argv=None):
    _ensure_utf8_stdio()
    parser = argparse.ArgumentParser(description="Initialize missing standard sheets without overwriting data")
    parser.add_argument("--spreadsheet-id", required=True)
    parser.add_argument("--store-name", default="")
    parser.add_argument("--gsheets-bin", default=None)
    args = parser.parse_args(argv)
    try:
        if __package__:
            from .leap_inventory_engine import GSheetsClient
        else:
            from leap_inventory_engine import GSheetsClient
        client = GSheetsClient(desktop.locate_binary(args.gsheets_bin))
        result = bootstrap_spreadsheet(client, args.spreadsheet_id, store_name=args.store_name)
        print(json.dumps(result, ensure_ascii=False))
        return 0
    except Exception as exc:
        msg = str(exc) if exc.__class__.__name__ == "EngineError" else "初始化底表失败，请检查表格 ID、权限与网络"
        print(json.dumps({"ok": False, "created_sheets": [], "existing_sheets": [], "message": msg}, ensure_ascii=False))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
