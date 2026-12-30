"""Lightweight cloud spreadsheet lease mutex lock.

Uses a dedicated hidden tab ``_hermes_lock`` cell ``A1`` so business tabs
``01–05 / 99 / 97`` are never touched.

Safety guarantees:
- Read-before-acquire: rejects active locks held by another ``client_id`` with
  remaining retry seconds.
- Readback verification: confirms ``client_id`` ownership after writing.
- Expiry takeover: stale locks past ``ttl`` (default 180s) may be taken over.
- Owner-checked release: ``release()`` only clears the lock if still owned.
"""
from __future__ import annotations

import json
import math
import time
import uuid
from datetime import datetime, timedelta, timezone

LOCK_SHEET = "_hermes_lock"
DEFAULT_TTL_SECONDS = 180
LOCAL_TZ = timezone(timedelta(hours=8))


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


def _parse_lock(rows):
    if not rows or not isinstance(rows, list):
        return None
    row = rows[0] if isinstance(rows[0], (list, tuple)) else []
    raw = str(row[0]).strip() if row and row[0] is not None else ""
    if not raw:
        return None
    try:
        parsed = json.loads(raw)
        return parsed if isinstance(parsed, dict) and parsed.get("client_id") else None
    except ValueError:
        return None


def _write_a1(client, spreadsheet_id, sheet_id, text):
    client.batch_update(
        spreadsheet_id,
        [{
            "updateCells": {
                "range": {
                    "sheetId": sheet_id,
                    "startRowIndex": 0,
                    "endRowIndex": 1,
                    "startColumnIndex": 0,
                    "endColumnIndex": 1,
                },
                "rows": [{"values": [{"userEnteredValue": {"stringValue": text}} if text else {}]}],
                "fields": "userEnteredValue",
            }
        }],
    )


class SheetLeaseLock:
    def __init__(
        self,
        client,
        spreadsheet_id,
        profile_id="default",
        task="leap_inventory_apply",
        client_id=None,
        ttl=DEFAULT_TTL_SECONDS,
        now=None,
    ):
        self.client = client
        self.spreadsheet_id = spreadsheet_id
        self.profile_id = str(profile_id or "default")
        self.task = str(task or "leap_inventory_apply")
        self.client_id = str(client_id or uuid.uuid4().hex)
        self.ttl = max(30, int(ttl or DEFAULT_TTL_SECONDS))
        self.now = now or time.time
        self.sheet_id = None
        self.acquired = False

    def _ensure_lock_sheet(self, props=None):
        sheet_props = dict(props) if props else _sheet_props(self.client.info(self.spreadsheet_id))
        if LOCK_SHEET not in sheet_props:
            self.client.batch_update(
                self.spreadsheet_id,
                [{"addSheet": {"properties": {"title": LOCK_SHEET, "hidden": True}}}],
            )
            sheet_props = _sheet_props(self.client.info(self.spreadsheet_id))
        sid = sheet_props.get(LOCK_SHEET, {}).get("sheetId")
        if type(sid) is not int:
            if __package__:
                from .leap_inventory_engine import EngineError
            else:
                from leap_inventory_engine import EngineError
            raise EngineError("云表互斥锁页初始化失败")
        self.sheet_id = sid
        return sheet_props

    def acquire(self, props=None):
        if __package__:
            from .leap_inventory_engine import EngineError
        else:
            from leap_inventory_engine import EngineError
        sheet_props = self._ensure_lock_sheet(props)
        current = _parse_lock(self.client.read(self.spreadsheet_id, f"'{LOCK_SHEET}'!A1", "FORMATTED_VALUE"))
        ts = float(self.now())
        if current and current.get("client_id") != self.client_id:
            expire_ts = float(current.get("expire_ts") or 0)
            if ts < expire_ts:
                remaining = max(1, int(math.ceil(expire_ts - ts)))
                raise EngineError(f"云表正被其他终端写入中（预计 {remaining} 秒后可重试）")
        acquired_dt = datetime.fromtimestamp(ts, LOCAL_TZ).isoformat(timespec="seconds")
        expire_dt = datetime.fromtimestamp(ts + self.ttl, LOCAL_TZ).isoformat(timespec="seconds")
        payload = {
            "client_id": self.client_id,
            "profile_id": self.profile_id,
            "task": self.task,
            "acquired_at": acquired_dt,
            "expire_at": expire_dt,
            "acquired_ts": ts,
            "expire_ts": ts + self.ttl,
        }
        _write_a1(self.client, self.spreadsheet_id, self.sheet_id, json.dumps(payload, ensure_ascii=False))
        verified = _parse_lock(self.client.read(self.spreadsheet_id, f"'{LOCK_SHEET}'!A1", "FORMATTED_VALUE"))
        if not verified or verified.get("client_id") != self.client_id:
            raise EngineError("云表写入锁被其他终端抢占，请稍后重试")
        self.acquired = True
        return sheet_props

    def release(self):
        if not self.acquired or self.sheet_id is None:
            return
        try:
            current = _parse_lock(self.client.read(self.spreadsheet_id, f"'{LOCK_SHEET}'!A1", "FORMATTED_VALUE"))
            if current and current.get("client_id") == self.client_id:
                _write_a1(self.client, self.spreadsheet_id, self.sheet_id, "")
        except Exception:
            pass
        finally:
            self.acquired = False
