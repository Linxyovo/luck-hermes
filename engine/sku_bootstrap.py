"""LEAP-driven auto-bootstrap and append-only auto-grow for ``01_SKU字典``.

Hard protection rule for existing stores:
- Existing GS entries in ``01_SKU字典`` are NEVER overwritten (short name,
  category, conversion chain, status, recipe mapping, reference factor remain
  strictly untouched).
- Only brand-new GS codes are appended (merchandise/promo items are flagged
  ``隔离·周边`` so they do not pollute daily inventory/order views).
- Existing entries may ONLY receive an optional ``order_unit`` backfill when
  column E is currently blank.
"""
from __future__ import annotations

import re

AUTO_STATUS = "自动收录·可微调"
ISOLATED_MERCH_STATUS = "隔离·周边"

STANDARD_CATEGORIES = (
    "咖啡豆",
    "奶制品",
    "糖浆果酱",
    "茶底粉料",
    "鲜果食材",
    "烘焙轻食",
    "小料配料",
    "杯盖包材",
    "水冰耗材",
    "清洁消杀",
    "周边宣传",
)

MERCH_RE = re.compile(
    r"周边|桌贴|桌牌|跳跳卡|中帆|立牌|窗贴|特调卡|温湿度计|奶油枪(?!用?气弹)|"
    r"底料勺|定量勺|活动贴纸|宣传品|海报|器具|马克杯|保温杯|帆布袋|挂件|徽章|贴纸|立牌"
)

_CATEGORY_RULES = (
    ("周边宣传", MERCH_RE),
    ("清洁消杀", re.compile(r"清洁|消毒|抹布|洗洁精|洗手液|除垢|酒精|垃圾袋|手套|围裙|海绵|百洁布")),
    ("咖啡豆", re.compile(r"咖啡豆|意式拼配|耶加|SOE|冻干咖啡|咖啡粉|挂耳")),
    ("奶制品", re.compile(r"牛奶|鲜奶|厚乳|椰乳|燕麦奶|淡奶油|炼乳|植脂|奶盖|乳|芝士|黄油|稀奶油|牛乳")),
    ("糖浆果酱", re.compile(r"糖浆|果酱|果蜜|果蓉|淋酱|巧克力酱|焦糖酱|调味酱|糖包|蔗糖|蜂蜜|风味糖")),
    ("茶底粉料", re.compile(r"茶包|茶叶|绿茶|红茶|乌龙|茉莉|抹茶|可可粉|奶茶粉|饮品粉|固体饮料|茶底|花茶|黑糖粉")),
    ("鲜果食材", re.compile(r"鲜橙|柠檬|青柠|鲜果|苹果|草莓|芒果|葡萄|西柚|香蕉|桃|水果|果汁|果肉|蓝莓|树莓")),
    ("烘焙轻食", re.compile(r"面包|蛋糕|可颂|贝果|三明治|卷|吐司|司康|曲奇|饼干|软欧|恰巴塔|甜点|轻食|瑞士卷|慕斯|蛋挞")),
    ("小料配料", re.compile(r"珍珠|波波|椰果|芋圆|红豆|布丁|寒天|爆珠|燕麦|坚果|果干|脆片|小料|气弹|香草|奥利奥")),
    ("杯盖包材", re.compile(r"纸杯|塑料杯|冷杯|热杯|杯盖|吸管|纸袋|手提袋|打包袋|杯套|杯托|餐巾纸|封口膜|打包盒|标签纸|小票")),
    ("水冰耗材", re.compile(r"冰块|食用冰|滤芯|纯净水|矿泉水|气泡水|苏打水|热水袋|水桶")),
)

# e.g. 100支/包*10包/箱 or 50个/条×20条/箱
_TWO_LEVEL_RE = re.compile(
    r"(\d+(?:\.\d+)?)\s*([A-Za-z\u4e00-\u9fff]{1,4})\s*/\s*([A-Za-z\u4e00-\u9fff]{1,4})\s*[*×xX]\s*"
    r"(\d+(?:\.\d+)?)\s*\3\s*/\s*([A-Za-z\u4e00-\u9fff]{1,4})"
)
# e.g. 1L*12盒/箱, 500g*20袋/箱, 250ml×24瓶/箱, 1kg*9袋/箱
_WEIGHT_COUNT_RE = re.compile(
    r"(?:\d+(?:\.\d+)?\s*(?:ml|mL|ML|l|L|kg|KG|g|G|克|千克|升|毫升)\s*[*×xX]\s*)"
    r"(\d+(?:\.\d+)?)\s*([A-Za-z\u4e00-\u9fff]{1,4})\s*/\s*([A-Za-z\u4e00-\u9fff]{1,4})"
)
# e.g. 12盒/箱, 20袋/筐, 100支/包
_SIMPLE_COUNT_RE = re.compile(
    r"(?<![A-Za-z\d.])(\d+(?:\.\d+)?)\s*([A-Za-z\u4e00-\u9fff]{1,4})\s*/\s*([A-Za-z\u4e00-\u9fff]{1,4})"
)
# Weight/volume only units do not give piece count for fresh produce.
_MEASURE_UNITS = {"g", "kg", "ml", "l", "克", "千克", "斤", "两", "升", "毫升"}
_FRESH_WEIGHT_RE = re.compile(r"(?:鲜橙|香水柠檬|鲜柠|散称|称重|鲜果|约\s*\d)")


