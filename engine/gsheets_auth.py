"""Portable ``gsheets`` discovery, OAuth callback bridge, and read-only probe.

The module contains no credentials and never emits raw CLI output (which could
contain tokens or account details).  It only uses the Python standard library
and is safe to import from small command-line helpers or Electron's Python
bridge process.
"""
from __future__ import annotations

import argparse
import html
import json
import os
import queue
import re
import subprocess
import sys
import threading
import time
from pathlib import Path
from urllib.parse import urlsplit

AUTH_URL_RE = re.compile(r"""https://accounts\.google\.com/o/oauth2/v2/auth\?[^\s<>"']+""")
ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")
EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
READONLY_TIMEOUT = 15.0
_LOGIN_END = object()


def _creationflags():
    return getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0


def _ensure_utf8_stdio():
    """Make JSONL output UTF-8 even on legacy Windows console code pages."""
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is None:
            continue
        try:
            reconfigure(encoding="utf-8", errors="replace")
        except (OSError, ValueError):
            pass


def _emit(payload, stream=None):
    target = stream if stream is not None else sys.stdout
    target.write(json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n")
    target.flush()


def _dedupe_paths(items):
    seen = set()
    result = []
    for item in items:
        if not item:
            continue
        text = str(item)
        key = os.path.normcase(os.path.abspath(text))
        if key not in seen:
            seen.add(key)
            result.append(text)
    return result


def common_candidates(env=None, home=None):
    """Return optional install locations, in order.

    PATH lookup is always performed by :func:`locate_binary` before this list.
    The legacy plugin path is only one optional candidate for existing Windows
    installs; every other location works without that drive or directory.
    """
    source = dict(os.environ) if env is None else dict(env)
    if home is None:
        home_text = source.get("USERPROFILE") or source.get("HOME")
        home_path = Path(home_text) if home_text else Path.home()
    else:
        home_path = Path(home)
    result = []
    if os.name == "nt":
        for variable, parts in (
            ("LOCALAPPDATA", ("Programs", "gsheets", "gsheets.exe")),
            ("LOCALAPPDATA", ("gsheets", "gsheets.exe")),
            ("APPDATA", ("npm", "gsheets.exe")),
        ):
            root = source.get(variable)
            if root:
                result.append(Path(root).joinpath(*parts))
        result.extend(
            [
                home_path / "AppData" / "Local" / "Programs" / "gsheets" / "gsheets.exe",
            ]
        )
    result.extend(
        [
            home_path / ".local" / "bin" / "gsheets",
            home_path / ".gsheets" / "bin" / "gsheets",
            home_path / "bin" / "gsheets",
            home_path / ".cargo" / "bin" / "gsheets.exe",
        ]
    )
    # Optional legacy desktop location.  It is deliberately last and never the
    # sole discovery mechanism.
    if os.name == "nt":
        result.append(Path("F:/AntigravityData/plugin_bin/gsheets/gsheets.exe"))
    return _dedupe_paths(result)


def direct_path(p):
    # Windows resolves 8.3 names to long names even without any reparse point.
    return not any(part.is_symlink() or getattr(part, "is_junction", lambda: False)()
                   for part in (p, *p.parents))


def native_binary(path, *, exact=True):
    """No batch shims, search relative to CWD, devices or redirected paths."""
    try:
        p = Path(path)
        if not p.is_absolute() or '..' in p.parts:
            return None
        if os.name == 'nt':
            if (not re.fullmatch('[a-zA-Z]:', p.drive) or ':' in str(p)[2:] or
                    p.suffix.lower() != '.exe' or (exact and p.name.lower() != 'gsheets.exe')):
                return None
        elif p.name != 'gsheets' or not os.access(p, os.X_OK):
            return None
        if p.is_file() and direct_path(p) and p.resolve().name.lower() == p.name.lower():
            return str(p.resolve())
    except (OSError, RuntimeError, ValueError):
        pass
    return None


def locate_binary(explicit=None, env=None, home=None, candidates=None):
    source = os.environ if env is None else env
    if explicit:
        return native_binary(explicit)
    name = 'gsheets.exe' if os.name == 'nt' else 'gsheets'
    paths = [Path(folder.strip('"')) / name for folder in source.get('PATH', '').split(os.pathsep) if folder]
    paths.extend(common_candidates(source, home) if candidates is None else candidates)
    for candidate in paths:
        found = native_binary(candidate)
        if found:
            return found
    return None


def sheet_id_valid(value):
    return bool(re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_-]{0,199}', str(value or '')))


def extract_email(value):
    if not isinstance(value, str):
        value = str(value or "")
    match = EMAIL_RE.search(value.strip())
    return match.group(0) if match else None


def mask_email(value):
    """Mask an account address as ``v***4@example.com`` (never expose it raw)."""
    text = str(value or "").strip()
    if not text:
        return None
    # Idempotent for already-masked addresses (for example a probe result being
    # passed through a second redaction step).
    if "***" in text and "@" in text:
        masked_match = re.fullmatch(
            r"([^@\s]+)\*\*\*([^@\s]*)@([A-Za-z0-9.-]+\.[A-Za-z]{2,})", text
        )
        if masked_match:
            return text
    email = extract_email(text)
    if not email:
        return None
    local, _, domain = email.rpartition("@")
    if not local or not domain:
        return None
    if len(local) == 1:
        return local[0] + "***@" + domain
    return local[0] + "***" + local[-1] + "@" + domain


def _json_from_text(text):
    if not isinstance(text, str):
        return None
    value = text.lstrip("\ufeff").strip()
    if not value:
        return None
    attempts = [value]
    lines = [line.strip() for line in value.splitlines() if line.strip()]
    for opening, closing in (("{", "}"), ("[", "]")):
        start, end = value.find(opening), value.rfind(closing)
        if 0 <= start < end:
            attempts.append(value[start:end+1])
    attempts.extend(reversed(lines[-20:]))
    for attempt in attempts:
        try:
            parsed = json.loads(attempt)
        except (ValueError, TypeError, RecursionError):
            continue
        if isinstance(parsed, (dict, list)):
            return parsed
    return None


def parse_gsheets_read_payload(text):
    """Parse ``gsheets readonly read --json`` stdout into a list of row lists.

    Only documented empty-range responses (bare ``null``, ``{"values": null}``,
    empty/range-only objects, ``[]``) return ``[]``. Errors, empty stdout,
    non-JSON output, and malformed row structures fail closed with ValueError.
    """
    stripped = str(text or "").lstrip("\ufeff").strip()
    if not stripped:
        raise ValueError("空响应")
    if stripped == "null":
        return []
    parsed = _json_from_text(text)
    if parsed is None:
        raise ValueError("非合法 JSON")
    if isinstance(parsed, list):
        if not all(isinstance(row, list) for row in parsed):
            raise ValueError("数组元素非行列表")
        return parsed
    if isinstance(parsed, dict):
        if "error" in parsed or parsed.get("ok") is False or parsed.get("success") is False:
            raise ValueError("返回错误对象")
        if "values" in parsed:
            rows = parsed["values"]
            if rows is None:
                return []
            if isinstance(rows, list) and all(isinstance(row, list) for row in rows):
                return rows
            raise ValueError("values 字段类型异常")
        if not parsed or "range" in parsed or "majorDimension" in parsed:
            return []
        raise ValueError("缺少 values 字段")
    raise ValueError("顶层 JSON 类型异常")


def _analyze_auth_text(text, returncode=0):
    """Return (authenticated or None when unknown, raw email or None)."""
    raw = text or ""
    parsed = _json_from_text(raw)
    explicit = None
    is_expired = False
    has_refresh_token = False
    status_texts = []
    email = None

    def visit(node, key=""):
        nonlocal explicit, is_expired, has_refresh_token, email
        kl = key.lower()
        if isinstance(node, dict):
            for child_key, child in node.items():
                child_lower = str(child_key).lower()
                if isinstance(child, bool):
                    if child_lower in {
                        "authenticated", "isauthenticated", "is_authenticated",
                        "loggedin", "logged_in", "logged",
                    }:
                        if explicit is None or not child:
                            explicit = child
                    elif child_lower in {"expired", "is_expired", "expired_flag"} and child:
                        is_expired = True
                    elif child_lower in {"has_refresh_token", "hasrefreshtoken", "refreshable"} and child:
                        has_refresh_token = True
                elif isinstance(child, str):
                    if child_lower == "refresh_token" and child.strip():
                        has_refresh_token = True
                if child_lower in {"status", "state", "auth_status", "login_status"}:
                    if isinstance(child, str):
                        status_texts.append(child)
                if child_lower in {
                    "email", "email_address", "emailaddress", "account_email",
                    "account", "user", "user_email", "useremail", "login",
                }:
                    found = extract_email(child) if isinstance(child, str) else None
                    if found and email is None:
                        email = found
                visit(child, str(child_key))
        elif isinstance(node, list):
            for child in node:
                visit(child, key)
        elif isinstance(node, str):
            if "@" in node and kl in {"email", "account", "user", "name", "id", "value"}:
                found = extract_email(node)
                if found and email is None:
                    email = found

    if parsed is not None:
        visit(parsed)
    if is_expired and not has_refresh_token:
        explicit = False
    if email is None:
        found = extract_email(raw)
        if found:
            email = found

    joined_status = " ".join(status_texts).strip().lower()
    negative_status = {
        "unauthenticated", "not_authenticated", "not authenticated", "not-logged-in",
        "not_logged_in", "logged_out", "logged out", "expired", "invalid",
        "invalid_grant", "none", "no_credentials", "no credentials", "disabled",
        "未登录", "未授权", "已过期", "登录失效", "未认证",
    }
    positive_status = {
        "authenticated", "logged_in", "logged-in", "loggedin", "ok", "valid",
        "active", "authorized", "success", "logged in", "已登录", "已授权", "正常",
    }
    if any(item.strip().lower() in negative_status for item in status_texts):
        authenticated = False
    elif explicit is not None:
        authenticated = bool(explicit)
    elif joined_status in positive_status:
        authenticated = True
    else:
        lowered = raw.lower()
        negative_text = (
            "not logged in", "not authenticated", "unauthenticated", "no credentials",
            "no credential", "invalid_grant", "token expired", "token has expired",
            "not logged", "logged out", "未登录", "未授权", "未认证", "登录已失效",
            "授权已失效", "授权未完成",
        )
        positive_text = (
            "authenticated as", "authenticated", "logged in as", "logged in",
            "login successful", "successfully logged in", "authorization successful",
            "已登录", "登录成功", "已授权",
        )
        if any(token in lowered for token in negative_text):
            authenticated = False
        elif any(token in lowered for token in positive_text):
            authenticated = True
        else:
            authenticated = None

    if authenticated is not True:
        return authenticated, None
    return True, email


def parse_auth_status(stdout, stderr="", returncode=0):
    """Parse a status probe without retaining raw command output."""
    combined = (stdout or "") + "\n" + (stderr or "")
    authenticated, email = _analyze_auth_text(combined, returncode)
    if authenticated is None:
        authenticated = bool(email) if returncode == 0 else False
    if authenticated and returncode == 0:
        return {
            "authenticated": True,
            "masked_email": mask_email(email),
            "reason": "已授权",
        }
    return {
        "authenticated": False,
        "masked_email": None,
        "reason": "未授权或登录已失效",
    }


def probe_auth_status(binary, timeout=10.0):
    """Run ``gsheets auth status --json`` and return a redacted result."""
    try:
        proc = subprocess.run(
            [str(binary), "auth", "status", "--json"],
            capture_output=True,
            text=True,
            encoding="utf-8-sig",
            errors="replace",
            timeout=timeout,
            creationflags=_creationflags(),
        )
    except subprocess.TimeoutExpired:
        return {"authenticated": False, "masked_email": None, "reason": "授权状态检查超时"}
    except OSError:
        return {"authenticated": False, "masked_email": None, "reason": "gsheets 无法执行"}
    return parse_auth_status(proc.stdout, proc.stderr, proc.returncode)


def probe_status(explicit=None, env=None, home=None, candidates=None, runner=None):
    binary = locate_binary(explicit, env=env, home=home, candidates=candidates)
    if not binary:
        return {
            "binary_found": False,
            "binary_path": None,
            "authenticated": False,
            "masked_email": None,
            "reason": "未找到 gsheets 可执行文件",
        }
    probe = runner if runner is not None else probe_auth_status
    result = probe(binary)
    raw_email = result.get("masked_email") if "masked_email" in result else result.get("email")
    return {
        "binary_found": True,
        "binary_path": binary,
        "authenticated": bool(result.get("authenticated")),
        "masked_email": mask_email(raw_email) if result.get("authenticated") else None,
        "reason": str(result.get("reason") or ("已授权" if result.get("authenticated") else "未授权或登录已失效")),
    }


def extract_auth_url(text):
    if not text:
        return None
    content = ANSI_RE.sub("", html.unescape(str(text)))
    for match in AUTH_URL_RE.finditer(content):
        url = match.group(0).rstrip(".,;)]}>，。；）】》")
        try:
            parsed = urlsplit(url)
        except ValueError:
            continue
        if (
            parsed.scheme == "https"
            and parsed.netloc == "accounts.google.com"
            and parsed.path == "/o/oauth2/v2/auth"
            and parsed.query
        ):
            return url
    return None


def normalize_callback(line):
    """Accept a manual redirect URL, raw code, or a small JSON wrapper."""
    if isinstance(line, bytes):
        line = line.decode("utf-8", "replace")
    if not isinstance(line, str):
        return None
    text = line.strip()
    if not text or len(text) > 8192 or any(ord(ch) < 32 for ch in text):
        return None
    if text.startswith("{"):
        try:
            obj = json.loads(text)
        except (ValueError, TypeError, RecursionError):
            return None
        if not isinstance(obj, dict):
            return None
        picked = None
        for key in ("url", "callback_url", "redirect_url", "callbackUrl", "redirectUrl"):
            if isinstance(obj.get(key), str) and obj[key].strip():
                picked = obj[key].strip()
                break
        if picked is None:
            for key in ("code", "authorization_code", "auth_code"):
                if isinstance(obj.get(key), str) and obj[key].strip():
                    picked = obj[key].strip()
                    break
        if picked is None or len(picked) > 8192 or any(ord(ch) < 32 for ch in picked):
            return None
        text = picked
    if text.startswith(("http://", "https://")):
        try:
            parsed = urlsplit(text)
        except ValueError:
            return None
        if (parsed.hostname not in ('127.0.0.1', 'localhost', '::1') or
                parsed.username is not None or parsed.password is not None or parsed.fragment):
            return None
        return text
    if not re.fullmatch(r"[a-zA-Z0-9_./~+=-]+", text):
        return None
    return text


def _terminate_process(proc):
    """Terminate the login process tree and leave pipe objects to their reader threads."""
    if proc.poll() is None:
        if os.name == "nt":
            try:
                subprocess.run(
                    [str(Path(os.environ["SystemRoot"]) / "System32/taskkill.exe"), "/PID", str(proc.pid), "/T", "/F"],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=5.0,
                    creationflags=_creationflags(),
                )
            except Exception:
                pass
        else:
            try:
                import signal
                os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
            except Exception:
                pass
        try:
            proc.wait(timeout=1.5)
        except Exception:
            try:
                proc.terminate()
            except Exception:
                pass
            try:
                proc.wait(timeout=1.0)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass
                try:
                    proc.wait(timeout=1.0)
                except Exception:
                    pass
    try:
        if proc.stdin and not proc.stdin.closed:
            proc.stdin.close()
    except Exception:
        pass


def run_login(
    binary,
    input_stream=None,
    output=None,
    timeout=300.0,
    popen_factory=None,
    status_probe=None,
):
    """Bridge ``gsheets auth login`` to JSONL events and a callback stdin.

    Returns True only when the child reports a successful authorization.
    The child is terminated and reaped on timeout or KeyboardInterrupt.
    """
    target = output if output is not None else sys.stdout
    factory = popen_factory if popen_factory is not None else subprocess.Popen
    kwargs = dict(
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
        bufsize=1,
    )
    flags = _creationflags()
    if flags:
        kwargs["creationflags"] = flags | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
    elif os.name != "nt":
        kwargs["start_new_session"] = True
    try:
        proc = factory([str(binary), "auth", "login"], **kwargs)
    except OSError:
        _emit({"type": "done", "authenticated": False, "masked_email": None, "reason": "gsheets 无法执行"}, target)
        return False

    events = queue.Queue(maxsize=512)
    eof_seen = set()
    captured = []

    def pump(stream, name):
        try:
            while True:
                line = stream.readline(32768)
                if not line:
                    break
                events.put(("line", line))
        except Exception:
            pass
        finally:
            events.put(("eof", name))

    def forward_stdin():
        if input_stream is None:
            return
        try:
            while True:
                line = input_stream.readline()
                if line in ("", b"", None):
                    break
                if isinstance(line, bytes):
                    line = line.decode("utf-8", "replace")
                value = normalize_callback(line)
                if value is None:
                    continue
                try:
                    proc.stdin.write(value + "\n")
                    proc.stdin.flush()
                except Exception:
                    break
        except Exception:
            pass

    threads = []
    for stream, name in ((proc.stdout, "stdout"), (proc.stderr, "stderr")):
        if stream is not None:
            thread = threading.Thread(target=pump, args=(stream, name), daemon=True)
            thread.start()
            threads.append(thread)
    if proc.stdin is not None and input_stream is not None:
        stdin_thread = threading.Thread(target=forward_stdin, daemon=True)
        stdin_thread.start()
        threads.append(stdin_thread)

    seen_url = None
    timed_out = False
    cancelled = False

    def consume(kind, value):
        nonlocal seen_url
        if kind == "line":
            captured.append(value)
            if len(captured) > 128:
                del captured[0]
            if seen_url is None:
                url = extract_auth_url(value)
                if url:
                    seen_url = url
                    _emit({"type": "auth_url", "url": url}, target)
        else:
            eof_seen.add(value)

    try:
        deadline = time.monotonic() + max(0.01, float(timeout))
        exit_seen_at = None
        while True:
            for _ in range(128):
                try:
                    kind, value = events.get_nowait()
                except queue.Empty:
                    break
                consume(kind, value)
            now = time.monotonic()
            if proc.poll() is not None:
                if exit_seen_at is None:
                    exit_seen_at = now
                if len(eof_seen) >= 2 or (now - exit_seen_at) >= 0.35:
                    break
            if now >= deadline:
                timed_out = True
                break
            time.sleep(0.02)
    except KeyboardInterrupt:
        cancelled = True
    finally:
        drain_until = time.monotonic() + 0.30
        while (len(eof_seen) < 2 or not events.empty()) and time.monotonic() < drain_until:
            try:
                kind, value = events.get(timeout=0.02)
            except queue.Empty:
                if proc.poll() is not None and len(eof_seen) >= 2:
                    break
                continue
            consume(kind, value)

    if timed_out or cancelled:
        _terminate_process(proc)
        # Drain anything the readers produced while the child was stopping.
        while True:
            try:
                kind, value = events.get_nowait()
            except queue.Empty:
                break
            consume(kind, value)
    else:
        try:
            if proc.stdin is not None and not proc.stdin.closed:
                proc.stdin.close()
        except Exception:
            pass
        try:
            if proc.poll() is None:
                proc.wait(timeout=1.0)
        except Exception:
            pass
    for thread in threads[:2]:
        thread.join(timeout=0.6)
    if not any(thread.is_alive() for thread in threads[:2]):
        for stream in (proc.stdout, proc.stderr):
            if stream is not None and not getattr(stream, "closed", True):
                try:
                    stream.close()
                except Exception:
                    pass
    for thread in threads[2:]:
        thread.join(timeout=0.15)

    if timed_out:
        _emit(
            {"type": "done", "authenticated": False, "masked_email": None, "reason": "授权超时，登录进程已终止"},
            target,
        )
        return False
    if cancelled:
        _emit(
            {"type": "done", "authenticated": False, "masked_email": None, "reason": "授权已取消，登录进程已终止"},
            target,
        )
        return False

    output_text = "".join(captured)
    returncode = proc.poll()
    if returncode is None:
        try:
            returncode = proc.wait(timeout=1.0)
        except Exception:
            _terminate_process(proc)
            returncode = proc.poll()
    if returncode is None:
        returncode = 1
    authenticated, email = _analyze_auth_text(output_text, returncode)
    probe = status_probe if status_probe is not None else probe_auth_status
    probed_masked = None
    if authenticated is None or (authenticated and not email):
        try:
            probed = probe(binary) or {}
        except Exception:
            probed = {}
        if probed.get("authenticated"):
            authenticated = True
            probe_email = probed.get("masked_email") if "masked_email" in probed else probed.get("email")
            if not email and isinstance(probe_email, str) and probe_email.strip():
                if "***" in probe_email:
                    probed_masked = probe_email.strip()
                else:
                    email = probe_email
        elif authenticated is None:
            authenticated = False
    is_authenticated = bool(authenticated) and returncode == 0
    masked = (mask_email(email) if is_authenticated else None) or (probed_masked if is_authenticated else None)
    reason = "授权完成" if is_authenticated else "授权未完成，请重新尝试"
    _emit(
        {"type": "done", "authenticated": is_authenticated, "masked_email": masked, "reason": reason},
        target,
    )
    return is_authenticated


def _run_readonly_json(binary, args, timeout=READONLY_TIMEOUT, raw_text=False):
    try:
        proc = subprocess.run(
            [str(binary), "readonly", *list(args), "--json"],
            capture_output=True,
            text=True,
            encoding="utf-8-sig",
            errors="replace",
            timeout=timeout,
            creationflags=_creationflags(),
        )
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError("只读请求超时") from exc
    except OSError as exc:
        raise RuntimeError("gsheets 无法执行") from exc
    if proc.returncode != 0:
        raise RuntimeError("只读请求失败")
    if raw_text:
        return proc.stdout
    parsed = _json_from_text(proc.stdout)
    if parsed is None:
        raise RuntimeError("只读返回不是有效 JSON")
    return parsed


def _check_one_sheet(binary, sheet_id, tab, cell_range):
    if not sheet_id or not str(sheet_id).strip():
        return {"ok": False, "reason": "缺少表格 ID"}
    if not sheet_id_valid(sheet_id):
        return {"ok": False, "reason": "表格 ID 格式异常"}
    stdout_info = None
    try:
        stdout_info = _run_readonly_json(binary, ["info", str(sheet_id).strip()])
        if not isinstance(stdout_info, dict):
            raise RuntimeError("元数据结构异常")
        sheets = stdout_info.get("sheets")
        if not isinstance(sheets, list) or not sheets:
            raise RuntimeError("元数据缺少工作表")
        properties = stdout_info.get("properties")
        title = properties.get("title") if isinstance(properties, dict) else None
    except RuntimeError as exc:
        return {"ok": False, "reason": str(exc)}
    try:
        raw_text = _run_readonly_json(
            binary,
            ["read", str(sheet_id).strip(), f"'{tab}'!{cell_range}", "--value-render-option", "FORMATTED_VALUE"],
            raw_text=True,
        )
        try:
            values = parse_gsheets_read_payload(raw_text)
        except ValueError as exc:
            raise RuntimeError(f"只读返回格式异常（{exc}）") from None
        if not values:
            raise RuntimeError("首行为空")
        first_row = values[0] if isinstance(values[0], list) else []
        if not any(str(cell).strip() for cell in first_row):
            raise RuntimeError("首行为空")
    except RuntimeError as exc:
        return {"ok": False, "reason": str(exc)}
    return {
        "ok": True,
        "reason": "只读连接正常",
        "title": title if isinstance(title, str) else "",
        "sheets": len(sheets),
        "first_row": [str(cell) for cell in first_row[:20]],
    }


def test_sheets(binary, inventory_sheet_id="", loss_sheet_id=""):
    """Read spreadsheet metadata and first headers; never calls mutate."""
    if not binary:
        missing = {"ok": False, "reason": "未找到 gsheets 可执行文件"}
        return {
            "ok": False,
            "inventory_ok": False,
            "loss_ok": False,
            "details": {"inventory": dict(missing), "loss": dict(missing)},
        }
    inventory = _check_one_sheet(binary, inventory_sheet_id, "01_SKU字典", "A1:I1")
    loss = _check_one_sheet(binary, loss_sheet_id, "01_每日大盘流水", "A1:L1")
    return {
        "ok": bool(inventory.get("ok") and loss.get("ok")),
        "inventory_ok": bool(inventory.get("ok")),
        "loss_ok": bool(loss.get("ok")),
        "details": {"inventory": inventory, "loss": loss},
    }


def main(argv=None):
    _ensure_utf8_stdio()
    parser = argparse.ArgumentParser(description="Portable gsheets discovery, OAuth login bridge, and read-only checks")
    parser.add_argument("--action", choices=("status", "login", "test-sheets"), required=True)
    parser.add_argument("--gsheets-bin", default=None)
    parser.add_argument("--inventory-sheet-id", default="")
    parser.add_argument("--loss-sheet-id", default="")
    parser.add_argument("--timeout", type=float, default=300.0, help="OAuth callback wait timeout in seconds")
    args = parser.parse_args(argv)

    binary = locate_binary(args.gsheets_bin)
    if args.action == "status":
        status = probe_status(args.gsheets_bin)
        status["binary_path"] = None
        _emit(status)
        return 0
    if args.action == "login":
        if not binary:
            _emit(
                {"type": "done", "authenticated": False, "masked_email": None, "reason": "未找到 gsheets 可执行文件"},
                sys.stdout,
            )
            return 1
        ok = run_login(binary, input_stream=sys.stdin, output=sys.stdout, timeout=args.timeout)
        return 0 if ok else 1
    if not binary:
        result = {
            "ok": False,
            "inventory_ok": False,
            "loss_ok": False,
            "details": {
                "inventory": {"ok": False, "reason": "未找到 gsheets 可执行文件"},
                "loss": {"ok": False, "reason": "未找到 gsheets 可执行文件"},
            },
        }
    else:
        result = test_sheets(binary, args.inventory_sheet_id, args.loss_sheet_id)
    for item in result["details"].values():
        item.pop("first_row", None)
        item.pop("title", None)
    _emit(result)
    return 0 if result.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
