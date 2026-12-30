"""Read-only snapshot metadata. Never import or execute business workspace code."""
import argparse
from datetime import datetime, timezone, timedelta
import json
from pathlib import Path
import re
import subprocess
import sys

# Python -I does not add the packaged script directory to sys.path.
if __package__:
    from . import gsheets_auth as desktop
else:
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import gsheets_auth as desktop

LOCAL = timezone(timedelta(hours=8))
TABS = ('99_看板快照', '97_消耗异动快照')


def progress(percent, step):
    print(json.dumps(dict(type='progress', percent=percent, step=step), ensure_ascii=False),
          file=sys.stderr, flush=True)


def instant(value):
    text = str(value).strip().replace('/', '-').replace('Z', '+00:00')
    if ':' not in text:
        raise ValueError()
    result = datetime.fromisoformat(text)
    return result if result.tzinfo else result.replace(tzinfo=LOCAL)


def _unavailable_metadata(reason):
    return {
        "status": "unavailable",
        "updated_at": None,
        "date": None,
        "chunks": 0,
        "rows": 0,
        "length": 0,
        "reason": reason,
    }


def _trim_trailing_blank_rows(data_rows):
    trimmed = list(data_rows)
    while trimmed and (
        not isinstance(trimmed[-1], (list, tuple))
        or not any(str(c or "").strip() for c in trimmed[-1])
    ):
        trimmed.pop()
    return trimmed


def _parse_chunked_rows(meta, chunk_rows):
    chunk_rows = _trim_trailing_blank_rows(chunk_rows)
    try:
        count = int(str(meta[4]).replace(",", ""))
        length = int(str(meta[5]).replace(",", ""))
    except (ValueError, TypeError, OverflowError):
        return None, "快照分块计数异常"
    if count < 1 or length < 0:
        return None, "快照分块计数异常"
    if len(chunk_rows) != count:
        return None, f"快照分块数量不符(META={count}, 实读={len(chunk_rows)})"
    actual_len = 0
    for expected_idx, row in enumerate(chunk_rows, 1):
        if not isinstance(row, (list, tuple)) or len(row) < 2:
            return None, f"快照分块第{expected_idx}行格式异常"
        try:
            idx = int(float(str(row[0]).strip()))
        except (ValueError, TypeError, OverflowError):
            return None, f"快照分块第{expected_idx}行序号异常"
        if idx != expected_idx:
            return None, f"快照分块序号不连续或重复(期望={expected_idx}, 实读={idx})"
        text = row[1] if isinstance(row[1], str) else ("" if row[1] is None else str(row[1]))
        if not text:
            return None, f"快照分块第{expected_idx}行为空"
        actual_len += len(text)
    if actual_len != length:
        return None, f"快照分块长度不一致(META={length}, 实读={actual_len})"
    return (count, length), ""


def _parse_tabular_99_rows(meta, rows):
    if len(rows) < 3 or not isinstance(rows[1], (list, tuple)) or not any(str(c or "").strip() for c in rows[1]):
        return None, "快照缺少表头或数据行"
    try:
        count = int(str(meta[5]).replace(",", ""))
    except (ValueError, TypeError, OverflowError):
        return None, "快照行数计数异常"
    if count < 1:
        return None, "快照行数异常(META<1)"
    data = _trim_trailing_blank_rows(rows[2:])
    if len(data) != count:
        return None, f"快照行数异常(META={count}, 实读={len(data)})"
    if not all(isinstance(row, (list, tuple)) and row and any(str(c or "").strip() for c in row) for row in data):
        return None, "快照存在空行"
    return count, ""


def parse_snapshot_metadata(rows, *, trend=None, allow_empty_timestamp=False):
    """Unified fail-closed metadata parser shared by verifier and inventory engine.

    ``trend=True`` validates chunked ``97_消耗异动快照`` (no header row).
    ``trend=False`` validates ``99_看板快照`` (either chunked with header or tabular).
    ``trend=None`` accepts either layout while preserving strict checks.
    ``allow_empty_timestamp=True`` is reserved for pre-refresh cold-start baselines.
    """
    if not rows or not isinstance(rows, list):
        return _unavailable_metadata("快照为空")
    meta = rows[0]
    if not isinstance(meta, (list, tuple)) or len(meta) < 6 or str(meta[0]).strip() != "META":
        return _unavailable_metadata("快照 META 行异常")
    store = str(meta[1] or "").strip()
    if not store:
        return _unavailable_metadata("快照门店元数据缺失")
    updated_raw = str(meta[3] or "").strip()
    if not updated_raw:
        if not allow_empty_timestamp:
            return _unavailable_metadata("快照时间戳缺失")
        updated_iso = None
    else:
        try:
            updated_iso = instant(updated_raw).isoformat()
        except ValueError:
            return _unavailable_metadata("快照时间戳格式无效")
    date_str = str(meta[2]).strip() if meta[2] not in (None, "") else None

    def ok_chunked(count, length):
        return {
            "status": "ok",
            "format": "chunked",
            "updated_at": updated_raw or None,
            "updated_iso": updated_iso,
            "date": date_str,
            "store": store,
            "rows": count,
            "chunks": count,
            "length": length,
            "reason": "",
        }

    def ok_tabular(count):
        return {
            "status": "ok",
            "format": "tabular",
            "updated_at": updated_raw or None,
            "updated_iso": updated_iso,
            "date": date_str,
            "store": store,
            "rows": count,
            "chunks": count,
            "length": count,
            "reason": "",
        }

    if trend is True:
        parsed, reason = _parse_chunked_rows(meta, rows[1:])
        return ok_chunked(*parsed) if parsed else _unavailable_metadata(reason)

    has_header = (
        len(rows) >= 3
        and isinstance(rows[1], (list, tuple))
        and any(str(c or "").strip() for c in rows[1])
    )
    if trend is False:
        if not has_header:
            return _unavailable_metadata("快照缺少表头或数据行")
        header_first = str(rows[1][0] or "").strip()
        try:
            meta4_int = int(str(meta[4]).replace(",", ""))
        except (ValueError, TypeError, OverflowError):
            meta4_int = 0
        chunk_res = None
        chunk_reason = ""
        if meta4_int >= 1:
            chunk_res, chunk_reason = _parse_chunked_rows(meta, rows[2:])
            if chunk_res:
                return ok_chunked(*chunk_res)
        tab_res, tab_reason = _parse_tabular_99_rows(meta, rows)
        if tab_res is not None:
            return ok_tabular(tab_res)
        # Report the reason matching the apparent sheet layout.
        if meta4_int >= 1 and header_first in ("序号", "分块", "chunk"):
            return _unavailable_metadata(chunk_reason)
        return _unavailable_metadata(tab_reason)

    # Generic auto-detection for callers that omit ``trend``.
    reasons = []
    if has_header:
        chunk_res, chunk_reason = _parse_chunked_rows(meta, rows[2:])
        if chunk_res:
            return ok_chunked(*chunk_res)
        tab_res, tab_reason = _parse_tabular_99_rows(meta, rows)
        if tab_res is not None:
            return ok_tabular(tab_res)
        reasons.extend((chunk_reason, tab_reason))
    direct_res, direct_reason = _parse_chunked_rows(meta, rows[1:])
    if direct_res:
        return ok_chunked(*direct_res)
    reasons.append(direct_reason)
    return _unavailable_metadata(next((r for r in reasons if r), "快照元数据不完整"))