def _fmt_num(text):
    val = float(text)
    return str(int(val)) if val.is_integer() else f"{val:g}"


def parse_spec_conversion(spec_name, order_unit="", check_unit=""):
    """Parse common packaging specs into ``(conversion_chain, base_unit, uncertain)``.

    Never guesses a piece count for weight-bagged fresh produce or irregular specs.
    """
    text = str(spec_name or "").strip()
    check_parts = [p.strip() for p in str(check_unit or "").split("/") if p.strip()]
    fallback_base = check_parts[-1] if check_parts else str(order_unit or "").strip()

    m2 = _TWO_LEVEL_RE.search(text)
    if m2:
        inner_n, inner_u, mid_u, outer_n, outer_u = m2.groups()
        if inner_u.lower() not in _MEASURE_UNITS:
            chain = f"1{outer_u}={_fmt_num(outer_n)}{mid_u}; 1{mid_u}={_fmt_num(inner_n)}{inner_u}"
            return chain, inner_u, False

    mw = _WEIGHT_COUNT_RE.search(text)
    if mw:
        count_n, mid_u, outer_u = mw.groups()
        # If fresh fruit is counted in pieces (个) while the bag is priced by weight, stay blank.
        if fallback_base == "个" and mid_u != "个" and _FRESH_WEIGHT_RE.search(text):
            return "", "个", True
        if mid_u.lower() not in _MEASURE_UNITS and outer_u.lower() not in _MEASURE_UNITS:
            return f"1{outer_u}={_fmt_num(count_n)}{mid_u}", mid_u, False

    if _FRESH_WEIGHT_RE.search(text) and fallback_base == "个":
        return "", "个", True

    ms = _SIMPLE_COUNT_RE.search(text)
    if ms:
        count_n, inner_u, outer_u = ms.groups()
        if inner_u.lower() in _MEASURE_UNITS:
            if fallback_base == "个":
                return "", "个", True
            return "", fallback_base or outer_u, True
        if outer_u.lower() not in _MEASURE_UNITS:
            return f"1{outer_u}={_fmt_num(count_n)}{inner_u}", inner_u, False

    return "", fallback_base, True


def classify_sku(spec_name, group_name=""):
    """Classify a SKU into one of ``STANDARD_CATEGORIES`` plus merchandise flag."""
    hay = f"{group_name or ''} {spec_name or ''}".strip()
    for category, pattern in _CATEGORY_RULES:
        if pattern.search(hay):
            return category, category == "周边宣传"
    return "小料配料", False


def clean_short_name(spec_name):
    """Build a concise human-readable default short name from official LEAP text."""
    text = str(spec_name or "").strip()
    text = re.sub(r"[【\[][^】\]]*[】\]]", "", text)
    text = re.sub(r"^(?:冷冻|冷藏|常温)[-－·\s]*", "", text)
    text = re.sub(r"[\(（][^()（）]*\d+[^()（）]*[\)）]", "", text)
    text = _TWO_LEVEL_RE.sub("", text)
    text = _WEIGHT_COUNT_RE.sub("", text)
    text = re.sub(r"\d+(?:\.\d+)?\s*(?:ml|mL|ML|l|L|kg|KG|g|G|克|千克|升|毫升)\s*(?:/\s*[A-Za-z\u4e00-\u9fff]{1,4})?", "", text)
    text = _SIMPLE_COUNT_RE.sub("", text)
    text = re.sub(r"[\s\-*×·/]+$", "", text).strip()
    return (text or str(spec_name or "").strip())[:24]


def _extract_gs(record):
    for key in ("gs", "gs_code", "goodsSpecCode", "specCode", "spec_code"):
        val = record.get(key)
        if val is not None and str(val).strip():
            return str(val).strip()
    return ""


def _doc_units(record):
    order_u = str(record.get("purchaseUnitName") or record.get("unit") or record.get("orderUnitName") or "").strip()
    small_u = str(record.get("shopCheckUnitName") or record.get("baseUnit") or order_u).strip()
    if order_u and small_u and order_u != small_u:
        check_u = f"{order_u}/{small_u}"
    else:
        check_u = small_u or order_u
    return order_u, check_u


