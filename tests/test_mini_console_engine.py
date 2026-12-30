import datetime
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

from engine import mini_console_engine as mini


class FakeOss:
    """Pure in-memory OSS double for offline unit testing."""

    def __init__(self):
        self.objects: dict[str, bytes] = {}
        self.deleted_keys: list[str] = []
        self.ops: list[tuple[str, str]] = []

    def get_object(self, key: str):
        clean = key.lstrip("/")
        if clean not in self.objects:
            return None, {}
        return self.objects[clean], {}

    def get_json(self, key: str):
        body, _ = self.get_object(key)
        if body is None:
            return None
        return json.loads(body.decode("utf-8"))

    def put_object(self, key: str, data: bytes, content_type: str = "", extra_headers: dict | None = None):
        clean = key.lstrip("/")
        if extra_headers and extra_headers.get("x-oss-forbid-overwrite") == "true" and clean in self.objects:
            import urllib.error

            raise urllib.error.HTTPError("https://mock.invalid/" + clean, 409, "Conflict", {}, None)
        self.objects[clean] = bytes(data)
        self.ops.append(("put", clean))
        return {
            "status": 200,
            "key": clean,
            "size": len(data),
            "sha256": mini.sha256_bytes(data),
            "etag": "mock",
        }

    def put_json(self, key: str, obj, compact: bool = True, extra_headers: dict | None = None):
        raw = (
            json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            if compact
            else json.dumps(obj, ensure_ascii=False, indent=2).encode("utf-8")
        )
        return self.put_object(key, raw, extra_headers=extra_headers)

    def delete_object(self, key: str) -> bool:
        clean = key.lstrip("/")
        self.deleted_keys.append(clean)
        self.ops.append(("delete", clean))
        return self.objects.pop(clean, None) is not None

    def list_objects(self, prefix: str = "", max_keys: int = 1000):
        return sorted(k for k in self.objects if k.startswith(prefix))


