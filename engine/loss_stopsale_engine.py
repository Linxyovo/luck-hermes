#!/usr/bin/env python3
"""Built-in pure-stdlib Loss & StopSale SQLite engine for Luck Hermes.

Zero third-party dependencies (runs cleanly under ``python -I -B -X utf8``).
Parses Compass StopSale slices (A/B/C) and daily/MTD material loss archives,
skips unbilled/empty days without writing dirty zero rows, and idempotently
persists daily summaries, loss attribution, and stop-sale events into store.db
with read-back verification.
"""
from __future__ import annotations

import argparse
import csv
import datetime
import json
import os
import re
import sqlite3
import sys
from pathlib import Path

DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
UNBILLED_RE = re.compile(
    r"未出账|尚未出账|未结算|暂缓同步|unbilled|not[_ -]?settled|pending[_ -]?settlement",
    re.IGNORECASE,
)
FORBIDDEN_LUCKIN_RE = re.compile(r"^f:[\\/]luckin(?:[\\/]|$)", re.IGNORECASE)

SCHEMA_ENSURE_SQL = """
CREATE TABLE IF NOT EXISTS loss_stopsale_daily (
  business_date TEXT PRIMARY KEY,
  daily_loss_rate REAL,
  mtd_loss_rate REAL,
  daily_stopsale_rate REAL,
  mtd_stopsale_rate REAL,
  daily_avg_cups REAL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS loss_attribution (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  business_date TEXT NOT NULL,
  gs_code TEXT NOT NULL DEFAULT '',
  item_name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT '',
  loss_qty REAL NOT NULL DEFAULT 0,
  loss_rate REAL,
  reason TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  UNIQUE(business_date, gs_code, item_name)
);
CREATE TABLE IF NOT EXISTS stopsale_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  business_date TEXT NOT NULL,
  item_code TEXT NOT NULL DEFAULT '',
  item_name TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  duration_minutes REAL NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  UNIQUE(business_date, item_code, item_name)
);
CREATE TABLE IF NOT EXISTS dashboard_manual_marks (
  business_date TEXT NOT NULL,
  module_key TEXT NOT NULL,
  mark_state TEXT NOT NULL CHECK(mark_state IN ('completed', 'ignored')),
  note TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  PRIMARY KEY(business_date, module_key)
);
"""


class LossEngineError(Exception):
    def __init__(self, message: str, code: str = "LOSS_ENGINE_ERROR"):
        super().__init__(message)
        self.message = message
        self.code = code


def _ensure_utf8_stdio() -> None:
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is None:
            continue
        try:
            reconfigure(encoding="utf-8", errors="replace")
        except (OSError, ValueError):
            pass


def _valid_date(raw: str) -> str:
    text = str(raw or "").strip()
    if not DATE_RE.fullmatch(text):
        raise LossEngineError(f"业务日期须为 YYYY-MM-DD 格式：{text}", code="INVALID_DATE")
    try:
        return datetime.date.fromisoformat(text).isoformat()
    except ValueError:
        raise LossEngineError(f"非法日历日期：{text}", code="INVALID_DATE") from None


def _safe_db_path(raw: str) -> Path:
    text = str(raw or "").strip()
    if not text:
        raise LossEngineError("缺少 --local-db 路径", code="DB_PATH_REQUIRED")
    path = Path(text)
    if not path.is_absolute() or ".." in path.parts:
        raise LossEngineError("本地数据库路径须为安全绝对路径", code="DB_PATH_UNSAFE")
    if FORBIDDEN_LUCKIN_RE.match(str(path)):
        raise LossEngineError("禁止写入受保护的业务目录", code="DB_PATH_FORBIDDEN")
    if path.exists() and path.is_symlink():
        raise LossEngineError("本地数据库不允许为符号链接", code="DB_PATH_SYMLINK")
    return path


def _safe_float(value) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    text = str(value).strip().replace("%", "").replace(",", "")
    if not text or text in ("-", "—", "N/A", "null", "None"):
        return None
    try:
        num = float(text)
    except ValueError:
        return None
    return num if (num == num and abs(num) != float("inf")) else None