def metadata(rows, trend):
    parsed = parse_snapshot_metadata(rows, trend=trend)
    if parsed["status"] != "ok":
        raise ValueError(parsed["reason"])
    return parsed["updated_iso"], parsed["rows"]


def read_snapshots(workspace, sheet_id='', binary=''):
    exe = desktop.locate_binary(binary)
    if not exe:
        raise FileNotFoundError()
    if not sheet_id:
        # Legacy fallback reads only a literal, never imports business code.
        source = Path(workspace) / 'build_trend_snapshot.py'
        if not desktop.direct_path(source) or source.stat().st_size > 2000000:
            raise FileNotFoundError()
        match = re.search(r'''(?m)^BOOK_ID\s*=\s*["']([a-zA-Z0-9_-]+)["']''', source.read_text(encoding='utf-8-sig'))
        sheet_id = match[1] if match else ''
    if not desktop.sheet_id_valid(sheet_id):
        raise FileNotFoundError()
    result = {}
    for tab in TABS:
        key = 'snapshot_' + tab[:2]
        proc = subprocess.run([exe, 'readonly', 'read', sheet_id, "'" + tab + "'!A:F",
                               '--value-render-option', 'FORMATTED_VALUE', '--json'],
                              capture_output=True, timeout=10, encoding='utf-8-sig',
                              creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        if proc.returncode:
            raise ConnectionError()
        rows = desktop.parse_gsheets_read_payload(proc.stdout)
        result[key+'_updated_at'], result[key+'_rows'] = metadata(rows, tab.startswith('97'))
    return result


def compare(base, latest):
    advanced = True
    for key in ('snapshot_99', 'snapshot_97'):
        count, stamp = key+'_rows', key+'_updated_at'
        for row in (base, latest):
            if type(row.get(count)) is not int or row[count] <= 0:
                return False, '快照行数异常，已保护原图未删除'
        if latest[count] * 2 < base[count]:
            return False, '快照行数异常下降，需人工复核'
        if instant(latest[stamp]) <= instant(base[stamp]):
            advanced = False
    return advanced, '双快照时间已推进，行数正常' if advanced else '等待 99 / 97 均刷新'


def check(action, workspace, baseline=None, sheet_id='', binary=''):
    result = dict(ok=False, verified=False, snapshot_99_updated_at=None, snapshot_97_updated_at=None,
                  snapshot_99_rows=0, snapshot_97_rows=0)
    try:
        progress(15 if action == 'baseline' else 75, '只读核对 99 / 97 快照')
        result.update(read_snapshots(workspace, sheet_id, binary))
        if action == 'verify':
            if not baseline or not baseline.get('ok'):
                result['reason'] = '缺少派发前有效基线，仅可人工确认'
            else:
                result['verified'], result['reason'] = compare(baseline, result)
        else:
            result['reason'] = '99 / 97 快照读取成功'
        result['ok'] = True
    except FileNotFoundError:
        result['reason'] = '找不到 gsheets 或快照连接配置，请检查本机 CLI 与业务路径'
    except (OSError, subprocess.SubprocessError):
        result['reason'] = '快照读取失败，请检查网络及 gsheets 只读授权'
    except (ValueError, KeyError, TypeError, IndexError, AttributeError, OverflowError):
        result['reason'] = '快照时间、记录行数或分块异常，请人工复核'
    return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--action', choices=['baseline', 'verify'], required=True)
    parser.add_argument('--workspace', default=r'F:\Luckin')
    parser.add_argument('--inventory-sheet-id', default='')
    parser.add_argument('--gsheets-bin', default='')
    parser.add_argument('--baseline-json', default='{}')
    args = parser.parse_args()
    try:
        base = json.loads(args.baseline_json)
    except ValueError:
        base = None
    print(json.dumps(check(args.action, args.workspace, base, args.inventory_sheet_id, args.gsheets_bin)))
