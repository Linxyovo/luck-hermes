#!/usr/bin/env python3
"""Pure Python stdlib engine for Luck Hermes Mini single-screen console.

Zero third-party dependencies (runs cleanly under ``python -I -B -X utf8``).
Never embeds private key paths, credentials, FC URLs, store names, or recipe
spreadsheet paths. All paths are passed at runtime by the Electron host.
"""
from __future__ import annotations

import argparse
import base64
import copy
import datetime
import email.utils
import hashlib
import hmac
import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path

CDK_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"  # Excludes 0/O/1/I/L
SHORT_CDK_RE = re.compile(r"^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{3}-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{3}$")
LEGACY_CDK_RE = re.compile(r"^LHM-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$")
DEVICE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")
SHA256_RE = re.compile(r"^[a-f0-9]{64}$")
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
VOICE_PACK_ID_RE = re.compile(r"^[a-z0-9_-]{2,24}$")
VOICE_ZIP_KEY_RE = re.compile(r"^voices/[a-z0-9_-]{2,24}\.zip$")

REQUIRED_VOICE_FILES = (
    "preview.mp3",
    "open_10m.mp3",
    "close_30m.mp3",
    "brew_jasmine_done.mp3",
    "brew_thai_done.mp3",
    "brew_custom_done.mp3",
    "exp_jasmine.mp3",
    "exp_thai.mp3",
    "exp_pearl.mp3",
    "exp_cassava.mp3",
    "exp_orange.mp3",
    "warn_generic.mp3",
    "exp_generic.mp3",
    "short_exp.mp3",
)
MAX_VOICE_ZIP_BYTES = 80 * 1024 * 1024
MAX_VOICE_MP3_BYTES = 15 * 1024 * 1024

TTL_HOURS_MAP = {
    "24h": 24,
    "24小时": 24,
    "7d": 24 * 7,
    "7天": 24 * 7,
    "never": None,
    "长期": None,
}

UI_CATEGORIES = ["本周上新", "拿铁", "美式", "冰茶", "冰奶", "抹茶", "冰沙"]
TARGET_SHEET_NAME = "03_当前在售速查表"

STATUS_MAP = {
    "即将上新": "new",
    "本周上新": "new",
    "上新": "new",
    "新品": "new",
    "自然消耗下市": "natural_delist",
    "自然消耗": "natural_delist",
    "一刀切下市": "hard_delist",
    "一刀切": "hard_delist",
    "正常在售": "normal",
    "在售": "normal",
}
ARCHIVED_STATUS_SET = frozenset({"已归档", "已下市", "archived", "retired"})
VALID_MINI_STATUSES = frozenset({"normal", "new", "natural_delist", "hard_delist"})

NO_TEMP_RE = re.compile(r"^(无|无热饮|无冰饮|仅冰|仅热|暂无|-|/|—)")
OPS_LEVELS = frozenset({"launch", "natural", "cutoff", "normal"})
PRESET_STATUSES = frozenset({"active", "cutoff"})
EXPIRY_CATEGORIES = frozenset({"solid", "tea"})

BJ_TZ = datetime.timezone(datetime.timedelta(hours=8))


class MiniError(Exception):
    """Structured safe-to-display error."""

    def __init__(self, message: str, code: str = "MINI_ERROR", extra: dict | None = None):
        super().__init__(message)
        self.message = message
        self.code = code
        self.extra = extra or {}


def _ensure_utf8_stdio() -> None:
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is None:
            continue
        try:
            reconfigure(encoding="utf-8", errors="replace")
        except (OSError, ValueError):
            pass


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_hex(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def normalize_cdk(cdk: str) -> str:
    return re.sub(r"\s+", "", str(cdk or "")).upper()


def generate_short_cdk() -> str:
    """Generate 6-char short CDK formatted as XXX-XXX (unambiguous alphabet)."""
    chars = "".join(secrets.choice(CDK_ALPHABET) for _ in range(6))
    return f"{chars[0:3]}-{chars[3:6]}"


def is_valid_cdk_format(cdk: str) -> bool:
    norm = normalize_cdk(cdk)
    return bool(SHORT_CDK_RE.fullmatch(norm) or LEGACY_CDK_RE.fullmatch(norm))


def mask_cdk(cdk: str) -> str:
    norm = normalize_cdk(cdk)
    if SHORT_CDK_RE.fullmatch(norm):
        return f"{norm[0:3]}-***"
    parts = norm.split("-")
    if len(parts) == 4:
        return f"{parts[0]}-{parts[1]}-****-{parts[3]}"
    if len(norm) >= 8:
        return f"{norm[:4]}****{norm[-4:]}"
    return "***-***"


def utc_now_iso(now_dt: datetime.datetime | None = None) -> str:
    dt = now_dt or datetime.datetime.now(datetime.timezone.utc)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=datetime.timezone.utc)
    return dt.astimezone(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def beijing_now_iso(now_dt: datetime.datetime | None = None) -> str:
    dt = now_dt or datetime.datetime.now(BJ_TZ)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=BJ_TZ)
    return dt.astimezone(BJ_TZ).isoformat(timespec="seconds")


def sanitize_message(text: str, limit: int = 320) -> str:
    s = str(text or "")
    s = re.sub(r"https?://[^\s\"'<>]+", "[url]", s, flags=re.IGNORECASE)
    s = re.sub(r"[A-Za-z]:\\[^\s\"'<>|]+", "[path]", s)
    s = re.sub(r"/(?:Users|home|tmp|var|etc)/[^\s\"'<>]+", "[path]", s)
    s = re.sub(r"\b(?:LTAI[A-Za-z0-9]{12,}|[A-Za-z0-9_-]{32,})\b", "[redacted]", s)
    s = re.sub(r"\s+", " ", s).strip()
    return s[:limit] + ("..." if len(s) > limit else "")