def _read_json_safe(path: Path):
    if not path.is_file() or path.is_symlink():
        return None
    raw = path.read_text(encoding="utf-8-sig")
    return json.loads(raw)


def _locate_day_audit_dir(audit_root: Path | None, target_date: str) -> Path | None:
    if audit_root is None or not audit_root.exists() or audit_root.is_symlink() or not audit_root.is_dir():
        return None
    compact = target_date.replace("-", "")
    candidates = [
        audit_root / target_date,
        audit_root / compact,
        audit_root / f"loss_{compact}",
        audit_root / f"compass_{compact}",
    ]
    for cand in candidates:
        if cand.is_dir() and not cand.is_symlink():
            return cand
    # Scan direct subdirectories matching date token
    try:
        for child in sorted(audit_root.iterdir()):
            if child.is_dir() and not child.is_symlink():
                if target_date in child.name or compact in child.name:
                    return child
    except OSError:
        return None
    # Check if audit_root itself directly holds slice files for this date
    if any((audit_root / fn).is_file() for fn in ("A.json", "B.json", "C.json", "损耗指标.json", "loss_summary.json")):
        return audit_root
    return None


def _extract_rows_from_json(doc) -> list[dict]:
    if isinstance(doc, list):
        return [x for x in doc if isinstance(x, dict)]
    if isinstance(doc, dict):
        for key in ("rows", "items", "list", "records", "data"):
            val = doc.get(key)
            if isinstance(val, list):
                return [x for x in val if isinstance(x, dict)]
            if isinstance(val, dict):
                for sub in ("rows", "items", "list", "records"):
                    if isinstance(val.get(sub), list):
                        return [x for x in val[sub] if isinstance(x, dict)]
    return []