def build_bootstrap_plan(dictionary_table, low_codes, docs):
    """Compute an append-only bootstrap/grow plan for ``01_SKU字典``.

    Never alters existing SKU metadata; only optionally fills blank ``order_unit``.
    """
    rows = [list(r) for r in (dictionary_table or []) if isinstance(r, (list, tuple))]
    if not rows:
        rows = [["GS编码", "原始品名", "备忘录简称", "分类", "订货单位", "盘点单位", "换算系数", "状态", "配方逻辑物料", "估算参考系数"]]
    existing = {}
    for idx, row in enumerate(rows[1:], start=1):
        code = str(row[0] or "").strip() if row else ""
        if code and code.startswith("GS") and code not in existing:
            padded = list(row) + [""] * max(0, 10 - len(row))
            existing[code] = (idx, padded)

    dictionary_was_empty = len(existing) == 0
    low = {str(c).strip() for c in (low_codes or set()) if str(c).strip()}
    observed = {}
    for source in ("inventory", "arrival", "order"):
        for rec in (docs or {}).get(source) or []:
            if not isinstance(rec, dict):
                continue
            code = _extract_gs(rec)
            if not code or not code.startswith("GS"):
                continue
            info = observed.setdefault(code, {
                "raw_name": "",
                "group_name": "",
                "order_unit": "",
                "check_unit": "",
                "sources": set(),
            })
            info["sources"].add(source)
            raw_name = str(rec.get("specName") or rec.get("spec_name") or rec.get("goodsName") or rec.get("name") or "").strip()
            if raw_name and not info["raw_name"]:
                info["raw_name"] = raw_name
            group_name = str(rec.get("groupName") or rec.get("categoryName") or rec.get("goodsGroupName") or "").strip()
            if group_name and not info["group_name"]:
                info["group_name"] = group_name
            ou, cu = _doc_units(rec)
            if ou and not info["order_unit"]:
                info["order_unit"] = ou
            if cu and not info["check_unit"]:
                info["check_unit"] = cu

    new_rows = []
    new_skus = []
    skipped_merchandise = []
    order_unit_backfills = []
    merged_rows = [list(r) for r in rows]
    backfill_seen = set()

    for code in sorted(observed):
        info = observed[code]
        if code in existing:
            row_idx, padded = existing[code]
            if not str(padded[4] or "").strip() and info["order_unit"] and code not in backfill_seen:
                if "arrival" in info["sources"] or "order" in info["sources"]:
                    order_unit_backfills.append({
                        "gs": code,
                        "row_index": row_idx,
                        "order_unit": info["order_unit"],
                    })
                    merged_rows[row_idx] = list(padded)
                    merged_rows[row_idx][4] = info["order_unit"]
                    backfill_seen.add(code)
            continue
        if code in low:
            continue
        category, is_merch = classify_sku(info["raw_name"], info["group_name"])
        short_name = clean_short_name(info["raw_name"])
        conversion, base_unit, uncertain = parse_spec_conversion(
            info["raw_name"], info["order_unit"], info["check_unit"]
        )
        status = ISOLATED_MERCH_STATUS if is_merch else AUTO_STATUS
        check_unit = info["check_unit"] or base_unit
        row = [
            code,
            info["raw_name"],
            short_name,
            category,
            info["order_unit"],
            check_unit,
            conversion if not is_merch else "",
            status,
            "",
            "",
        ]
        new_rows.append(row)
        merged_rows.append(list(row))
        entry_meta = {
            "gs": code,
            "name": info["raw_name"],
            "short_name": short_name,
            "category": category,
            "conversion": conversion if not is_merch else "",
            "status": status,
            "uncertain": uncertain,
            "sources": sorted(info["sources"]),
        }
        if is_merch:
            skipped_merchandise.append(entry_meta)
        else:
            new_skus.append(entry_meta)

    return {
        "dictionary_was_empty": dictionary_was_empty,
        "new_rows": new_rows,
        "new_skus": new_skus,
        "skipped_merchandise": skipped_merchandise,
        "order_unit_backfills": order_unit_backfills,
        "merged_dictionary": merged_rows,
    }


def _cell_value(value):
    if value is None or value == "":
        return {}
    return {"userEnteredValue": {"stringValue": str(value)}}


def apply_dictionary_bootstrap(client, spreadsheet_id, props, plan):
    """Persist new dictionary rows and blank-only order_unit backfills."""
    new_rows = plan.get("new_rows") or []
    backfills = plan.get("order_unit_backfills") or []
    if not new_rows and not backfills:
        return {"appended": 0, "backfilled": 0}
    sid = (props or {}).get("01_SKU字典", {}).get("sheetId")
    if type(sid) is not int:
        return {"appended": 0, "backfilled": 0}
    requests = []
    if new_rows:
        requests.append({
            "appendCells": {
                "sheetId": sid,
                "fields": "userEnteredValue",
                "rows": [{"values": [_cell_value(v) for v in row]} for row in new_rows],
            }
        })
    for item in backfills:
        row_idx = int(item["row_index"])
        requests.append({
            "updateCells": {
                "range": {
                    "sheetId": sid,
                    "startRowIndex": row_idx,
                    "endRowIndex": row_idx + 1,
                    "startColumnIndex": 4,
                    "endColumnIndex": 5,
                },
                "rows": [{"values": [_cell_value(item["order_unit"])]}],
                "fields": "userEnteredValue",
            }
        })
    client.batch_update(spreadsheet_id, requests)
    return {"appended": len(new_rows), "backfilled": len(backfills)}