def atomic_write_json(path: str | Path, payload) -> None:
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    serialized = json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
    fd, tmp_path = tempfile.mkstemp(prefix=".mini_", suffix=".tmp", dir=str(target.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
            f.write(serialized)
        os.replace(tmp_path, str(target))
    except Exception:
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass
        raise


# ---------------------------------------------------------------------------
# Pure-stdlib Aliyun OSS V1 Client & Key Resolution
# ---------------------------------------------------------------------------

def normalize_endpoint(endpoint: str, bucket: str) -> str:
    ep = (endpoint or "").strip()
    ep = re.sub(r"^https?://", "", ep, flags=re.IGNORECASE).rstrip("/")
    prefix = bucket.strip() + "."
    if bucket and ep.lower().startswith(prefix.lower()):
        ep = ep[len(prefix):]
    return ep


def build_canonicalized_oss_headers(extra_headers: dict | None = None) -> str:
    if not extra_headers:
        return ""
    grouped: dict[str, list[str]] = {}
    for k, v in extra_headers.items():
        if k is None or v is None:
            continue
        lk = str(k).strip().lower()
        if not lk.startswith("x-oss-"):
            continue
        grouped.setdefault(lk, []).append(str(v).strip())
    if not grouped:
        return ""
    return "".join(f"{k}:{','.join(grouped[k])}\n" for k in sorted(grouped.keys()))


class OssClient:
    """Minimal Aliyun OSS V1 HMAC-SHA1 client over HTTPS (stdlib only)."""

    def __init__(self, bucket: str, endpoint: str, ak: str, sk: str, timeout: int = 30):
        self.bucket = bucket.strip()
        self.endpoint = normalize_endpoint(endpoint, self.bucket)
        self.ak = ak.strip()
        self.sk = sk.strip()
        self.timeout = timeout
        if not all([self.bucket, self.endpoint, self.ak, self.sk]):
            raise MiniError("OSS 密钥配置不完整", code="KEYS_INCOMPLETE")

    def _sign(
        self,
        method: str,
        content_md5: str,
        content_type: str,
        date_str: str,
        key: str,
        extra_headers: dict | None = None,
    ) -> str:
        clean_key = key.lstrip("/")
        canonical_headers = build_canonicalized_oss_headers(extra_headers)
        canonical_resource = f"/{self.bucket}/{clean_key}"
        string_to_sign = (
            f"{method}\n{content_md5}\n{content_type}\n{date_str}\n{canonical_headers}{canonical_resource}"
        )
        sig = hmac.new(self.sk.encode("utf-8"), string_to_sign.encode("utf-8"), hashlib.sha1).digest()
        return "OSS " + self.ak + ":" + base64.b64encode(sig).decode("ascii")

    def _url(self, key: str, query_params: dict | None = None) -> str:
        clean_key = key.lstrip("/")
        quoted = urllib.parse.quote(clean_key, safe="/-_.~")
        base = f"https://{self.bucket}.{self.endpoint}/{quoted}"
        if query_params:
            qs = urllib.parse.urlencode(query_params, quote_via=urllib.parse.quote)
            return f"{base}?{qs}"
        return base

    def _request(
        self,
        method: str,
        key: str,
        data: bytes | None = None,
        content_type: str = "",
        extra_headers: dict | None = None,
        query_params: dict | None = None,
    ):
        date_str = email.utils.formatdate(usegmt=True)
        content_md5 = ""
        headers = {"Date": date_str}
        if data is not None:
            content_md5 = base64.b64encode(hashlib.md5(data).digest()).decode("ascii")
            headers["Content-MD5"] = content_md5
            if content_type:
                headers["Content-Type"] = content_type
        if extra_headers:
            for k, v in extra_headers.items():
                if k is not None and v is not None:
                    headers[str(k)] = str(v)
        headers["Authorization"] = self._sign(
            method, content_md5, content_type, date_str, key, extra_headers=extra_headers
        )
        req = urllib.request.Request(
            self._url(key, query_params=query_params), data=data, headers=headers, method=method
        )
        with urllib.request.urlopen(req, timeout=self.timeout) as resp:
            return resp.status, resp.read(), dict(resp.headers)

    def get_object(self, key: str):
        try:
            _, body, headers = self._request("GET", key)
            return body, headers
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return None, {}
            raise

    def put_object(
        self,
        key: str,
        data: bytes,
        content_type: str = "application/octet-stream",
        extra_headers: dict | None = None,
    ) -> dict:
        status, _, headers = self._request(
            "PUT", key, data=data, content_type=content_type, extra_headers=extra_headers
        )
        return {
            "status": status,
            "key": key.lstrip("/"),
            "size": len(data),
            "sha256": sha256_bytes(data),
            "etag": headers.get("ETag", "").strip('"'),
        }

    def delete_object(self, key: str) -> bool:
        try:
            self._request("DELETE", key)
            return True
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return False
            raise

    def list_objects_page(self, prefix: str = "", marker: str = "", max_keys: int = 1000):
        params = {"prefix": prefix, "max-keys": str(max_keys)}
        if marker:
            params["marker"] = marker
        status, body, _ = self._request("GET", "", query_params=params)
        root = ET.fromstring(body)

        def _strip_ns(tag: str) -> str:
            return tag.rsplit("}", 1)[-1] if "}" in tag else tag

        keys: list[str] = []
        is_truncated = False
        next_marker = ""
        for child in root:
            name = _strip_ns(child.tag)
            if name == "Contents":
                for sub in child:
                    if _strip_ns(sub.tag) == "Key" and sub.text:
                        keys.append(sub.text)
            elif name == "IsTruncated" and child.text:
                is_truncated = child.text.strip().lower() == "true"
            elif name == "NextMarker" and child.text:
                next_marker = child.text.strip()
        if is_truncated and not next_marker and keys:
            next_marker = keys[-1]
        return status, keys, is_truncated, next_marker

    def list_objects(self, prefix: str = "", max_keys: int = 1000) -> list[str]:
        all_keys: list[str] = []
        marker = ""
        while True:
            _, keys, is_truncated, next_marker = self.list_objects_page(
                prefix=prefix, marker=marker, max_keys=max_keys
            )
            all_keys.extend(keys)
            if not is_truncated or not next_marker:
                break
            marker = next_marker
        return all_keys

    def get_json(self, key: str):
        body, _ = self.get_object(key)
        if body is None:
            return None
        return json.loads(body.decode("utf-8"))

    def put_json(self, key: str, obj, compact: bool = True, extra_headers: dict | None = None) -> dict:
        if compact:
            raw = json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        else:
            raw = json.dumps(obj, ensure_ascii=False, indent=2).encode("utf-8")
        return self.put_object(
            key, raw, content_type="application/json; charset=utf-8", extra_headers=extra_headers
        )


def _resolve_key_file(keys_dir: str, filename: str) -> Path:
    if not keys_dir or not str(keys_dir).strip():
        raise MiniError("尚未配置单屏机密钥目录，请先在系统设置中配置", code="KEYS_UNCONFIGURED")
    base = Path(str(keys_dir).strip())
    if base.is_symlink() or not base.is_dir():
        raise MiniError("密钥目录不存在或不可用，请检查系统设置", code="KEYS_MISSING")
    target = base / filename
    if target.is_symlink() or not target.is_file():
        raise MiniError(f"密钥目录中未找到 {filename}", code="KEYS_MISSING")
    return target


def parse_oss_keys_raw(keys_file: Path) -> tuple[dict[str, str], list[tuple[str, str]]]:
    lines = [
        ln.strip()
        for ln in keys_file.read_text(encoding="utf-8-sig").splitlines()
        if ln.strip() and not ln.strip().startswith("#")
    ]
    result: dict[str, str] = {}
    unlabeled_pairs: list[tuple[str, str]] = []
    key_map = {
        "OSS_BUCKET": "OSS_BUCKET",
        "BUCKET": "OSS_BUCKET",
        "OSS_ENDPOINT": "OSS_ENDPOINT",
        "ENDPOINT": "OSS_ENDPOINT",
        "OSS_READER_AK": "OSS_READER_AK",
        "READER_AK": "OSS_READER_AK",
        "OSS_READER_SK": "OSS_READER_SK",
        "READER_SK": "OSS_READER_SK",
        "OSS_UPLOADER_AK": "OSS_UPLOADER_AK",
        "UPLOADER_AK": "OSS_UPLOADER_AK",
        "OSS_UPLOADER_SK": "OSS_UPLOADER_SK",
        "UPLOADER_SK": "OSS_UPLOADER_SK",
    }
    for ln in lines:
        matched = False
        for sep in ("=", "：", ":"):
            if sep in ln:
                left, right = ln.split(sep, 1)
                norm = re.sub(r"[^A-Za-z0-9_]", "_", left.strip()).upper().strip("_")
                val = right.strip().strip('"').strip("'")
                if norm in key_map and val:
                    result[key_map[norm]] = val
                    matched = True
                    break
        if matched:
            continue
        if "/" in ln and len(ln.split("/")) == 2:
            a, b = [x.strip() for x in ln.split("/", 1)]
            if len(a) >= 16 and len(b) >= 20:
                unlabeled_pairs.append((a, b))
                continue
        if "aliyuncs.com" in ln.lower():
            result.setdefault("OSS_ENDPOINT", ln)
            continue
        if "OSS_BUCKET" not in result and re.match(r"^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$", ln):
            result["OSS_BUCKET"] = ln
    if "OSS_BUCKET" in result and "OSS_ENDPOINT" in result:
        result["OSS_ENDPOINT"] = normalize_endpoint(result["OSS_ENDPOINT"], result["OSS_BUCKET"])
    return result, unlabeled_pairs


def _probe_key_pair_readonly_first(bucket: str, endpoint: str, pairs: list[tuple[str, str]]) -> tuple[tuple[str, str], tuple[str, str]]:
    """Distinguish uploader vs reader strictly via read-only ListObjects on admin/."""
    list_ok = []
    list_denied = []
    for ak, sk in pairs:
        try:
            c = OssClient(bucket, endpoint, ak, sk, timeout=15)
            st, _, _, _ = c.list_objects_page("admin/", max_keys=1)
            if st == 200:
                list_ok.append((ak, sk))
        except urllib.error.HTTPError as e:
            if e.code == 403:
                list_denied.append((ak, sk))
        except Exception:
            pass
    if len(list_ok) == 1 and len(list_denied) == 1:
        return list_ok[0], list_denied[0]
    raise MiniError("无法区分 OSS Uploader 与 Reader 凭证，请在 oss-keys.txt 中使用显式键名", code="KEYS_AMBIGUOUS")


def load_oss_keys(keys_dir: str, probe_roles: bool = True) -> dict[str, str]:
    keys_file = _resolve_key_file(keys_dir, "oss-keys.txt")
    result, unlabeled_pairs = parse_oss_keys_raw(keys_file)
    need_pairs = not all(
        k in result for k in ("OSS_READER_AK", "OSS_READER_SK", "OSS_UPLOADER_AK", "OSS_UPLOADER_SK")
    )
    if need_pairs and len(unlabeled_pairs) == 2 and result.get("OSS_BUCKET") and result.get("OSS_ENDPOINT"):
        if not probe_roles:
            raise MiniError("未标注角色的 AK/SK 需要角色探测", code="KEYS_AMBIGUOUS")
        uploader_pair, reader_pair = _probe_key_pair_readonly_first(
            result["OSS_BUCKET"], result["OSS_ENDPOINT"], unlabeled_pairs
        )
        result["OSS_UPLOADER_AK"], result["OSS_UPLOADER_SK"] = uploader_pair
        result["OSS_READER_AK"], result["OSS_READER_SK"] = reader_pair

    required = (
        "OSS_BUCKET",
        "OSS_ENDPOINT",
        "OSS_READER_AK",
        "OSS_READER_SK",
        "OSS_UPLOADER_AK",
        "OSS_UPLOADER_SK",
    )
    missing = [k for k in required if not result.get(k)]
    if missing:
        raise MiniError(f"oss-keys.txt 缺少必要字段：{', '.join(missing)}", code="KEYS_INCOMPLETE")
    return {k: result[k] for k in required}


def load_fc_url(keys_dir: str) -> str:
    fc_file = _resolve_key_file(keys_dir, "fc-config.txt")
    lines = [
        ln.strip()
        for ln in fc_file.read_text(encoding="utf-8-sig").splitlines()
        if ln.strip() and not ln.strip().startswith("#")
    ]
    for ln in lines:
        for sep in ("=", "：", ":"):
            if sep in ln and not ln.lower().startswith(("http://", "https://")):
                left, right = ln.split(sep, 1)
                norm = re.sub(r"[^A-Za-z0-9_]", "_", left.strip()).upper().strip("_")
                val = right.strip().strip('"').strip("'")
                if norm in ("FC_URL", "URL", "FC_ENDPOINT", "AUTH_URL") and val.lower().startswith(
                    ("http://", "https://")
                ):
                    return val.rstrip("/")
        if ln.lower().startswith(("http://", "https://")):
            return ln.rstrip("/")
    raise MiniError("fc-config.txt 中未找到有效的 FC_URL", code="FC_CONFIG_INVALID")


def check_fc_health(keys_dir: str = "", fc_url: str | None = None, timeout: int = 10) -> dict:
    base = (fc_url or load_fc_url(keys_dir)).rstrip("/")
    url = f"{base}/health"
    t0 = time.monotonic()
    req = urllib.request.Request(url, method="GET", headers={"Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            status = resp.status
            body = resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as e:
        return {
            "ok": False,
            "http_status": e.code,
            "configured": False,
            "service": "",
            "latency_ms": int((time.monotonic() - t0) * 1000),
            "error": f"HTTP {e.code}",
        }
    except Exception as exc:
        return {
            "ok": False,
            "http_status": 0,
            "configured": False,
            "service": "",
            "latency_ms": int((time.monotonic() - t0) * 1000),
            "error": sanitize_message(str(exc) or type(exc).__name__),
        }
    latency_ms = int((time.monotonic() - t0) * 1000)
    try:
        data = json.loads(body)
    except Exception:
        return {
            "ok": False,
            "http_status": status,
            "configured": False,
            "service": "",
            "latency_ms": latency_ms,
            "error": "云函数响应非合法 JSON",
        }
    return {
        "ok": bool(data.get("ok")) and status == 200,
        "http_status": status,
        "configured": bool(data.get("configured")),
        "service": str(data.get("service") or ""),
        "latency_ms": latency_ms,
        "error": "" if data.get("ok") else str(data.get("code") or "UNHEALTHY"),
    }


# ---------------------------------------------------------------------------
# License & Device Management (XXX-XXX + Legacy LHM- + Fail-Closed Delete)
# ---------------------------------------------------------------------------

def _public_device(doc: dict) -> dict:
    """Strip sensitive token_hash before returning device record across IPC."""
    cleaned = {k: v for k, v in doc.items() if k != "token_hash"}
    return cleaned


def _validate_device_id(device_id: str) -> str:
    clean = str(device_id or "").strip()
    if not DEVICE_ID_RE.fullmatch(clean):
        raise MiniError("设备 ID 格式非法", code="INVALID_DEVICE_ID")
    return clean


def _validate_cdk_hash(cdk_hash: str) -> str:
    clean = str(cdk_hash or "").strip().lower()
    if not SHA256_RE.fullmatch(clean):
        raise MiniError("CDK 哈希格式非法", code="INVALID_CDK_HASH")
    return clean


class MiniLicenseService:
    def __init__(self, keys_dir: str = "", uploader=None, reader=None):
        self.keys_dir = keys_dir
        self._uploader = uploader
        self._reader = reader

    def _ensure_clients(self) -> tuple[OssClient, OssClient]:
        if self._uploader is not None and self._reader is not None:
            return self._uploader, self._reader
        cfg = load_oss_keys(self.keys_dir)
        if self._uploader is None:
            self._uploader = OssClient(
                cfg["OSS_BUCKET"], cfg["OSS_ENDPOINT"], cfg["OSS_UPLOADER_AK"], cfg["OSS_UPLOADER_SK"]
            )
        if self._reader is None:
            self._reader = OssClient(
                cfg["OSS_BUCKET"], cfg["OSS_ENDPOINT"], cfg["OSS_READER_AK"], cfg["OSS_READER_SK"]
            )
        return self._uploader, self._reader

    def _get_uploader(self):
        if self._uploader is not None:
            return self._uploader
        up, _ = self._ensure_clients()
        return up

    def list_licenses(self) -> dict:
        up = self._get_uploader()
        devices = []
        for k in up.list_objects("admin/devices/"):
            if not k.endswith(".json"):
                continue
            doc = up.get_json(k)
            if isinstance(doc, dict):
                devices.append(_public_device(doc))
        devices.sort(key=lambda d: str(d.get("last_seen_at") or d.get("activated_at") or ""), reverse=True)

        codes = []
        for k in up.list_objects("admin/codes/"):
            if not k.endswith(".json"):
                continue
            doc = up.get_json(k)
            if isinstance(doc, dict):
                codes.append(doc)
        codes.sort(key=lambda c: str(c.get("created_at") or ""), reverse=True)
        return {"devices": devices, "codes": codes}

    def generate_cdk(
        self,
        cdk_type: str = "single",
        ttl: str = "7d",
        note: str = "",
        now_dt: datetime.datetime | None = None,
    ) -> dict:
        if cdk_type not in ("single", "admin_multi"):
            raise MiniError(f"不支持的授权码类型：{cdk_type}", code="INVALID_CDK_TYPE")
        if ttl not in TTL_HOURS_MAP:
            raise MiniError(f"不支持的有效期选项：{ttl}", code="INVALID_TTL")

        now = now_dt or datetime.datetime.now(datetime.timezone.utc)
        if now.tzinfo is None:
            now = now.replace(tzinfo=datetime.timezone.utc)
        created_at = utc_now_iso(now)
        hours = TTL_HOURS_MAP[ttl]
        expires_at = None if hours is None else utc_now_iso(now + datetime.timedelta(hours=hours))

        up = self._get_uploader()
        # Retry up to 5 times in the negligible event of a 6-char short-code collision
        for _ in range(5):
            cdk = generate_short_cdk()
            cdk_hash = sha256_hex(normalize_cdk(cdk))
            doc = {
                "cdk_hash": cdk_hash,
                "cdk": cdk,
                "cdk_display": mask_cdk(cdk),
                "type": cdk_type,
                "status": "unused",
                "note": str(note or "").strip()[:80],
                "created_at": created_at,
                "expires_at": expires_at,
                "consumed_by_device": None,
                "consumed_at": None,
            }
            try:
                up.put_json(
                    f"admin/codes/{cdk_hash}.json",
                    doc,
                    compact=False,
                    extra_headers={"x-oss-forbid-overwrite": "true"},
                )
                return doc
            except urllib.error.HTTPError as e:
                if e.code == 409:
                    continue
                raise
        raise MiniError("短码生成冲突重试超限，请重试", code="CDK_COLLISION")

    def revoke_code(self, cdk_hash: str) -> dict:
        clean_hash = _validate_cdk_hash(cdk_hash)
        key = f"admin/codes/{clean_hash}.json"
        up = self._get_uploader()
        doc = up.get_json(key)
        if not isinstance(doc, dict):
            raise MiniError("未找到对应授权码记录", code="CODE_NOT_FOUND")
        if doc.get("type") == "single" and doc.get("status") == "consumed":
            raise MiniError("该一次性门店码已被使用并自动作废，请直接下线对应设备", code="CODE_CONSUMED")
        if doc.get("status") == "revoked":
            return doc
        updated = dict(doc)
        updated["status"] = "revoked"
        up.put_json(key, updated, compact=False)
        return updated

    def revoke_device(self, device_id: str, now_dt: datetime.datetime | None = None) -> dict:
        clean_id = _validate_device_id(device_id)
        key = f"admin/devices/{clean_id}.json"
        up = self._get_uploader()
        doc = up.get_json(key)
        if not isinstance(doc, dict):
            raise MiniError("未找到设备记录", code="DEVICE_NOT_FOUND")
        updated = dict(doc)
        updated["status"] = "revoked"
        updated["revoked_at"] = utc_now_iso(now_dt)
        up.put_json(key, updated, compact=False)
        return _public_device(updated)

    def restore_device(self, device_id: str) -> dict:
        clean_id = _validate_device_id(device_id)
        key = f"admin/devices/{clean_id}.json"
        up = self._get_uploader()
        doc = up.get_json(key)
        if not isinstance(doc, dict):
            raise MiniError("未找到设备记录", code="DEVICE_NOT_FOUND")
        updated = dict(doc)
        updated["status"] = "active"
        updated["revoked_at"] = None
        up.put_json(key, updated, compact=False)
        return _public_device(updated)

    def rename_device(self, device_id: str, new_store_name: object) -> dict:
        clean_id = _validate_device_id(device_id)
        if not isinstance(new_store_name, str):
            raise MiniError("门店名称须为文本（1–40 字）", code="INVALID_STORE_NAME")
        if any(ord(ch) < 32 or ord(ch) == 127 for ch in new_store_name):
            raise MiniError("门店名称包含非法控制字符", code="INVALID_STORE_NAME")
        clean_name = new_store_name.strip()
        if not (1 <= len(clean_name) <= 40):
            raise MiniError("门店名称长度须在 1–40 字之间", code="INVALID_STORE_NAME")
        key = f"admin/devices/{clean_id}.json"
        up = self._get_uploader()
        doc = up.get_json(key)
        if not isinstance(doc, dict):
            raise MiniError("未找到设备记录", code="DEVICE_NOT_FOUND")
        updated = dict(doc)
        updated["store_name"] = clean_name
        up.put_json(key, updated, compact=False)
        return _public_device(updated)

    def delete_devices(self, device_ids: list[str]) -> dict:
        """Fail-Closed batch delete: live OSS read-back MUST confirm ALL targets are revoked."""
        if not isinstance(device_ids, list) or not device_ids:
            raise MiniError("请先勾选要删除的已下线设备", code="EMPTY_SELECTION")
        deduped: list[str] = []
        for raw_id in device_ids:
            clean_id = _validate_device_id(raw_id)
            if clean_id not in deduped:
                deduped.append(clean_id)

        up = self._get_uploader()
        missing: list[str] = []
        unrevoked_stores: list[str] = []

        # Phase 1: strict live read-back verification across the entire batch (zero deletes yet)
        for did in deduped:
            doc = up.get_json(f"admin/devices/{did}.json")
            if not isinstance(doc, dict):
                missing.append(did)
                continue
            if doc.get("status") != "revoked":
                label = str(doc.get("store_name") or "").strip() or did
                unrevoked_stores.append(label)

        if unrevoked_stores:
            raise MiniError(
                f"勾选的门店中包含未下线设备（{'、'.join(unrevoked_stores)}），必须先执行下线后再删除，本次未删除任何设备",
                code="DELETE_BLOCKED_UNREVOKED",
                extra={"unrevoked_stores": unrevoked_stores},
            )
        if missing:
            raise MiniError(
                f"部分设备记录在云端已不存在（{len(missing)} 台），已中止整批删除，请刷新列表后重试",
                code="DELETE_BLOCKED_MISSING",
                extra={"missing_device_ids": missing},
            )

        # Phase 2: delete every verified revoked device record
        deleted: list[str] = []
        for did in deduped:
            up.delete_object(f"admin/devices/{did}.json")
            deleted.append(did)
        return {"deleted": deleted, "count": len(deleted)}


# ---------------------------------------------------------------------------
# Pure-stdlib Read-Only .xlsx Parser + Non-Destructive Recipe Overlay
# ---------------------------------------------------------------------------

def infer_family_from_name(name: str) -> str:
    if any(k in name for k in ("抹茶",)):
        return "抹茶"
    if any(k in name for k in ("瑞纳冰", "冰沙", "沙冰")):
        return "冰沙"
    if any(k in name for k in ("美式", "耶加", "冷萃", "澳瑞白", "黑咖")):
        return "美式"
    if any(k in name for k in ("轻乳茶", "果茶", "冰茶", "柠茶", "茶", "茉莉", "乌龙", "红茶")) and "拿铁" not in name:
        return "冰茶"
    if any(k in name for k in ("拿铁", "欧蕾", "摩卡", "卡布", "玛奇朵", "生椰", "厚乳", "丝绒")):
        return "拿铁"
    return "冰奶"


def map_categories(raw_cat: str, name: str, status: str) -> list[str]:
    raw = (raw_cat or "").strip()
    cats: list[str] = []
    if status == "new" or raw == "新品":
        cats.append("本周上新")
    if raw in ("拿铁", "美式", "冰茶", "冰奶", "抹茶", "冰沙"):
        primary = raw
    elif raw == "奶咖":
        primary = "拿铁"
    elif raw == "耶加":
        primary = "拿铁" if "拿铁" in name else "美式"
    elif raw == "无咖啡":
        if "抹茶" in name:
            primary = "抹茶"
        elif "茶" in name:
            primary = "冰茶"
        elif "冰沙" in name or "瑞纳冰" in name:
            primary = "冰沙"
        else:
            primary = "冰奶"
    else:
        primary = infer_family_from_name(name)
    if primary not in cats:
        cats.append(primary)
    return cats


def parse_recipe_lines(raw_text) -> list[str] | None:
    if raw_text is None:
        return None
    if isinstance(raw_text, list):
        parts = [str(p or "").strip() for p in raw_text if str(p or "").strip()]
        return parts if parts else None
    s = str(raw_text).strip()
    if not s or NO_TEMP_RE.match(s):
        return None
    parts = [p.strip() for p in re.split(r"[\r\n]+|｜", s) if p.strip()]
    return parts if parts else None


def _col_ref_to_index(cell_ref: str) -> int | None:
    m = re.match(r"^([A-Za-z]+)", str(cell_ref or ""))
    if not m:
        return None
    idx = 0
    for ch in m.group(1).upper():
        idx = idx * 26 + (ord(ch) - ord("A") + 1)
    return idx - 1


def _strip_xml_ns(tag: str) -> str:
    return tag.rsplit("}", 1)[-1] if "}" in tag else tag


def _read_xlsx_sheet_rows(xlsx_path: str, sheet_name: str = TARGET_SHEET_NAME) -> list[list[str]]:
    """Read rows from a named sheet in an .xlsx archive using only stdlib zipfile + ElementTree."""
    p = Path(str(xlsx_path or "").strip())
    if not str(p) or p.is_symlink() or not p.is_file():
        raise MiniError("未找到在售配方表 (.xlsx)，请在系统设置中配置有效路径", code="XLSX_MISSING")
    if p.suffix.lower() != ".xlsx":
        raise MiniError("在售配方表仅支持 .xlsx 文件", code="XLSX_INVALID")

    try:
        with zipfile.ZipFile(str(p), "r") as zf:
            names = set(zf.namelist())
            if "xl/workbook.xml" not in names:
                raise MiniError("Excel 文件缺少 workbook.xml，格式无效", code="XLSX_INVALID")

            wb_root = ET.fromstring(zf.read("xl/workbook.xml"))
            rels_map: dict[str, str] = {}
            if "xl/_rels/workbook.xml.rels" in names:
                rels_root = ET.fromstring(zf.read("xl/_rels/workbook.xml.rels"))
                for rel in rels_root:
                    if _strip_xml_ns(rel.tag) == "Relationship":
                        rid = rel.attrib.get("Id", "")
                        target = rel.attrib.get("Target", "")
                        if rid and target:
                            rels_map[rid] = target

            available: list[str] = []
            sheet_target = ""
            for elem in wb_root.iter():
                if _strip_xml_ns(elem.tag) != "sheet":
                    continue
                sname = elem.attrib.get("name", "")
                if sname:
                    available.append(sname)
                if sname == sheet_name:
                    rid = ""
                    for attr_k, attr_v in elem.attrib.items():
                        if _strip_xml_ns(attr_k) == "id":
                            rid = attr_v
                            break
                    sheet_target = rels_map.get(rid, "")
                    break

            if not sheet_target:
                raise MiniError(
                    f"配方表中未找到工作表「{sheet_name}」（现有：{', '.join(available[:6])}）",
                    code="XLSX_SHEET_MISSING",
                )

            norm_target = sheet_target.lstrip("/")
            if not norm_target.startswith("xl/"):
                norm_target = "xl/" + norm_target
            if norm_target not in names:
                raise MiniError("配方表工作表数据缺失", code="XLSX_INVALID")

            shared_strings: list[str] = []
            if "xl/sharedStrings.xml" in names:
                ss_root = ET.fromstring(zf.read("xl/sharedStrings.xml"))
                for si in ss_root:
                    if _strip_xml_ns(si.tag) != "si":
                        continue
                    chunks = [t.text or "" for t in si.iter() if _strip_xml_ns(t.tag) == "t"]
                    shared_strings.append("".join(chunks))

            ws_root = ET.fromstring(zf.read(norm_target))
            rows: list[list[str]] = []
            for row_el in ws_root.iter():
                if _strip_xml_ns(row_el.tag) != "row":
                    continue
                row_vals: dict[int, str] = {}
                seq_col = 0
                for cell_el in row_el:
                    if _strip_xml_ns(cell_el.tag) != "c":
                        continue
                    col_idx = _col_ref_to_index(cell_el.attrib.get("r", ""))
                    if col_idx is None:
                        col_idx = seq_col
                    seq_col = col_idx + 1
                    ctype = cell_el.attrib.get("t", "")
                    val = ""
                    if ctype == "s":
                        v_el = next((c for c in cell_el if _strip_xml_ns(c.tag) == "v"), None)
                        if v_el is not None and v_el.text is not None:
                            try:
                                idx = int(v_el.text.strip())
                                if 0 <= idx < len(shared_strings):
                                    val = shared_strings[idx]
                            except ValueError:
                                val = ""
                    elif ctype == "inlineStr":
                        is_el = next((c for c in cell_el if _strip_xml_ns(c.tag) == "is"), None)
                        if is_el is not None:
                            val = "".join(t.text or "" for t in is_el.iter() if _strip_xml_ns(t.tag) == "t")
                    elif ctype == "b":
                        v_el = next((c for c in cell_el if _strip_xml_ns(c.tag) == "v"), None)
                        val = "TRUE" if (v_el is not None and (v_el.text or "").strip() == "1") else "FALSE"
                    else:
                        v_el = next((c for c in cell_el if _strip_xml_ns(c.tag) == "v"), None)
                        if v_el is not None and v_el.text is not None:
                            val = v_el.text
                    row_vals[col_idx] = val
                if row_vals:
                    width = max(row_vals.keys()) + 1
                    rows.append([row_vals.get(i, "") for i in range(width)])
            return rows
    except MiniError:
        raise
    except (zipfile.BadZipFile, ET.ParseError, OSError) as exc:
        raise MiniError(f"解析配方表失败：{sanitize_message(str(exc))}", code="XLSX_PARSE_ERROR") from None


def extract_recipes_from_xlsx(xlsx_path: str) -> list[dict]:
    rows = _read_xlsx_sheet_rows(xlsx_path, TARGET_SHEET_NAME)
    header_idx = None
    for idx, row in enumerate(rows[:6]):
        if row and any(str(c or "").strip() in ("饮品名称", "产品名称", "品名") for c in row):
            header_idx = idx
            break
    if header_idx is None:
        raise MiniError(f"未在「{TARGET_SHEET_NAME}」中定位到表头行", code="XLSX_HEADER_MISSING")

    headers = [str(c or "").strip() for c in rows[header_idx]]
    col = {h: i for i, h in enumerate(headers)}

    def cell(row: list[str], names: list[str]):
        for n in names:
            if n in col and col[n] < len(row):
                return row[col[n]]
        return None

    recipes: list[dict] = []
    for row in rows[header_idx + 1:]:
        if not row:
            continue
        name = str(cell(row, ["饮品名称", "产品名称", "品名"]) or "").strip()
        if not name:
            continue
        raw_status = str(cell(row, ["状态", "最终生效状态"]) or "正常在售").strip()
        if raw_status.lower() in ARCHIVED_STATUS_SET:
            continue
        raw_cat = str(cell(row, ["大类", "分类"]) or "").strip()
        ice_lines = parse_recipe_lines(cell(row, ["冰饮配方", "冰配方"]))
        hot_lines = parse_recipe_lines(cell(row, ["热/温饮配方", "热饮配方", "热配方"]))
        note = str(cell(row, ["备注"]) or "").strip()

        status = STATUS_MAP.get(raw_status, "normal")
        cats = map_categories(raw_cat, name, status)
        rec = {
            "id": f"r{len(recipes) + 1}",
            "name": name,
            "cats": cats,
            "raw_cat": raw_cat or cats[-1],
            "status": status,
            "ice": ice_lines,
            "hot": hot_lines,
            "note": note,
        }
        recipes.append(rec)
    return recipes


def load_recipe_overrides(overrides_path: str | Path) -> dict[str, dict]:
    p = Path(str(overrides_path or "").strip())
    if not str(p) or not p.exists():
        return {}
    if p.is_symlink() or not p.is_file():
        raise MiniError("配方覆写文件路径非法", code="OVERLAY_INVALID")
    try:
        raw = json.loads(p.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError) as exc:
        raise MiniError(f"配方覆写文件损坏：{sanitize_message(str(exc))}", code="OVERLAY_CORRUPT") from None
    if not isinstance(raw, dict):
        raise MiniError("配方覆写文件根节点必须为对象", code="OVERLAY_CORRUPT")
    items = raw.get("overrides", {})
    if not isinstance(items, dict):
        raise MiniError("配方覆写文件 overrides 字段格式异常", code="OVERLAY_CORRUPT")
    return {str(k): v for k, v in items.items() if isinstance(v, dict)}


def _write_recipe_overrides(overrides_path: str | Path, overrides: dict[str, dict]) -> None:
    atomic_write_json(
        overrides_path,
        {
            "schema_version": "1.0",
            "updated_at": beijing_now_iso(),
            "overrides": overrides,
        },
    )


def _normalize_override_lines(value) -> list[str] | None:
    if value is None:
        return None
    if isinstance(value, list):
        cleaned = [str(x or "").strip() for x in value if str(x or "").strip()]
        return cleaned if cleaned else None
    if isinstance(value, str):
        cleaned = [p.strip() for p in re.split(r"[\r\n]+|｜", value) if p.strip()]
        return cleaned if cleaned else None
    raise MiniError("配方行字段格式非法", code="INVALID_PATCH")


def load_sqlite_recipes(sqlite_recipes_path: str | Path) -> list[dict]:
    raw_path = str(sqlite_recipes_path or "").strip()
    if not raw_path:
        return []
    p = Path(raw_path)
    if not p.exists():
        return []
    if p.is_symlink() or not p.is_file():
        raise MiniError("本地配方同步桥接文件路径非法", code="SQLITE_BRIDGE_INVALID")
    try:
        raw = json.loads(p.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError) as exc:
        raise MiniError(f"本地配方同步桥接文件损坏：{sanitize_message(str(exc))}", code="SQLITE_BRIDGE_CORRUPT") from None
    rows = raw.get("recipes") if isinstance(raw, dict) else None
    if not isinstance(rows, list):
        return []
    out: list[dict] = []
    for idx, item in enumerate(rows):
        if not isinstance(item, dict):
            continue
        name = str(item.get("name") or "").strip()
        if not name:
            continue
        raw_cat = str(item.get("raw_cat") or "").strip()
        st = str(item.get("status") or "normal").strip()
        status = st if st in VALID_MINI_STATUSES else STATUS_MAP.get(st, "normal")
        cats = map_categories(raw_cat, name, status)
        out.append({
            "id": f"r{idx + 1}",
            "name": name,
            "cats": cats,
            "raw_cat": raw_cat or cats[-1],
            "status": status,
            "ice": parse_recipe_lines(item.get("ice")),
            "hot": parse_recipe_lines(item.get("hot")),
            "note": str(item.get("note") or "").strip(),
        })
    return out


def _load_base_recipes(xlsx_path: str, sqlite_recipes_path: str = "") -> list[dict]:
    """Load recipes from xlsx_path and/or SQLite bridge.
    When SQLite bridge recipes exist, they act as authoritative updates/additions
    so simplified ice/hot recipes, notes, and 4-color statuses always propagate losslessly.
    """
    has_xlsx = bool(str(xlsx_path or "").strip()) and Path(str(xlsx_path).strip()).is_file()
    sqlite_list = load_sqlite_recipes(sqlite_recipes_path)
    if not has_xlsx and not sqlite_list:
        return extract_recipes_from_xlsx(xlsx_path)

    base_list = extract_recipes_from_xlsx(xlsx_path) if has_xlsx else []
    if not sqlite_list:
        return base_list

    if not base_list:
        for i, rec in enumerate(sqlite_list, start=1):
            rec["id"] = f"r{i}"
        return sqlite_list

    # Merge SQLite recipes authoritatively over xlsx base by normalized drink name
    merged: list[dict] = []
    index_by_name: dict[str, int] = {}
    for rec in base_list:
        key = rec["name"].strip().lower()
        index_by_name[key] = len(merged)
        merged.append(copy.deepcopy(rec))
    for srec in sqlite_list:
        key = srec["name"].strip().lower()
        if key in index_by_name:
            pos = index_by_name[key]
            updated = copy.deepcopy(srec)
            updated["id"] = merged[pos]["id"]
            merged[pos] = updated
        else:
            added = copy.deepcopy(srec)
            added["id"] = f"r{len(merged) + 1}"
            index_by_name[key] = len(merged)
            merged.append(added)
    return merged


def load_merged_recipes(xlsx_path: str, overrides_path: str, sqlite_recipes_path: str = "") -> dict:
    base_recipes = _load_base_recipes(xlsx_path, sqlite_recipes_path)
    overrides = load_recipe_overrides(overrides_path)
    merged: list[dict] = []
    overridden_count = 0

    for rec in base_recipes:
        orig = {
            "ice": copy.deepcopy(rec["ice"]),
            "hot": copy.deepcopy(rec["hot"]),
            "note": rec["note"],
        }
        ov = overrides.get(rec["name"])
        ice = copy.deepcopy(orig["ice"])
        hot = copy.deepcopy(orig["hot"])
        note = orig["note"]
        updated_at = None
        if isinstance(ov, dict):
            if "ice" in ov:
                ice = _normalize_override_lines(ov["ice"])
            if "hot" in ov:
                hot = _normalize_override_lines(ov["hot"])
            if "note" in ov:
                note = str(ov["note"] or "").strip()
            updated_at = ov.get("updated_at")

        is_overridden = (ice != orig["ice"]) or (hot != orig["hot"]) or (note != orig["note"])
        if is_overridden:
            overridden_count += 1
        merged.append({
            "id": rec["id"],
            "name": rec["name"],
            "cats": rec["cats"],
            "raw_cat": rec["raw_cat"],
            "status": rec["status"],
            "ice": ice,
            "hot": hot,
            "note": note,
            "is_overridden": is_overridden,
            "original": orig,
            "updated_at": updated_at if is_overridden else None,
        })

    return {
        "categories": list(UI_CATEGORIES),
        "total": len(merged),
        "overridden_count": overridden_count,
        "recipes": merged,
    }


def save_recipe_override(
    xlsx_path: str,
    overrides_path: str,
    name: str,
    patch: dict,
    sqlite_recipes_path: str = "",
) -> dict:
    drink_name = str(name or "").strip()
    if not drink_name:
        raise MiniError("饮品名称不能为空", code="INVALID_PATCH")
    if not isinstance(patch, dict):
        raise MiniError("配方修改参数无效", code="INVALID_PATCH")

    base_recipes = _load_base_recipes(xlsx_path, sqlite_recipes_path)
    orig = next((r for r in base_recipes if r["name"] == drink_name), None)
    if orig is None:
        raise MiniError(f"在售配方表中未找到饮品：{drink_name}", code="RECIPE_NOT_FOUND")

    overrides = load_recipe_overrides(overrides_path)
    current = dict(overrides.get(drink_name) or {})

    next_ice = _normalize_override_lines(patch["ice"]) if "ice" in patch else (
        _normalize_override_lines(current["ice"]) if "ice" in current else copy.deepcopy(orig["ice"])
    )
    next_hot = _normalize_override_lines(patch["hot"]) if "hot" in patch else (
        _normalize_override_lines(current["hot"]) if "hot" in current else copy.deepcopy(orig["hot"])
    )
    next_note = str(patch["note"] or "").strip() if "note" in patch else (
        str(current["note"] or "").strip() if "note" in current else orig["note"]
    )

    entry: dict = {}
    if next_ice != orig["ice"]:
        entry["ice"] = next_ice
    if next_hot != orig["hot"]:
        entry["hot"] = next_hot
    if next_note != orig["note"]:
        entry["note"] = next_note

    if entry:
        entry["updated_at"] = beijing_now_iso()
        overrides[drink_name] = entry
    else:
        overrides.pop(drink_name, None)

    _write_recipe_overrides(overrides_path, overrides)
    return load_merged_recipes(xlsx_path, overrides_path, sqlite_recipes_path)


def reset_recipe_override(
    xlsx_path: str,
    overrides_path: str,
    name: str,
    sqlite_recipes_path: str = "",
) -> dict:
    drink_name = str(name or "").strip()
    if not drink_name:
        raise MiniError("饮品名称不能为空", code="INVALID_PATCH")
    overrides = load_recipe_overrides(overrides_path)
    if drink_name in overrides:
        overrides.pop(drink_name, None)
        _write_recipe_overrides(overrides_path, overrides)
    return load_merged_recipes(xlsx_path, overrides_path, sqlite_recipes_path)


# ---------------------------------------------------------------------------
# Store Ops Config Validation & Mini App v2.1.0 store_sync.json Builder
# ---------------------------------------------------------------------------

def default_ops_config() -> dict:
    return {
        "emergencyNotices": [],
        "opsNotices": [],
        "presets": {"brew": [], "expiry": []},
        "closingChecklist": [],
    }


def _parse_iso_date(value: str, label: str) -> datetime.date:
    s = str(value or "").strip()
    if not DATE_RE.fullmatch(s):
        raise MiniError(f"{label}须为 YYYY-MM-DD 格式", code="OPS_INVALID")
    try:
        return datetime.date.fromisoformat(s)
    except ValueError:
        raise MiniError(f"{label}不是合法日期", code="OPS_INVALID") from None


def _parse_positive_int(value, label: str) -> int:
    if isinstance(value, bool):
        raise MiniError(f"{label}须为正整数", code="OPS_INVALID")
    try:
        num = int(str(value).strip())
    except (ValueError, TypeError):
        raise MiniError(f"{label}须为正整数", code="OPS_INVALID") from None
    if num <= 0:
        raise MiniError(f"{label}须大于 0", code="OPS_INVALID")
    return num


def normalize_and_validate_ops_config(raw: dict) -> dict:
    if not isinstance(raw, dict):
        raise MiniError("运营配置须为 JSON 对象", code="OPS_INVALID")
    cfg = copy.deepcopy(raw)
    em = cfg.get("emergencyNotices")
    if em is None:
        em = []
    elif isinstance(em, dict):
        em = [em] if em else []
    elif not isinstance(em, list):
        raise MiniError("emergencyNotices 字段格式非法", code="OPS_INVALID")
    cfg["emergencyNotices"] = em

    for idx, item in enumerate(em):
        if not isinstance(item, dict):
            raise MiniError(f"第 {idx + 1} 条紧急插播格式错误", code="OPS_INVALID")
        if not str(item.get("title") or "").strip():
            raise MiniError("紧急插播标题不能为空", code="OPS_INVALID")
        if not str(item.get("detail") or "").strip():
            raise MiniError("紧急插播正文不能为空", code="OPS_INVALID")
        sd = _parse_iso_date(str(item.get("startDate") or ""), "紧急插播生效日")
        ed = _parse_iso_date(str(item.get("expireDate") or ""), "紧急插播失效日")
        if ed < sd:
            raise MiniError("紧急插播失效日不能早于生效日", code="OPS_INVALID")

    ops = cfg.get("opsNotices")
    if ops is None:
        ops = []
    elif not isinstance(ops, list):
        raise MiniError("opsNotices 字段格式非法", code="OPS_INVALID")
    cfg["opsNotices"] = ops
    for idx, item in enumerate(ops):
        if not isinstance(item, dict):
            raise MiniError(f"第 {idx + 1} 条本周运营格式错误", code="OPS_INVALID")
        title = str(item.get("title") or "").strip()
        if not title:
            raise MiniError(f"第 {idx + 1} 条本周运营标题不能为空", code="OPS_INVALID")
        sd = _parse_iso_date(str(item.get("startDate") or ""), f"本周运营「{title}」生效日")
        ed = _parse_iso_date(str(item.get("expireDate") or ""), f"本周运营「{title}」失效日")
        if ed < sd:
            raise MiniError(f"本周运营「{title}」失效日不能早于生效日", code="OPS_INVALID")
        lvl = str(item.get("level") or "launch").strip()
        if lvl not in OPS_LEVELS:
            raise MiniError(f"本周运营「{title}」状态值非法", code="OPS_INVALID")

    presets = cfg.get("presets")
    if presets is None:
        presets = {"brew": [], "expiry": []}
    elif not isinstance(presets, dict):
        raise MiniError("presets 字段须为对象", code="OPS_INVALID")
    presets.setdefault("brew", [])
    presets.setdefault("expiry", [])
    cfg["presets"] = presets
    if not isinstance(presets["brew"], list) or not isinstance(presets["expiry"], list):
        raise MiniError("presets.brew 与 presets.expiry 须为数组", code="OPS_INVALID")
    for idx, item in enumerate(presets["brew"]):
        if not isinstance(item, dict) or not str(item.get("name") or "").strip():
            raise MiniError(f"第 {idx + 1} 项茶汤快捷按钮名称不能为空", code="OPS_INVALID")
        item["brewMinutes"] = _parse_positive_int(item.get("brewMinutes"), f"茶汤「{item['name']}」泡制时长")
        item["expiryMinutes"] = _parse_positive_int(item.get("expiryMinutes"), f"茶汤「{item['name']}」效期时长")
        if str(item.get("status") or "active").strip() not in PRESET_STATUSES:
            raise MiniError(f"茶汤「{item['name']}」状态非法", code="OPS_INVALID")
    for idx, item in enumerate(presets["expiry"]):
        if not isinstance(item, dict) or not str(item.get("name") or "").strip():
            raise MiniError(f"第 {idx + 1} 项小料快捷按钮名称不能为空", code="OPS_INVALID")
        item["minutes"] = _parse_positive_int(item.get("minutes"), f"小料「{item['name']}」效期时长")
        if str(item.get("category") or "solid").strip() not in EXPIRY_CATEGORIES:
            raise MiniError(f"小料「{item['name']}」分类非法", code="OPS_INVALID")
        if str(item.get("status") or "active").strip() not in PRESET_STATUSES:
            raise MiniError(f"小料「{item['name']}」状态非法", code="OPS_INVALID")

    checklist = cfg.get("closingChecklist")
    if checklist is None:
        checklist = []
    elif not isinstance(checklist, list):
        raise MiniError("closingChecklist 字段须为数组", code="OPS_INVALID")
    cfg["closingChecklist"] = checklist
    for idx, item in enumerate(checklist):
        if not isinstance(item, dict) or not str(item.get("id") or "").strip() or not str(item.get("text") or "").strip():
            raise MiniError(f"第 {idx + 1} 条闭店红线缺少 id 或内容", code="OPS_INVALID")

    return cfg


def build_store_sync_payload(
    xlsx_path: str,
    ops_config: dict,
    overrides_path: str,
    sqlite_recipes_path: str = "",
) -> tuple[dict, int]:
    validated_ops = normalize_and_validate_ops_config(ops_config)
    merged = load_merged_recipes(xlsx_path, overrides_path, sqlite_recipes_path)
    now_bj = datetime.datetime.now(BJ_TZ)
    now_iso = now_bj.isoformat(timespec="seconds")
    ver = now_bj.strftime("%Y.%m.%d.%H%M%S")

    # Strip overlay-only fields so store_sync.json is 100% isomorphic to Mini App v2.1.0
    clean_recipes = []
    for rec in merged["recipes"]:
        item = {
            "id": rec["id"],
            "name": rec["name"],
            "cats": rec["cats"],
            "status": rec["status"],
            "ice": rec["ice"],
            "hot": rec["hot"],
        }
        if rec.get("note"):
            item["note"] = rec["note"]
        clean_recipes.append(item)

    payload = {
        "version": ver,
        "updatedAt": now_iso,
        "emergencyNotices": validated_ops.get("emergencyNotices", []),
        "opsNotices": validated_ops.get("opsNotices", []),
        "presets": validated_ops.get("presets", {"brew": [], "expiry": []}),
        "closingChecklist": validated_ops.get("closingChecklist", []),
        "recipeCategories": list(UI_CATEGORIES),
        "recipes": clean_recipes,
    }
    return payload, merged["overridden_count"]


def save_local_sync(
    xlsx_path: str,
    ops_config: dict,
    overrides_path: str,
    output_path: str,
    sqlite_recipes_path: str = "",
) -> dict:
    payload, overridden_count = build_store_sync_payload(
        xlsx_path, ops_config, overrides_path, sqlite_recipes_path
    )
    raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    target = Path(output_path)
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=".store_sync_", suffix=".tmp", dir=str(target.parent))
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(raw)
        os.replace(tmp_path, str(target))
    except Exception:
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass
        raise
    return {
        "version": payload["version"],
        "updated_at": payload["updatedAt"],
        "recipe_count": len(payload["recipes"]),
        "overridden_count": overridden_count,
        "size_bytes": len(raw),
        "sha256": sha256_bytes(raw),
        "output_name": target.name,
    }


def push_store_sync(
    keys_dir: str,
    xlsx_path: str,
    ops_config: dict,
    overrides_path: str,
    uploader=None,
    reader=None,
    sqlite_recipes_path: str = "",
) -> dict:
    payload, overridden_count = build_store_sync_payload(
        xlsx_path, ops_config, overrides_path, sqlite_recipes_path
    )
    raw_bytes = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")

    svc = MiniLicenseService(keys_dir=keys_dir, uploader=uploader, reader=reader)
    up, rd = svc._ensure_clients()

    sync_res = up.put_object(
        "data/store_sync.json", raw_bytes, content_type="application/json; charset=utf-8"
    )

    # Preserve app, voices, and every other manifest node verbatim — update ONLY sync + updatedAt
    manifest = rd.get_json("manifest.json")
    if manifest is None:
        manifest = {}
    elif not isinstance(manifest, dict):
        raise MiniError("云端 manifest.json 结构异常，已中止写入", code="MANIFEST_INVALID")

    next_manifest = copy.deepcopy(manifest)
    next_manifest["updatedAt"] = payload["updatedAt"]
    next_manifest["sync"] = {
        "version": payload["version"],
        "objectKey": "data/store_sync.json",
        "sha256": sync_res["sha256"],
        "sizeBytes": sync_res["size"],
        "recipeCount": len(payload["recipes"]),
        "updatedAt": payload["updatedAt"],
    }
    man_res = up.put_json("manifest.json", next_manifest, compact=False)

    # Fail-Closed read-back verification via OSS_READER
    rb_sync, _ = rd.get_object("data/store_sync.json")
    if rb_sync is None or sha256_bytes(rb_sync) != sync_res["sha256"]:
        raise MiniError("OSS 只读回读校验失败：data/store_sync.json SHA-256 不一致", code="READBACK_MISMATCH")
    rb_man, _ = rd.get_object("manifest.json")
    if rb_man is None or sha256_bytes(rb_man) != man_res["sha256"]:
        raise MiniError("OSS 只读回读校验失败：manifest.json SHA-256 不一致", code="READBACK_MISMATCH")

    return {
        "version": payload["version"],
        "updated_at": payload["updatedAt"],
        "recipe_count": len(payload["recipes"]),
        "overridden_count": overridden_count,
        "size_bytes": len(raw_bytes),
        "sync_sha256": sync_res["sha256"],
        "manifest_sha256": man_res["sha256"],
        "preserved_nodes": sorted(k for k in next_manifest.keys() if k not in ("sync", "updatedAt")),
    }


def verify_cloud_readonly(keys_dir: str, reader=None) -> dict:
    """Strictly read-only OSS_READER check of manifest.json + data/store_sync.json integrity."""
    if reader is None:
        cfg = load_oss_keys(keys_dir)
        reader = OssClient(
            cfg["OSS_BUCKET"], cfg["OSS_ENDPOINT"], cfg["OSS_READER_AK"], cfg["OSS_READER_SK"], timeout=15
        )
    manifest = reader.get_json("manifest.json")
    if not isinstance(manifest, dict):
        raise MiniError("云端未找到合法 manifest.json", code="MANIFEST_MISSING")
    sync_node = manifest.get("sync") if isinstance(manifest.get("sync"), dict) else None
    if not sync_node:
        raise MiniError("云端 manifest.json 缺少 sync 节点", code="SYNC_NODE_MISSING")
    sync_bytes, _ = reader.get_object(str(sync_node.get("objectKey") or "data/store_sync.json"))
    if sync_bytes is None:
        raise MiniError("云端未找到 data/store_sync.json", code="SYNC_MISSING")
    actual_sha = sha256_bytes(sync_bytes)
    expected_sha = str(sync_node.get("sha256") or "")
    if expected_sha and actual_sha != expected_sha:
        raise MiniError("云端 data/store_sync.json 与 manifest 校验和不一致", code="SHA_MISMATCH")
    sync_doc = json.loads(sync_bytes.decode("utf-8"))
    return {
        "ok": True,
        "version": str(sync_node.get("version") or sync_doc.get("version") or ""),
        "updated_at": str(sync_node.get("updatedAt") or sync_doc.get("updatedAt") or ""),
        "recipe_count": len(sync_doc.get("recipes") or []) if isinstance(sync_doc, dict) else 0,
        "emergency_count": len(sync_doc.get("emergencyNotices") or []) if isinstance(sync_doc, dict) else 0,
        "ops_count": len(sync_doc.get("opsNotices") or []) if isinstance(sync_doc, dict) else 0,
        "size_bytes": len(sync_bytes),
        "sha256_prefix": actual_sha[:12],
        "has_app_node": isinstance(manifest.get("app"), dict),
        "has_voices_node": isinstance(manifest.get("voices"), dict),
    }


# ---------------------------------------------------------------------------
# Voice Pack Management (Mini App v2.1.1 voice_manifest.json + manifest.voices)
# ---------------------------------------------------------------------------

def _validate_voice_pack_id(pack_id: object) -> str:
    if not isinstance(pack_id, str):
        raise MiniError("语音包 ID 须为 2–24 位小写字母、数字、下划线或短横线", code="INVALID_VOICE_ID")
    clean = pack_id.strip()
    if not VOICE_PACK_ID_RE.fullmatch(clean):
        raise MiniError("语音包 ID 须匹配 2–24 位小写字母、数字、下划线或短横线", code="INVALID_VOICE_ID")
    return clean


def _validate_voice_pack_name(name: object) -> str:
    if not isinstance(name, str):
        raise MiniError("语音包名称须为文本（1–24 字）", code="INVALID_VOICE_NAME")
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in name):
        raise MiniError("语音包名称不能包含控制字符", code="INVALID_VOICE_NAME")
    clean = name.strip()
    if not (1 <= len(clean) <= 24):
        raise MiniError("语音包名称长度须在 1–24 字之间", code="INVALID_VOICE_NAME")
    return clean


def _validate_voice_pack_subtitle(subtitle: object) -> str:
    if subtitle is None:
        return ""
    if not isinstance(subtitle, str):
        raise MiniError("语音包简介须为文本", code="INVALID_VOICE_SUBTITLE")
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in subtitle):
        raise MiniError("语音包简介不能包含控制字符", code="INVALID_VOICE_SUBTITLE")
    clean = subtitle.strip()
    if len(clean) > 60:
        raise MiniError("语音包简介不能超过 60 字", code="INVALID_VOICE_SUBTITLE")
    return clean


def _public_voice_pack(raw: dict) -> dict:
    pack_id = str(raw.get("id") or "").strip()
    size_val = raw.get("sizeBytes")
    if size_val is None:
        size_val = raw.get("size")
    try:
        size_bytes = max(0, int(size_val or 0))
    except (ValueError, TypeError):
        size_bytes = 0
    try:
        file_count = max(0, int(raw.get("fileCount") or len(REQUIRED_VOICE_FILES)))
    except (ValueError, TypeError):
        file_count = len(REQUIRED_VOICE_FILES)
    zip_key = str(raw.get("zipObjectKey") or "").strip() or f"voices/{pack_id}.zip"
    return {
        "id": pack_id,
        "name": str(raw.get("name") or pack_id),
        "desc": str(raw.get("desc") or ""),
        "version": str(raw.get("version") or ""),
        "zipObjectKey": zip_key,
        "sha256": str(raw.get("sha256") or ""),
        "sizeBytes": size_bytes,
        "fileCount": file_count,
        "updatedAt": str(raw.get("updatedAt") or ""),
    }


def _next_voice_version(prev_version: str, now_dt: datetime.datetime | None = None) -> tuple[str, str]:
    now_bj = (now_dt or datetime.datetime.now(BJ_TZ)).astimezone(BJ_TZ)
    ver = now_bj.strftime("%Y.%m.%d.%H%M%S")
    if ver == str(prev_version or "").strip():
        now_bj = now_bj + datetime.timedelta(seconds=1)
        ver = now_bj.strftime("%Y.%m.%d.%H%M%S")
    return ver, beijing_now_iso(now_bj)


def _extract_voice_tracks(source_path: str, work_dir: Path) -> dict[str, Path]:
    if not isinstance(source_path, str) or not source_path.strip():
        raise MiniError("请选择语音包文件夹或 .zip 压缩包", code="VOICE_SOURCE_INVALID")
    src = Path(source_path.strip())
    if not src.exists():
        raise MiniError("所选语音包来源不存在", code="VOICE_SOURCE_MISSING")
    if src.is_symlink():
        raise MiniError("出于安全限制，不允许使用符号链接作为语音包来源", code="VOICE_SOURCE_SYMLINK")

    required_set = set(REQUIRED_VOICE_FILES)
    tracks: dict[str, Path] = {}

    if src.is_dir():
        missing: list[str] = []
        for fname in REQUIRED_VOICE_FILES:
            candidate = src / fname
            if not candidate.exists():
                missing.append(fname)
                continue
            if candidate.is_symlink() or not candidate.is_file():
                raise MiniError(f"音频文件非法（符号链接或非普通文件）：{fname}", code="VOICE_FILE_INVALID")
            size = candidate.stat().st_size
            if size <= 0 or size > MAX_VOICE_MP3_BYTES:
                raise MiniError(f"音频文件大小异常：{fname}", code="VOICE_FILE_INVALID")
            tracks[fname] = candidate
        if missing:
            raise MiniError(
                f"缺少 {len(missing)} 个标准 MP3 文件：{', '.join(missing)}",
                code="VOICE_FILES_MISSING",
                extra={"missing_files": missing},
            )
        return tracks

    if src.is_file() and src.suffix.lower() == ".zip":
        if src.stat().st_size > MAX_VOICE_ZIP_BYTES:
            raise MiniError("压缩包体积超过 80MB 上限", code="VOICE_ZIP_TOO_LARGE")
        extract_dir = work_dir / "extracted"
        extract_dir.mkdir(parents=True, exist_ok=True)
        matched_infos: dict[str, zipfile.ZipInfo] = {}
        try:
            with zipfile.ZipFile(src, "r") as zf:
                for info in zf.infolist():
                    raw_name = info.filename
                    if "\\" in raw_name:
                        raise MiniError("压缩包含非法反斜杠路径，已拒绝", code="VOICE_ZIP_UNSAFE")
                    if raw_name.startswith("/") or re.match(r"^[A-Za-z]:", raw_name):
                        raise MiniError("压缩包含绝对路径，已拒绝", code="VOICE_ZIP_UNSAFE")
                    parts = [p for p in raw_name.split("/") if p]
                    if any(p in ("..", ".") for p in parts):
                        raise MiniError("压缩包含路径穿越片段，已拒绝", code="VOICE_ZIP_UNSAFE")
                    unix_mode = (info.external_attr >> 16) & 0o170000
                    if unix_mode == 0o120000:
                        raise MiniError("压缩包含符号链接条目，已拒绝", code="VOICE_ZIP_UNSAFE")
                    if info.is_dir() or not parts:
                        continue
                    if parts[0] == "__MACOSX" or parts[-1].startswith("._"):
                        continue
                    if len(parts) > 2:
                        continue
                    base = parts[-1]
                    if base not in required_set:
                        continue
                    if base in matched_infos:
                        raise MiniError(f"压缩包中存在重复音频文件：{base}", code="VOICE_ZIP_DUPLICATE")
                    if info.file_size <= 0 or info.file_size > MAX_VOICE_MP3_BYTES:
                        raise MiniError(f"压缩包内音频大小异常：{base}", code="VOICE_FILE_INVALID")
                    matched_infos[base] = info

                missing = [f for f in REQUIRED_VOICE_FILES if f not in matched_infos]
                if missing:
                    raise MiniError(
                        f"缺少 {len(missing)} 个标准 MP3 文件：{', '.join(missing)}",
                        code="VOICE_FILES_MISSING",
                        extra={"missing_files": missing},
                    )

                for fname in REQUIRED_VOICE_FILES:
                    info = matched_infos[fname]
                    dst = extract_dir / fname
                    total = 0
                    with zf.open(info, "r") as fin, dst.open("wb") as fout:
                        while True:
                            chunk = fin.read(65536)
                            if not chunk:
                                break
                            total += len(chunk)
                            if total > MAX_VOICE_MP3_BYTES:
                                raise MiniError(f"压缩包内音频解压超限：{fname}", code="VOICE_FILE_INVALID")
                            fout.write(chunk)
                    if total <= 0:
                        raise MiniError(f"音频文件为空：{fname}", code="VOICE_FILE_INVALID")
                    tracks[fname] = dst
        except MiniError:
            raise
        except (zipfile.BadZipFile, OSError) as exc:
            raise MiniError(
                f"无法读取语音压缩包：{sanitize_message(str(exc) or type(exc).__name__)}",
                code="VOICE_ZIP_INVALID",
            ) from None
        return tracks

    raise MiniError("语音包来源须为本地文件夹或 .zip 压缩包", code="VOICE_SOURCE_INVALID")


class MiniVoiceService:
    """OSS voice-pack catalog, upload/normalize, and safe-order deletion."""

    def __init__(
        self,
        keys_dir: str = "",
        uploader=None,
        reader=None,
        ffmpeg_finder=None,
        runner=None,
    ):
        self.keys_dir = keys_dir
        self._uploader = uploader
        self._reader = reader
        self._ffmpeg_finder = ffmpeg_finder or (lambda: shutil.which("ffmpeg"))
        self._runner = runner or subprocess.run

    def _find_ffmpeg(self) -> str | None:
        found = self._ffmpeg_finder()
        return str(found) if found else None

    def _ensure_clients(self):
        if self._uploader is not None and self._reader is not None:
            return self._uploader, self._reader
        cfg = load_oss_keys(self.keys_dir)
        if self._uploader is None:
            self._uploader = OssClient(
                cfg["OSS_BUCKET"], cfg["OSS_ENDPOINT"], cfg["OSS_UPLOADER_AK"], cfg["OSS_UPLOADER_SK"]
            )
        if self._reader is None:
            self._reader = OssClient(
                cfg["OSS_BUCKET"], cfg["OSS_ENDPOINT"], cfg["OSS_READER_AK"], cfg["OSS_READER_SK"]
            )
        return self._uploader, self._reader

    def _read_voice_manifest(self, rd) -> dict | None:
        vm = rd.get_json("voices/voice_manifest.json")
        if vm is None:
            return None
        if not isinstance(vm, dict) or not isinstance(vm.get("packs"), list):
            raise MiniError("云端 voices/voice_manifest.json 结构异常", code="VOICE_MANIFEST_INVALID")
        return vm

    def list_voice_packs(self) -> dict:
        _, rd = self._ensure_clients()
        vm = self._read_voice_manifest(rd)
        ffmpeg_ok = bool(self._find_ffmpeg())
        if vm is None:
            return {
                "version": "",
                "updated_at": "",
                "packs": [],
                "ffmpeg_available": ffmpeg_ok,
            }
        packs = [_public_voice_pack(p) for p in vm.get("packs", []) if isinstance(p, dict) and p.get("id")]
        return {
            "version": str(vm.get("version") or ""),
            "updated_at": str(vm.get("updatedAt") or ""),
            "packs": packs,
            "ffmpeg_available": ffmpeg_ok,
        }

    def upload_voice_pack(
        self,
        pack_id: object,
        name: object,
        source_path: str,
        subtitle: object = "",
        normalize: bool = True,
        now_dt: datetime.datetime | None = None,
    ) -> dict:
        clean_id = _validate_voice_pack_id(pack_id)
        clean_name = _validate_voice_pack_name(name)
        clean_sub = _validate_voice_pack_subtitle(subtitle)
        do_normalize = bool(normalize)

        ffmpeg_exe = self._find_ffmpeg()
        if do_normalize and not ffmpeg_exe:
            raise MiniError(
                "本机未检测到 ffmpeg，无法执行响度归一化；请取消勾选归一化以原样打包，或安装 ffmpeg 后重试",
                code="FFMPEG_NOT_FOUND",
            )

        with tempfile.TemporaryDirectory(prefix="hermes_voice_") as tmp_dir:
            tmp_root = Path(tmp_dir)
            tracks = _extract_voice_tracks(source_path, tmp_root)
            final_tracks = tracks

            if do_normalize:
                norm_dir = tmp_root / "normalized"
                norm_dir.mkdir(parents=True, exist_ok=True)
                final_tracks = {}
                for fname in REQUIRED_VOICE_FILES:
                    dst = norm_dir / fname
                    cmd = [
                        ffmpeg_exe,
                        "-y",
                        "-hide_banner",
                        "-loglevel",
                        "error",
                        "-i",
                        str(tracks[fname]),
                        "-af",
                        "loudnorm=I=-14:TP=-1.5:LRA=11",
                        "-ar",
                        "44100",
                        "-ac",
                        "1",
                        "-b:a",
                        "96k",
                        str(dst),
                    ]
                    try:
                        proc = self._runner(cmd, capture_output=True, text=True, timeout=60, check=False)
                    except (OSError, subprocess.SubprocessError) as exc:
                        raise MiniError(
                            f"ffmpeg 归一化失败（{fname}）：{sanitize_message(str(exc) or type(exc).__name__)}",
                            code="FFMPEG_FAILED",
                        ) from None
                    if getattr(proc, "returncode", 1) != 0 or not dst.is_file() or dst.stat().st_size <= 0:
                        err_text = sanitize_message(getattr(proc, "stderr", "") or f"exit={getattr(proc, 'returncode', 'unknown')}")
                        raise MiniError(
                            f"ffmpeg 归一化失败（{fname}）：{err_text}",
                            code="FFMPEG_FAILED",
                        )
                    final_tracks[fname] = dst

            zip_path = tmp_root / f"{clean_id}.zip"
            with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED) as zout:
                for fname in REQUIRED_VOICE_FILES:
                    zout.write(final_tracks[fname], arcname=fname)
            zip_bytes = zip_path.read_bytes()

        zip_sha = sha256_bytes(zip_bytes)
        zip_size = len(zip_bytes)
        zip_key = f"voices/{clean_id}.zip"

        up, rd = self._ensure_clients()
        existing_vm = self._read_voice_manifest(rd)
        prev_ver = str(existing_vm.get("version") or "") if existing_vm else ""
        existing_packs = [
            _public_voice_pack(p)
            for p in (existing_vm.get("packs", []) if existing_vm else [])
            if isinstance(p, dict) and p.get("id")
        ]

        ver, now_iso = _next_voice_version(prev_ver, now_dt)
        pack_entry = {
            "id": clean_id,
            "name": clean_name,
            "desc": clean_sub,
            "version": ver,
            "zipObjectKey": zip_key,
            "sha256": zip_sha,
            "sizeBytes": zip_size,
            "fileCount": len(REQUIRED_VOICE_FILES),
            "updatedAt": now_iso,
        }

        next_packs: list[dict] = []
        replaced = False
        for item in existing_packs:
            if item["id"] == clean_id:
                next_packs.append(pack_entry)
                replaced = True
            else:
                next_packs.append(item)
        if not replaced:
            next_packs.append(pack_entry)

        manifest = rd.get_json("manifest.json")
        if manifest is None:
            manifest = {}
        elif not isinstance(manifest, dict):
            raise MiniError("云端 manifest.json 结构异常，已中止写入", code="MANIFEST_INVALID")

        # Step 1: upload voice pack zip
        zip_res = up.put_object(zip_key, zip_bytes, content_type="application/zip")

        # Step 2: update voices/voice_manifest.json
        new_vm = {
            "version": ver,
            "updatedAt": now_iso,
            "packs": next_packs,
        }
        vm_bytes = (json.dumps(new_vm, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
        vm_res = up.put_object(
            "voices/voice_manifest.json", vm_bytes, content_type="application/json; charset=utf-8"
        )

        # Step 3: update ONLY manifest.json voices + updatedAt (preserve app & sync verbatim)
        next_manifest = copy.deepcopy(manifest)
        next_manifest["updatedAt"] = now_iso
        next_manifest["voices"] = {
            "version": ver,
            "manifestObjectKey": "voices/voice_manifest.json",
            "sha256": vm_res["sha256"],
            "sizeBytes": vm_res["size"],
            "packCount": len(next_packs),
            "updatedAt": now_iso,
        }
        man_res = up.put_json("manifest.json", next_manifest, compact=False)

        # Fail-Closed read-back verification via OSS_READER
        rb_zip, _ = rd.get_object(zip_key)
        if rb_zip is None or sha256_bytes(rb_zip) != zip_res["sha256"]:
            raise MiniError("OSS 只读回读校验失败：语音包 ZIP SHA-256 不一致", code="READBACK_MISMATCH")
        rb_vm, _ = rd.get_object("voices/voice_manifest.json")
        if rb_vm is None or sha256_bytes(rb_vm) != vm_res["sha256"]:
            raise MiniError("OSS 只读回读校验失败：voice_manifest.json SHA-256 不一致", code="READBACK_MISMATCH")
        rb_man, _ = rd.get_object("manifest.json")
        if rb_man is None or sha256_bytes(rb_man) != man_res["sha256"]:
            raise MiniError("OSS 只读回读校验失败：manifest.json SHA-256 不一致", code="READBACK_MISMATCH")

        return {
            "pack": pack_entry,
            "version": ver,
            "updated_at": now_iso,
            "packs": next_packs,
            "normalized": do_normalize,
            "ffmpeg_available": bool(ffmpeg_exe),
            "preserved_nodes": sorted(k for k in next_manifest.keys() if k not in ("voices", "updatedAt")),
        }

    def delete_voice_pack(
        self,
        pack_id: object,
        now_dt: datetime.datetime | None = None,
    ) -> dict:
        clean_id = _validate_voice_pack_id(pack_id)
        up, rd = self._ensure_clients()
        existing_vm = self._read_voice_manifest(rd)
        if existing_vm is None:
            raise MiniError("云端语音清单不存在，无法删除", code="VOICE_PACK_NOT_FOUND")

        existing_packs = [
            _public_voice_pack(p)
            for p in existing_vm.get("packs", [])
            if isinstance(p, dict) and p.get("id")
        ]
        target = next((p for p in existing_packs if p["id"] == clean_id), None)
        if target is None:
            raise MiniError(f"云端语音清单中未找到语音包：{clean_id}", code="VOICE_PACK_NOT_FOUND")

        manifest = rd.get_json("manifest.json")
        if manifest is None:
            manifest = {}
        elif not isinstance(manifest, dict):
            raise MiniError("云端 manifest.json 结构异常，已中止删除", code="MANIFEST_INVALID")

        remaining = [p for p in existing_packs if p["id"] != clean_id]
        ver, now_iso = _next_voice_version(str(existing_vm.get("version") or ""), now_dt)
        new_vm = {
            "version": ver,
            "updatedAt": now_iso,
            "packs": remaining,
        }
        vm_bytes = (json.dumps(new_vm, ensure_ascii=False, indent=2) + "\n").encode("utf-8")

        # Anti-dangling strict sequence:
        # 1. Write updated voices/voice_manifest.json
        vm_res = up.put_object(
            "voices/voice_manifest.json", vm_bytes, content_type="application/json; charset=utf-8"
        )
        # 2. Update ONLY manifest.json voices + updatedAt (preserve app & sync verbatim)
        next_manifest = copy.deepcopy(manifest)
        next_manifest["updatedAt"] = now_iso
        next_manifest["voices"] = {
            "version": ver,
            "manifestObjectKey": "voices/voice_manifest.json",
            "sha256": vm_res["sha256"],
            "sizeBytes": vm_res["size"],
            "packCount": len(remaining),
            "updatedAt": now_iso,
        }
        up.put_json("manifest.json", next_manifest, compact=False)

        # 3. Delete ZIP object LAST so no manifest ever points to a missing zip
        zip_key = str(target.get("zipObjectKey") or "").strip()
        if not VOICE_ZIP_KEY_RE.fullmatch(zip_key):
            zip_key = f"voices/{clean_id}.zip"
        up.delete_object(zip_key)

        return {
            "deleted_id": clean_id,
            "version": ver,
            "updated_at": now_iso,
            "packs": remaining,
            "ffmpeg_available": bool(self._find_ffmpeg()),
            "preserved_nodes": sorted(k for k in next_manifest.keys() if k not in ("voices", "updatedAt")),
        }


# ---------------------------------------------------------------------------
# Unified CLI / Stdin-Stdout JSON Dispatcher
# ---------------------------------------------------------------------------

def dispatch(action: str, payload: dict) -> dict:
    if not isinstance(payload, dict):
        raise MiniError("请求负载须为 JSON 对象", code="INVALID_PAYLOAD")
    keys_dir = str(payload.get("keys_dir") or "").strip()
    xlsx_path = str(payload.get("xlsx_path") or "").strip()
    overrides_path = str(payload.get("overrides_path") or "").strip()
    sqlite_recipes_path = str(payload.get("sqlite_recipes_path") or "").strip()

    if action == "health_check":
        return check_fc_health(keys_dir=keys_dir)
    if action == "list_licenses":
        return MiniLicenseService(keys_dir=keys_dir).list_licenses()
    if action == "generate_cdk":
        return MiniLicenseService(keys_dir=keys_dir).generate_cdk(
            cdk_type=str(payload.get("cdk_type") or "single"),
            ttl=str(payload.get("ttl") or "7d"),
            note=str(payload.get("note") or ""),
        )
    if action == "revoke_code":
        return MiniLicenseService(keys_dir=keys_dir).revoke_code(str(payload.get("cdk_hash") or ""))
    if action == "revoke_device":
        return MiniLicenseService(keys_dir=keys_dir).revoke_device(str(payload.get("device_id") or ""))
    if action == "restore_device":
        return MiniLicenseService(keys_dir=keys_dir).restore_device(str(payload.get("device_id") or ""))
    if action == "rename_device":
        return MiniLicenseService(keys_dir=keys_dir).rename_device(
            str(payload.get("device_id") or ""),
            payload.get("new_store_name"),
        )
    if action == "delete_devices":
        return MiniLicenseService(keys_dir=keys_dir).delete_devices(payload.get("device_ids") or [])
    if action == "load_recipes":
        return load_merged_recipes(xlsx_path, overrides_path, sqlite_recipes_path)
    if action == "save_recipe_override":
        return save_recipe_override(
            xlsx_path,
            overrides_path,
            str(payload.get("name") or ""),
            payload.get("patch") or {},
            sqlite_recipes_path,
        )
    if action == "reset_recipe_override":
        return reset_recipe_override(
            xlsx_path, overrides_path, str(payload.get("name") or ""), sqlite_recipes_path
        )
    if action == "push_store_sync":
        return push_store_sync(
            keys_dir,
            xlsx_path,
            payload.get("ops_config") or {},
            overrides_path,
            sqlite_recipes_path=sqlite_recipes_path,
        )
    if action == "save_local_sync":
        return save_local_sync(
            xlsx_path,
            payload.get("ops_config") or {},
            overrides_path,
            str(payload.get("output_path") or ""),
            sqlite_recipes_path,
        )
    if action == "verify_cloud_readonly":
        return verify_cloud_readonly(keys_dir)
    if action == "list_voice_packs":
        return MiniVoiceService(keys_dir=keys_dir).list_voice_packs()
    if action == "upload_voice_pack":
        return MiniVoiceService(keys_dir=keys_dir).upload_voice_pack(
            pack_id=payload.get("pack_id"),
            name=payload.get("name"),
            source_path=str(payload.get("source_path") or ""),
            subtitle=payload.get("subtitle", ""),
            normalize=bool(payload.get("normalize", True)),
        )
    if action == "delete_voice_pack":
        return MiniVoiceService(keys_dir=keys_dir).delete_voice_pack(payload.get("pack_id"))
    raise MiniError(f"不支持的操作：{action}", code="UNKNOWN_ACTION")


def main(argv: list[str] | None = None) -> int:
    _ensure_utf8_stdio()
    parser = argparse.ArgumentParser(description="Luck Hermes Mini Console Engine (pure stdlib)")
    parser.add_argument(
        "--action",
        required=True,
        choices=(
            "health_check",
            "list_licenses",
            "generate_cdk",
            "revoke_code",
            "revoke_device",
            "restore_device",
            "rename_device",
            "delete_devices",
            "load_recipes",
            "save_recipe_override",
            "reset_recipe_override",
            "push_store_sync",
            "save_local_sync",
            "verify_cloud_readonly",
            "list_voice_packs",
            "upload_voice_pack",
            "delete_voice_pack",
        ),
    )
    args = parser.parse_args(argv)
    try:
        raw_in = sys.stdin.buffer.read(4 * 1024 * 1024).decode("utf-8").strip()
        payload = json.loads(raw_in) if raw_in else {}
        data = dispatch(args.action, payload)
        print(json.dumps({"ok": True, "data": data}, ensure_ascii=False))
        return 0
    except MiniError as exc:
        err_obj = {"ok": False, "code": exc.code, "error": exc.message, **exc.extra}
        print(json.dumps(err_obj, ensure_ascii=False))
        return 1
    except urllib.error.HTTPError as exc:
        print(
            json.dumps(
                {"ok": False, "code": "OSS_HTTP_ERROR", "error": f"云端请求失败（HTTP {exc.code}）"},
                ensure_ascii=False,
            )
        )
        return 1
    except Exception as exc:
        print(
            json.dumps(
                {
                    "ok": False,
                    "code": "ENGINE_ERROR",
                    "error": f"执行失败（{type(exc).__name__}）：{sanitize_message(str(exc))}",
                },
                ensure_ascii=False,
            )
        )
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