def parse_day_audit(day_dir: Path | None, target_date: str) -> dict:
    """Parse local Compass StopSale (A/B/C) & Material Loss files for target_date.

    Returns ``{"status": "skipped", "reason": ...}`` when unbilled or empty,
    never fabricating zero metrics.
    """
    if day_dir is None or not day_dir.is_dir():
        return {"status": "skipped", "date": target_date, "reason": "当日暂无本地损耗或停售归档，已安全跳过"}

    # Check explicit unbilled marker files
    for child in day_dir.iterdir():
        if child.is_file() and UNBILLED_RE.search(child.name):
            return {"status": "skipped", "date": target_date, "reason": "当日尚未出账，已安全跳过"}

    metrics_doc = _read_json_safe(day_dir / "损耗指标.json") or _read_json_safe(day_dir / "loss_summary.json")
    a_doc = _read_json_safe(day_dir / "A.json")
    b_doc = _read_json_safe(day_dir / "B.json")
    c_doc = _read_json_safe(day_dir / "C.json")

    if isinstance(metrics_doc, dict) and UNBILLED_RE.search(str(metrics_doc.get("status") or metrics_doc.get("reason") or "")):
        return {"status": "skipped", "date": target_date, "reason": "当日损耗尚未出账，已安全跳过"}

    daily_loss = None
    mtd_loss = None
    daily_stop = None
    mtd_stop = None
    avg_cups = None

    if isinstance(metrics_doc, dict):
        daily_loss = _safe_float(
            metrics_doc.get("daily_loss_rate")
            or metrics_doc.get("单日剔去冰损耗率")
            or metrics_doc.get("单日剔去冰损耗率(%)")
        )
        mtd_loss = _safe_float(
            metrics_doc.get("mtd_loss_rate")
            or metrics_doc.get("剔去冰MTD损耗率")
            or metrics_doc.get("剔去冰MTD损耗率(%)")
        )
        daily_stop = _safe_float(
            metrics_doc.get("daily_stopsale_rate")
            or metrics_doc.get("SKU停售率_单日")
            or metrics_doc.get("SKU停售率_单日(%)")
        )
        mtd_stop = _safe_float(
            metrics_doc.get("mtd_stopsale_rate")
            or metrics_doc.get("SKU停售率_MTD")
            or metrics_doc.get("SKU停售率_MTD(%)")
        )
        avg_cups = _safe_float(metrics_doc.get("daily_avg_cups") or metrics_doc.get("日均杯量"))

    # Parse attribution CSV or JSON
    attributions: list[dict] = []
    if isinstance(metrics_doc, dict) and isinstance(metrics_doc.get("attribution"), list):
        for row in metrics_doc["attribution"]:
            if not isinstance(row, dict):
                continue
            name = str(row.get("item_name") or row.get("物料名称") or row.get("name") or "").strip()
            if not name:
                continue
            attributions.append(
                {
                    "gs_code": str(row.get("gs_code") or row.get("物料编码") or "").strip(),
                    "item_name": name,
                    "category": str(row.get("category") or row.get("分类") or "").strip(),
                    "loss_qty": _safe_float(row.get("loss_qty") or row.get("损耗量") or 0) or 0.0,
                    "loss_rate": _safe_float(row.get("loss_rate") or row.get("损耗率")),
                    "reason": str(row.get("reason") or row.get("原因") or "").strip(),
                }
            )
    for csv_path in sorted(day_dir.glob("*.csv")):
        if csv_path.is_symlink():
            continue
        try:
            with csv_path.open("r", encoding="utf-8-sig", newline="") as f:
                reader = csv.DictReader(f)
                for row in reader:
                    name = str(row.get("物料名称") or row.get("品名") or row.get("item_name") or "").strip()
                    if not name:
                        continue
                    qty = _safe_float(row.get("损耗量") or row.get("差异量") or row.get("loss_qty"))
                    rate_v = _safe_float(row.get("损耗率") or row.get("loss_rate"))
                    attributions.append(
                        {
                            "gs_code": str(row.get("物料编码") or row.get("GS编码") or row.get("gs_code") or "").strip(),
                            "item_name": name,
                            "category": str(row.get("物料分类") or row.get("分类") or row.get("category") or "").strip(),
                            "loss_qty": qty or 0.0,
                            "loss_rate": rate_v,
                            "reason": str(row.get("损耗原因") or row.get("原因") or row.get("reason") or "").strip(),
                        }
                    )
        except OSError:
            continue

    # Parse StopSale slices A / B / C
    stopsale_events: list[dict] = []
    seen_stop: set[tuple[str, str]] = set()
    for slice_doc in (a_doc, b_doc, c_doc):
        if isinstance(slice_doc, dict):
            if daily_stop is None:
                daily_stop = _safe_float(slice_doc.get("daily_stopsale_rate") or slice_doc.get("skuStopSaleRate"))
            if mtd_stop is None:
                mtd_stop = _safe_float(slice_doc.get("mtd_stopsale_rate") or slice_doc.get("mtdSkuStopSaleRate"))
        for row in _extract_rows_from_json(slice_doc):
            item_name = str(
                row.get("item_name") or row.get("goodsName") or row.get("skuName") or row.get("商品名称") or row.get("名称") or ""
            ).strip()
            if not item_name:
                continue
            item_code = str(row.get("item_code") or row.get("goodsCode") or row.get("skuCode") or row.get("编码") or "").strip()
            key = (item_code, item_name)
            if key in seen_stop:
                continue
            seen_stop.add(key)
            stopsale_events.append(
                {
                    "item_code": item_code,
                    "item_name": item_name,
                    "reason": str(row.get("reason") or row.get("stopSaleReason") or row.get("停售原因") or "").strip(),
                    "duration_minutes": _safe_float(
                        row.get("duration_minutes") or row.get("durationMinutes") or row.get("停售时长") or 0
                    )
                    or 0.0,
                }
            )

    has_any_signal = any(
        v is not None for v in (daily_loss, mtd_loss, daily_stop, mtd_stop, avg_cups)
    ) or bool(attributions) or bool(stopsale_events) or any(d is not None for d in (a_doc, b_doc, c_doc, metrics_doc))

    if not has_any_signal:
        return {"status": "skipped", "date": target_date, "reason": "当日无有效损耗/停售数据，已安全跳过"}

    return {
        "status": "ok",
        "date": target_date,
        "daily_loss_rate": daily_loss,
        "mtd_loss_rate": mtd_loss,
        "daily_stopsale_rate": daily_stop,
        "mtd_stopsale_rate": mtd_stop,
        "daily_avg_cups": avg_cups,
        "attributions": attributions,
        "stopsale_events": stopsale_events,
    }