def create_synthetic_xlsx(path: Path, rows: list[list[str]], sheet_name: str = mini.TARGET_SHEET_NAME) -> None:
    """Create a minimal valid OOXML .xlsx workbook using only stdlib zipfile."""
    strings: list[str] = []
    str_idx: dict[str, int] = {}

    def intern(val: str) -> int:
        if val not in str_idx:
            str_idx[val] = len(strings)
            strings.append(val)
        return str_idx[val]

    def xml_escape(text: str) -> str:
        return (
            text.replace("&", "&amp;")
            .replace("<", "&lt;")
            .replace(">", "&gt;")
            .replace('"', "&quot;")
        )

    def col_letter(i: int) -> str:
        res = ""
        n = i + 1
        while n:
            n, rem = divmod(n - 1, 26)
            res = chr(ord("A") + rem) + res
        return res

    sheet_rows_xml = []
    for r_idx, row in enumerate(rows, start=1):
        cells = []
        for c_idx, val in enumerate(row):
            if val is None or val == "":
                continue
            ref = f"{col_letter(c_idx)}{r_idx}"
            si = intern(str(val))
            cells.append(f'<c r="{ref}" t="s"><v>{si}</v></c>')
        sheet_rows_xml.append(f'<row r="{r_idx}">{"".join(cells)}</row>')

    ss_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        + "".join(f"<si><t>{xml_escape(s)}</t></si>" for s in strings)
        + "</sst>"
    )
    wb_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
        f'<sheets><sheet name="{xml_escape(sheet_name)}" sheetId="1" r:id="rId1"/></sheets>'
        "</workbook>"
    )
    rels_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>'
        "</Relationships>"
    )
    ws_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        f'<sheetData>{"".join(sheet_rows_xml)}</sheetData>'
        "</worksheet>"
    )

    with zipfile.ZipFile(str(path), "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("xl/workbook.xml", wb_xml.encode("utf-8"))
        zf.writestr("xl/_rels/workbook.xml.rels", rels_xml.encode("utf-8"))
        zf.writestr("xl/sharedStrings.xml", ss_xml.encode("utf-8"))
        zf.writestr("xl/worksheets/sheet1.xml", ws_xml.encode("utf-8"))


class MiniConsoleEngineTests(unittest.TestCase):
    def test_short_cdk_format_alphabet_and_legacy_compatibility(self):
        forbidden = set("0O1IL")
        for _ in range(150):
            code = mini.generate_short_cdk()
            self.assertRegex(code, r"^[A-Z2-9]{3}-[A-Z2-9]{3}$")
            self.assertFalse(forbidden.intersection(code), code)
            self.assertTrue(mini.is_valid_cdk_format(code))
            self.assertEqual(mini.mask_cdk(code), f"{code[:3]}-***")

        legacy = "LHM-ABCD-EFGH-JKLM"
        self.assertTrue(mini.is_valid_cdk_format(legacy))
        self.assertEqual(mini.mask_cdk(legacy), "LHM-ABCD-****-JKLM")
        self.assertFalse(mini.is_valid_cdk_format("BAD"))

        oss = FakeOss()
        svc = mini.MiniLicenseService(uploader=oss, reader=oss)
        created = svc.generate_cdk(cdk_type="single", ttl="7d", note="示范门店")
        self.assertRegex(created["cdk"], mini.SHORT_CDK_RE)
        self.assertEqual(created["status"], "unused")
        self.assertIsNotNone(created["expires_at"])

        # Legacy LHM code stored in OSS can still be listed & revoked cleanly
        legacy_hash = mini.sha256_hex(mini.normalize_cdk(legacy))
        oss.put_json(
            f"admin/codes/{legacy_hash}.json",
            {
                "cdk_hash": legacy_hash,
                "cdk": legacy,
                "cdk_display": mini.mask_cdk(legacy),
                "type": "single",
                "status": "unused",
                "note": "历史码",
                "created_at": "2026-12-01T00:00:00Z",
                "expires_at": None,
                "consumed_by_device": None,
                "consumed_at": None,
            },
        )
        listed = svc.list_licenses()
        self.assertEqual(len(listed["codes"]), 2)
        revoked = svc.revoke_code(legacy_hash)
        self.assertEqual(revoked["status"], "revoked")

    def test_delete_devices_fail_closed_gate(self):
        oss = FakeOss()
        oss.put_json(
            "admin/devices/dev_active_01.json",
            {
                "device_id": "dev_active_01",
                "store_name": "测试门店甲",
                "status": "active",
                "token_hash": "secret-token-hash",
            },
        )
        oss.put_json(
            "admin/devices/dev_revoked_01.json",
            {
                "device_id": "dev_revoked_01",
                "store_name": "测试门店乙",
                "status": "revoked",
                "token_hash": "secret-token-hash-2",
            },
        )
        oss.put_json(
            "admin/devices/dev_revoked_02.json",
            {
                "device_id": "dev_revoked_02",
                "store_name": "测试门店丙",
                "status": "revoked",
                "token_hash": "secret-token-hash-3",
            },
        )
        svc = mini.MiniLicenseService(uploader=oss, reader=oss)

        # list_licenses must strip token_hash
        listed = svc.list_licenses()
        self.assertTrue(all("token_hash" not in d for d in listed["devices"]))

        # Mixed selection: MUST abort entire batch and delete ZERO objects
        with self.assertRaises(mini.MiniError) as cm:
            svc.delete_devices(["dev_revoked_01", "dev_active_01"])
        self.assertEqual(cm.exception.code, "DELETE_BLOCKED_UNREVOKED")
        self.assertIn("测试门店甲", cm.exception.message)
        self.assertEqual(cm.exception.extra.get("unrevoked_stores"), ["测试门店甲"])
        self.assertEqual(oss.deleted_keys, [])
        self.assertIn("admin/devices/dev_revoked_01.json", oss.objects)

        # Missing device in batch: MUST abort entire batch and delete ZERO objects
        with self.assertRaises(mini.MiniError) as cm2:
            svc.delete_devices(["dev_revoked_01", "dev_missing_99"])
        self.assertEqual(cm2.exception.code, "DELETE_BLOCKED_MISSING")
        self.assertEqual(oss.deleted_keys, [])

        # All revoked: deletes every selected device
        res = svc.delete_devices(["dev_revoked_01", "dev_revoked_02"])
        self.assertEqual(res["count"], 2)
        self.assertNotIn("admin/devices/dev_revoked_01.json", oss.objects)
        self.assertNotIn("admin/devices/dev_revoked_02.json", oss.objects)
        self.assertIn("admin/devices/dev_active_01.json", oss.objects)

    def test_rename_device_updates_store_name_and_validates_bounds(self):
        oss = FakeOss()
        original_doc = {
            "device_id": "dev_rename_01",
            "store_name": "原示范门店",
            "status": "active",
            "token_hash": "keep-secret-token-hash",
            "cdk_hash": "a" * 64,
            "cdk_display": "K7P-***",
            "cdk_type": "single",
            "activated_at": "2026-12-28T08:00:00Z",
            "last_seen_at": "2026-12-29T10:00:00Z",
        }
        oss.put_json("admin/devices/dev_rename_01.json", original_doc)
        svc = mini.MiniLicenseService(uploader=oss, reader=oss)

        # Normal rename (with outer whitespace trimmed): preserves token_hash/status/cdk_*/activated_at
        renamed = svc.rename_device("dev_rename_01", "  新示范门店A  ")
        self.assertEqual(renamed["store_name"], "新示范门店A")
        self.assertEqual(renamed["status"], "active")
        self.assertNotIn("token_hash", renamed)
        stored = oss.get_json("admin/devices/dev_rename_01.json")
        self.assertEqual(stored["store_name"], "新示范门店A")
        self.assertEqual(stored["token_hash"], "keep-secret-token-hash")
        self.assertEqual(stored["status"], "active")
        self.assertEqual(stored["cdk_hash"], "a" * 64)
        self.assertEqual(stored["cdk_display"], "K7P-***")
        self.assertEqual(stored["activated_at"], "2026-12-28T08:00:00Z")

        # Empty / whitespace-only name rejected Fail-Closed
        for bad in ("", "   ", "\t\n"):
            with self.assertRaises(mini.MiniError) as cm:
                svc.rename_device("dev_rename_01", bad)
            self.assertEqual(cm.exception.code, "INVALID_STORE_NAME")

        # Over 40 chars rejected Fail-Closed
        with self.assertRaises(mini.MiniError) as cm_long:
            svc.rename_device("dev_rename_01", "店" * 41)
        self.assertEqual(cm_long.exception.code, "INVALID_STORE_NAME")
        self.assertEqual(oss.get_json("admin/devices/dev_rename_01.json")["store_name"], "新示范门店A")

        # Missing device rejected Fail-Closed
        with self.assertRaises(mini.MiniError) as cm_missing:
            svc.rename_device("dev_missing_99", "有效门店名")
        self.assertEqual(cm_missing.exception.code, "DEVICE_NOT_FOUND")

    def test_xlsx_readonly_parse_overlay_merge_and_reset_keeps_xlsx_untouched(self):
        with tempfile.TemporaryDirectory() as tmp:
            xlsx = Path(tmp) / "recipes.xlsx"
            overrides = Path(tmp) / "mini_recipe_overrides.json"
            create_synthetic_xlsx(
                xlsx,
                [
                    ["大类", "饮品名称", "状态", "冰饮配方", "热/温饮配方", "备注"],
                    ["奶咖", "示范拿铁", "正常在售", "浓缩 1份｜牛乳 200ml｜冰块 满杯", "浓缩 1份｜热牛乳 240ml", "标准"],
                    ["新品", "示范新品抹茶", "本周上新", "抹茶液 40g｜牛乳 180ml", "无热饮", "摇匀"],
                ],
            )
            before_sha = hashlib.sha256(xlsx.read_bytes()).hexdigest()
            before_mtime = xlsx.stat().st_mtime_ns

            initial = mini.load_merged_recipes(str(xlsx), str(overrides))
            self.assertEqual(initial["total"], 2)
            self.assertEqual(initial["overridden_count"], 0)
            self.assertEqual(initial["recipes"][0]["cats"], ["拿铁"])
            self.assertEqual(initial["recipes"][1]["cats"], ["本周上新", "抹茶"])
            self.assertIsNone(initial["recipes"][1]["hot"])

            # Save non-destructive overlay
            edited = mini.save_recipe_override(
                str(xlsx),
                str(overrides),
                "示范拿铁",
                {"ice": ["浓缩1份", "奶200", "满冰"], "note": "精简版"},
            )
            self.assertEqual(edited["overridden_count"], 1)
            latte = edited["recipes"][0]
            self.assertTrue(latte["is_overridden"])
            self.assertEqual(latte["ice"], ["浓缩1份", "奶200", "满冰"])
            self.assertEqual(latte["note"], "精简版")
            self.assertEqual(latte["original"]["ice"], ["浓缩 1份", "牛乳 200ml", "冰块 满杯"])
            self.assertEqual(latte["original"]["note"], "标准")

            # Reverting back to original values automatically cleans up override key
            reverted = mini.save_recipe_override(
                str(xlsx),
                str(overrides),
                "示范拿铁",
                {"ice": latte["original"]["ice"], "note": "标准"},
            )
            self.assertEqual(reverted["overridden_count"], 0)
            self.assertEqual(mini.load_recipe_overrides(overrides), {})

            # Save again and reset explicitly
            mini.save_recipe_override(str(xlsx), str(overrides), "示范拿铁", {"note": "再改"})
            reset = mini.reset_recipe_override(str(xlsx), str(overrides), "示范拿铁")
            self.assertEqual(reset["overridden_count"], 0)
            self.assertFalse(reset["recipes"][0]["is_overridden"])

            # .xlsx MUST remain byte-for-byte and mtime untouched
            self.assertEqual(hashlib.sha256(xlsx.read_bytes()).hexdigest(), before_sha)
            self.assertEqual(xlsx.stat().st_mtime_ns, before_mtime)

    def test_push_store_sync_preserves_app_and_voices_and_verifies_readonly(self):
        with tempfile.TemporaryDirectory() as tmp:
            xlsx = Path(tmp) / "recipes.xlsx"
            overrides = Path(tmp) / "overrides.json"
            create_synthetic_xlsx(
                xlsx,
                [
                    ["大类", "饮品名称", "状态", "冰饮配方", "热/温饮配方", "备注"],
                    ["美式", "示范美式", "正常在售", "浓缩 2份｜冰水 220ml", "浓缩 2份｜热水 240ml", ""],
                ],
            )
            mini.save_recipe_override(str(xlsx), str(overrides), "示范美式", {"ice": ["2份浓缩", "220冰水"]})

            oss = FakeOss()
            existing_manifest = {
                "app": {"version": "2.1.0", "objectKey": "releases/app-2.1.0.zip", "sha256": "a" * 64},
                "voices": {"version": "1.0.0", "manifestObjectKey": "voices/voice_manifest.json", "packCount": 4},
                "sync": {"version": "old"},
            }
            oss.put_json("manifest.json", existing_manifest, compact=False)

            ops_cfg = mini.default_ops_config()
            ops_cfg["closingChecklist"] = [{"id": "cl_1", "text": "闭店检查项"}]

            res = mini.push_store_sync(
                keys_dir="",
                xlsx_path=str(xlsx),
                ops_config=ops_cfg,
                overrides_path=str(overrides),
                uploader=oss,
                reader=oss,
            )
            self.assertEqual(res["recipe_count"], 1)
            self.assertEqual(res["overridden_count"], 1)

            manifest_after = oss.get_json("manifest.json")
            self.assertEqual(manifest_after["app"], existing_manifest["app"])
            self.assertEqual(manifest_after["voices"], existing_manifest["voices"])
            self.assertEqual(manifest_after["sync"]["version"], res["version"])

            sync_doc = oss.get_json("data/store_sync.json")
            self.assertEqual(sync_doc["recipes"][0]["ice"], ["2份浓缩", "220冰水"])
            self.assertNotIn("is_overridden", sync_doc["recipes"][0])
            self.assertNotIn("original", sync_doc["recipes"][0])

            verify = mini.verify_cloud_readonly("", reader=oss)
            self.assertTrue(verify["ok"])
            self.assertEqual(verify["recipe_count"], 1)
            self.assertTrue(verify["has_app_node"])
            self.assertTrue(verify["has_voices_node"])

            # Tampered sync file fails closed
            oss.put_object("data/store_sync.json", b'{"tampered":true}')
            with self.assertRaises(mini.MiniError) as cm:
                mini.verify_cloud_readonly("", reader=oss)
            self.assertEqual(cm.exception.code, "SHA_MISMATCH")

    def test_voice_pack_list_upload_folder_and_zip_and_manifest_isolation(self):
        oss = FakeOss()
        base_manifest = {
            "updatedAt": "2026-12-28T09:00:00+08:00",
            "app": {"versionCode": 20101, "versionName": "2.1.1"},
            "sync": {"version": "2026.12.28.090000", "objectKey": "data/store_sync.json", "sha256": "a" * 64},
        }
        oss.put_json("manifest.json", base_manifest, compact=False)

        ffmpeg_calls: list[list[str]] = []

        def fake_ffmpeg_runner(cmd, **kwargs):
            ffmpeg_calls.append(list(cmd))
            # Output path is the final CLI argument
            out_path = Path(cmd[-1])
            out_path.write_bytes(b"ID3_NORMALIZED_MP3_BYTES")

            class _Proc:
                returncode = 0
                stderr = ""

            return _Proc()

        svc = mini.MiniVoiceService(
            uploader=oss,
            reader=oss,
            ffmpeg_finder=lambda: "mock-ffmpeg",
            runner=fake_ffmpeg_runner,
        )

        # Empty catalog before any uploads
        empty = svc.list_voice_packs()
        self.assertEqual(empty["packs"], [])
        self.assertTrue(empty["ffmpeg_available"])

        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)

            # 1) Folder upload with ffmpeg normalization
            folder = tmp_path / "pack_male"
            folder.mkdir()
            for fname in mini.REQUIRED_VOICE_FILES:
                (folder / fname).write_bytes(f"raw-{fname}".encode("utf-8"))

            res_folder = svc.upload_voice_pack(
                pack_id="male",
                name="沉稳男声",
                source_path=str(folder),
                subtitle="干脆清晰",
                normalize=True,
                now_dt=datetime.datetime(2026, 12, 30, 14, 10, 0, tzinfo=mini.BJ_TZ),
            )
            self.assertEqual(len(ffmpeg_calls), 14)
            self.assertTrue(all("loudnorm=I=-14:TP=-1.5:LRA=11" in c for c in ffmpeg_calls))
            self.assertTrue(res_folder["normalized"])
            self.assertEqual(res_folder["pack"]["id"], "male")
            self.assertEqual(res_folder["pack"]["desc"], "干脆清晰")
            self.assertEqual(res_folder["pack"]["zipObjectKey"], "voices/male.zip")
            self.assertEqual(res_folder["pack"]["fileCount"], 14)
            self.assertEqual(res_folder["preserved_nodes"], ["app", "sync"])

            # Verify flat 14-file output ZIP uploaded to OSS
            zip_bytes, _ = oss.get_object("voices/male.zip")
            self.assertIsNotNone(zip_bytes)
            with zipfile.ZipFile(Path(tmp) / "_check.zip", "w") as _:
                pass
            check_zip = tmp_path / "_check.zip"
            check_zip.write_bytes(zip_bytes)
            with zipfile.ZipFile(check_zip, "r") as zf:
                self.assertEqual(sorted(zf.namelist()), sorted(mini.REQUIRED_VOICE_FILES))
                self.assertEqual(zf.read("preview.mp3"), b"ID3_NORMALIZED_MP3_BYTES")

            # Verify manifest.json preserves app & sync verbatim and updates voices
            man_after = oss.get_json("manifest.json")
            self.assertEqual(man_after["app"], base_manifest["app"])
            self.assertEqual(man_after["sync"], base_manifest["sync"])
            self.assertEqual(man_after["voices"]["manifestObjectKey"], "voices/voice_manifest.json")
            self.assertEqual(man_after["voices"]["packCount"], 1)
            vm_raw, _ = oss.get_object("voices/voice_manifest.json")
            self.assertEqual(man_after["voices"]["sha256"], mini.sha256_bytes(vm_raw))

            # 2) ZIP upload (with single wrapper folder + macOS junk, no normalization)
            src_zip = tmp_path / "female_pack.zip"
            with zipfile.ZipFile(src_zip, "w") as zf:
                zf.writestr("__MACOSX/._preview.mp3", b"junk")
                for fname in mini.REQUIRED_VOICE_FILES:
                    zf.writestr(f"female_dir/{fname}", f"zip-{fname}".encode("utf-8"))

            svc_no_ff = mini.MiniVoiceService(uploader=oss, reader=oss, ffmpeg_finder=lambda: None)
            # Fail-Closed if normalize=True without ffmpeg
            with self.assertRaises(mini.MiniError) as cm_ff:
                svc_no_ff.upload_voice_pack("female", "清爽女声", str(src_zip), normalize=True)
            self.assertEqual(cm_ff.exception.code, "FFMPEG_NOT_FOUND")

            res_zip = svc_no_ff.upload_voice_pack(
                pack_id="female",
                name="清爽女声",
                source_path=str(src_zip),
                normalize=False,
                now_dt=datetime.datetime(2026, 12, 30, 14, 11, 0, tzinfo=mini.BJ_TZ),
            )
            self.assertFalse(res_zip["normalized"])
            self.assertEqual(len(res_zip["packs"]), 2)
            listed = svc_no_ff.list_voice_packs()
            self.assertEqual([p["id"] for p in listed["packs"]], ["male", "female"])
            self.assertFalse(listed["ffmpeg_available"])

            # 3) Missing MP3 files -> Fail-Closed with exact missing list
            incomplete = tmp_path / "incomplete"
            incomplete.mkdir()
            for fname in mini.REQUIRED_VOICE_FILES:
                if fname not in ("preview.mp3", "short_exp.mp3"):
                    (incomplete / fname).write_bytes(b"ok")
            oss_before_count = len(oss.objects)
            with self.assertRaises(mini.MiniError) as cm_missing:
                svc_no_ff.upload_voice_pack("badpack", "残缺包", str(incomplete), normalize=False)
            self.assertEqual(cm_missing.exception.code, "VOICE_FILES_MISSING")
            self.assertEqual(cm_missing.exception.extra.get("missing_files"), ["preview.mp3", "short_exp.mp3"])
            self.assertEqual(len(oss.objects), oss_before_count)

            # 4) Zip Slip rejected Fail-Closed
            evil_zip = tmp_path / "evil.zip"
            with zipfile.ZipFile(evil_zip, "w") as zf:
                zf.writestr("../preview.mp3", b"evil")
            with self.assertRaises(mini.MiniError) as cm_slip:
                svc_no_ff.upload_voice_pack("evil", "越界包", str(evil_zip), normalize=False)
            self.assertEqual(cm_slip.exception.code, "VOICE_ZIP_UNSAFE")

            # 5) Invalid pack_id rejected Fail-Closed
            for bad_id in ("Male", "a", "bad/id", "pack space"):
                with self.assertRaises(mini.MiniError) as cm_id:
                    svc_no_ff.upload_voice_pack(bad_id, "非法ID", str(folder), normalize=False)
                self.assertEqual(cm_id.exception.code, "INVALID_VOICE_ID")

    def test_voice_pack_delete_safe_order_and_missing_fail_closed(self):
        oss = FakeOss()
        base_manifest = {
            "updatedAt": "2026-12-28T09:00:00+08:00",
            "app": {"versionCode": 20101, "versionName": "2.1.1"},
            "sync": {"version": "2026.12.28.090000", "objectKey": "data/store_sync.json", "sha256": "b" * 64},
        }
        oss.put_json("manifest.json", base_manifest, compact=False)
        svc = mini.MiniVoiceService(uploader=oss, reader=oss, ffmpeg_finder=lambda: None)

        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp) / "src"
            folder.mkdir()
            for fname in mini.REQUIRED_VOICE_FILES:
                (folder / fname).write_bytes(b"mp3-bytes")
            svc.upload_voice_pack(
                "pack_a", "语音A", str(folder), normalize=False,
                now_dt=datetime.datetime(2026, 12, 30, 14, 20, 0, tzinfo=mini.BJ_TZ),
            )
            svc.upload_voice_pack(
                "pack_b", "语音B", str(folder), normalize=False,
                now_dt=datetime.datetime(2026, 12, 30, 14, 21, 0, tzinfo=mini.BJ_TZ),
            )

        oss.ops.clear()
        deleted = svc.delete_voice_pack(
            "pack_a", now_dt=datetime.datetime(2026, 12, 30, 14, 22, 0, tzinfo=mini.BJ_TZ)
        )
        # Strict anti-dangling sequence: voice_manifest -> manifest -> delete zip
        self.assertEqual(
            oss.ops,
            [
                ("put", "voices/voice_manifest.json"),
                ("put", "manifest.json"),
                ("delete", "voices/pack_a.zip"),
            ],
        )
        self.assertEqual(deleted["deleted_id"], "pack_a")
        self.assertEqual([p["id"] for p in deleted["packs"]], ["pack_b"])
        self.assertEqual(deleted["preserved_nodes"], ["app", "sync"])
        self.assertNotIn("voices/pack_a.zip", oss.objects)
        self.assertIn("voices/pack_b.zip", oss.objects)

        man_after = oss.get_json("manifest.json")
        self.assertEqual(man_after["app"], base_manifest["app"])
        self.assertEqual(man_after["sync"], base_manifest["sync"])
        self.assertEqual(man_after["voices"]["packCount"], 1)
        vm_raw, _ = oss.get_object("voices/voice_manifest.json")
        self.assertEqual(man_after["voices"]["sha256"], mini.sha256_bytes(vm_raw))

        # Deleting a non-existent pack_id fails closed without touching OSS
        oss.ops.clear()
        with self.assertRaises(mini.MiniError) as cm:
            svc.delete_voice_pack("pack_missing")
        self.assertEqual(cm.exception.code, "VOICE_PACK_NOT_FOUND")
        self.assertEqual(oss.ops, [])

    def test_sqlite_recipe_bridge_preserves_ice_hot_and_all_four_statuses(self):
        with tempfile.TemporaryDirectory() as tmp:
            bridge = Path(tmp) / "mini_sqlite_recipes.json"
            overrides = Path(tmp) / "mini_recipe_overrides.json"
            bridge.write_text(
                json.dumps(
                    {
                        "schema_version": "1.0",
                        "updated_at": "2026-12-30T10:00:00Z",
                        "recipes": [
                            {
                                "name": "示范白桃拿铁",
                                "raw_cat": "拿铁",
                                "status": "new",
                                "ice": ["白桃2泵", "奶200", "浓缩2"],
                                "hot": ["白桃2泵", "热奶240", "浓缩2"],
                                "note": "新品优先推",
                            },
                            {
                                "name": "示范柚子冷萃",
                                "raw_cat": "冰茶",
                                "status": "natural_delist",
                                "ice": ["柚子25g", "冷萃180"],
                                "hot": None,
                                "note": "清完下架",
                            },
                            {
                                "name": "示范桂花拿铁",
                                "raw_cat": "拿铁",
                                "status": "hard_delist",
                                "ice": ["桂花2泵", "奶200"],
                                "hot": ["桂花2泵", "热奶240"],
                                "note": "一刀切",
                            },
                        ],
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )
            # 1) Works directly with empty xlsx_path (SQLite-only workflow)
            merged = mini.load_merged_recipes("", str(overrides), str(bridge))
            self.assertEqual(merged["total"], 3)
            by_name = {r["name"]: r for r in merged["recipes"]}
            self.assertEqual(by_name["示范白桃拿铁"]["status"], "new")
            self.assertEqual(by_name["示范白桃拿铁"]["hot"], ["白桃2泵", "热奶240", "浓缩2"])
            self.assertEqual(by_name["示范柚子冷萃"]["status"], "natural_delist")
            self.assertIsNone(by_name["示范柚子冷萃"]["hot"])
            self.assertEqual(by_name["示范桂花拿铁"]["status"], "hard_delist")
            self.assertIn("本周上新", by_name["示范白桃拿铁"]["cats"])

            # 2) store_sync.json payload preserves ice/hot/note and all statuses
            payload, ov_count = mini.build_store_sync_payload(
                "", mini.default_ops_config(), str(overrides), str(bridge)
            )
            self.assertEqual(ov_count, 0)
            p_by_name = {r["name"]: r for r in payload["recipes"]}
            self.assertEqual(p_by_name["示范白桃拿铁"]["hot"], ["白桃2泵", "热奶240", "浓缩2"])
            self.assertEqual(p_by_name["示范桂花拿铁"]["status"], "hard_delist")
            self.assertEqual(p_by_name["示范柚子冷萃"]["status"], "natural_delist")

            # 3) Inline override in Mini Console still layers cleanly on top of SQLite bridge
            updated = mini.save_recipe_override(
                "", str(overrides), "示范白桃拿铁", {"note": "吧台微调"}, str(bridge)
            )
            self.assertEqual(updated["overridden_count"], 1)
            self.assertEqual(
                next(r for r in updated["recipes"] if r["name"] == "示范白桃拿铁")["note"],
                "吧台微调",
            )

    def test_cli_isolated_mode_fail_closed_json(self):
        proc = subprocess.run(
            [sys.executable, "-I", "-B", "-X", "utf8", mini.__file__, "--action", "delete_devices"],
            input=json.dumps({"device_ids": []}),
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=False,
        )
        self.assertEqual(proc.returncode, 1)
        data = json.loads(proc.stdout)
        self.assertEqual(data["ok"], False)
        self.assertEqual(data["code"], "EMPTY_SELECTION")


if __name__ == "__main__":
    unittest.main()