def _open_db(db_path: Path) -> sqlite3.Connection:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path), timeout=5.0)
    conn.execute("PRAGMA journal_mode = WAL;")
    conn.execute("PRAGMA foreign_keys = ON;")
    conn.execute("PRAGMA busy_timeout = 5000;")
    conn.executescript(SCHEMA_ENSURE_SQL)
    return conn


def sync_day_to_sqlite(db_path: Path, target_date: str, audit_root: Path | None = None) -> dict:
    ds = _valid_date(target_date)
    day_dir = _locate_day_audit_dir(audit_root, ds)
    parsed = parse_day_audit(day_dir, ds)
    now_iso = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    conn = _open_db(db_path)
    try:
        if parsed["status"] == "skipped":
            with conn:
                conn.execute(
                    """INSERT OR REPLACE INTO dashboard_manual_marks(business_date, module_key, mark_state, note, updated_at)
                       VALUES (?, 'loss_stopsale', 'ignored', ?, ?)""",
                    (ds, parsed["reason"], now_iso),
                )
            return {
                "date": ds,
                "status": "skipped",
                "reason": parsed["reason"],
            }

        with conn:
            conn.execute(
                """INSERT OR REPLACE INTO loss_stopsale_daily(
                     business_date, daily_loss_rate, mtd_loss_rate,
                     daily_stopsale_rate, mtd_stopsale_rate, daily_avg_cups, payload_json, updated_at
                   ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    ds,
                    parsed["daily_loss_rate"],
                    parsed["mtd_loss_rate"],
                    parsed["daily_stopsale_rate"],
                    parsed["mtd_stopsale_rate"],
                    parsed["daily_avg_cups"],
                    json.dumps(
                        {
                            "attribution_count": len(parsed["attributions"]),
                            "stopsale_count": len(parsed["stopsale_events"]),
                        },
                        ensure_ascii=False,
                    ),
                    now_iso,
                ),
            )
            for row in parsed["attributions"]:
                conn.execute(
                    """INSERT INTO loss_attribution(
                         business_date, gs_code, item_name, category, loss_qty, loss_rate, reason, updated_at
                       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                       ON CONFLICT(business_date, gs_code, item_name) DO UPDATE SET
                         category=excluded.category, loss_qty=excluded.loss_qty,
                         loss_rate=excluded.loss_rate, reason=excluded.reason, updated_at=excluded.updated_at""",
                    (
                        ds,
                        row["gs_code"],
                        row["item_name"],
                        row["category"],
                        row["loss_qty"],
                        row["loss_rate"],
                        row["reason"],
                        now_iso,
                    ),
                )
            for ev in parsed["stopsale_events"]:
                conn.execute(
                    """INSERT INTO stopsale_events(
                         business_date, item_code, item_name, reason, duration_minutes, updated_at
                       ) VALUES (?, ?, ?, ?, ?, ?)
                       ON CONFLICT(business_date, item_code, item_name) DO UPDATE SET
                         reason=excluded.reason, duration_minutes=excluded.duration_minutes, updated_at=excluded.updated_at""",
                    (
                        ds,
                        ev["item_code"],
                        ev["item_name"],
                        ev["reason"],
                        ev["duration_minutes"],
                        now_iso,
                    ),
                )
            conn.execute(
                "DELETE FROM dashboard_manual_marks WHERE business_date = ? AND module_key = 'loss_stopsale'",
                (ds,),
            )

        # Read-back verification
        rb_daily = conn.execute(
            "SELECT COUNT(*) FROM loss_stopsale_daily WHERE business_date = ?", (ds,)
        ).fetchone()[0]
        if rb_daily != 1:
            raise LossEngineError("SQLite 回读核验失败：未找到当日损耗汇总记录", code="READBACK_FAILED")
        rb_stop = conn.execute(
            "SELECT COUNT(*) FROM stopsale_events WHERE business_date = ?", (ds,)
        ).fetchone()[0]
        rb_attr = conn.execute(
            "SELECT COUNT(*) FROM loss_attribution WHERE business_date = ?", (ds,)
        ).fetchone()[0]
        return {
            "date": ds,
            "status": "succeeded",
            "dailyLossRate": parsed["daily_loss_rate"],
            "mtdLossRate": parsed["mtd_loss_rate"],
            "dailyStopsaleRate": parsed["daily_stopsale_rate"],
            "mtdStopsaleRate": parsed["mtd_stopsale_rate"],
            "stopsaleEvents": rb_stop,
            "attributionRows": rb_attr,
        }
    finally:
        conn.close()


def sync_range_to_sqlite(db_path: Path, dates: list[str], audit_root: Path | None = None) -> dict:
    clean_dates = sorted({_valid_date(d) for d in dates})
    if not clean_dates:
        raise LossEngineError("请至少指定 1 个同步日期", code="EMPTY_DATES")
    if len(clean_dates) > 31:
        raise LossEngineError("单次区间补齐最多支持 31 天", code="RANGE_TOO_LARGE")

    results: list[dict] = []
    succeeded = 0
    skipped = 0
    failed = 0
    for ds in clean_dates:
        try:
            out = sync_day_to_sqlite(db_path, ds, audit_root=audit_root)
            results.append(out)
            if out["status"] == "succeeded":
                succeeded += 1
            else:
                skipped += 1
        except LossEngineError as exc:
            failed += 1
            results.append({"date": ds, "status": "failed", "reason": exc.message})
        except Exception as exc:
            failed += 1
            results.append({"date": ds, "status": "failed", "reason": type(exc).__name__})

    return {
        "total": len(clean_dates),
        "succeeded": succeeded,
        "skipped": skipped,
        "failed": failed,
        "results": results,
    }


def main(argv: list[str] | None = None) -> int:
    _ensure_utf8_stdio()
    parser = argparse.ArgumentParser(description="Luck Hermes Built-in Loss & StopSale SQLite Engine")
    parser.add_argument("--action", required=True, choices=("sync-day", "sync-range"))
    parser.add_argument("--local-db", required=True, help="Target profile store.db path")
    parser.add_argument("--date", default="", help="Single business date YYYY-MM-DD")
    parser.add_argument("--dates", default="", help="Comma-separated YYYY-MM-DD list")
    parser.add_argument("--audit-dir", default="", help="Optional local verified Compass audit directory")
    args = parser.parse_args(argv)

    try:
        db_path = _safe_db_path(args.local_db)
        audit_root = Path(args.audit_dir.strip()) if args.audit_dir and args.audit_dir.strip() else None
        if args.action == "sync-day":
            target = args.date or (datetime.date.today() - datetime.timedelta(days=1)).isoformat()
            res = sync_day_to_sqlite(db_path, target, audit_root=audit_root)
            out = {
                "total": 1,
                "succeeded": 1 if res["status"] == "succeeded" else 0,
                "skipped": 1 if res["status"] == "skipped" else 0,
                "failed": 0,
                "results": [res],
            }
        else:
            raw_list = [x.strip() for x in str(args.dates or "").split(",") if x.strip()]
            out = sync_range_to_sqlite(db_path, raw_list, audit_root=audit_root)
        print(json.dumps({"ok": True, "data": out}, ensure_ascii=False))
        return 0
    except LossEngineError as exc:
        print(json.dumps({"ok": False, "code": exc.code, "error": exc.message}, ensure_ascii=False))
        return 1
    except Exception as exc:
        print(json.dumps({"ok": False, "code": "UNEXPECTED", "error": type(exc).__name__}, ensure_ascii=False))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
