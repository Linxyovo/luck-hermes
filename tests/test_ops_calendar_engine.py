import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from engine import ops_calendar_engine as cal


def item(name="【上新筹备】模拟新品", **fields):
    return {"date":"2026-12-24","time":"9:00","title":name,"note":"核对",**fields}


class CalendarDouble:
    def __init__(self):
        self.calendars=[dict(id="secondary",summary=cal.DEFAULT_NAME,accessRole="owner")]
        self.events=[]
        self.calls=[]

    def pages(self,path,**opts):
        if path=="users/me/calendarList":
            return self.calendars
        assert path=="calendars/secondary/events" and "timeMin" in opts and "timeMax" in opts
        return self.events

    def request(self,verb,path,**opts):
        assert path.startswith("calendars/secondary/events") and "attendees" not in opts["json"]
        self.calls.append((verb,path,opts))
        if verb=="POST":
            self.events.append(opts["json"])
        else:
            self.events[0].update(opts["json"])


class DraftTests(unittest.TestCase):
    def test_table_json(self):
        draft="| 日期 | 时间 | 标题 | 动作备注 |\n|---|---|---|---|\n|2026/12/24|9:00|[明日上新]测试|核对|"
        rows=cal.parse(draft)
        self.assertEqual(rows,cal.parse(json.dumps([item("【明日上新】测试")])))
        self.assertEqual((rows[0]["duration"],rows[0]["timezone"]),(30,"Asia/Shanghai"))
        with self.assertRaises(ValueError):
            cal.parse(json.dumps([item(date="2026-02-30")]))

    def test_blocked_even_if_selected(self):
        for bad in (*cal.FORBIDDEN,"自然消耗下市"):
            text=json.dumps([item(note=bad,selected=True)])
            row=cal.parse(text)[0]
            self.assertTrue(row["blocked"] and not row["selected"])
            with self.assertRaises(ValueError):
                cal.parse(text,True)

    def test_delist(self):
        self.assertTrue(cal.normalize(item(note="自然消耗下市，不转一刀切"))["blocked"])
        self.assertTrue(cal.normalize(item("【下市清库】模拟（一刀切）"))["warning"])
        for phrase in ["转一刀切","一刀切下市"]:
            r=cal.normalize(item("【下市清库】模拟（全国）",note="自然消耗下市"+phrase))
            self.assertFalse(r["blocked"] or r["warning"])
        self.assertEqual(cal.normalize(item("下市清库：测试"))["warning"],"缺少下市地区括号标注")

    def test_ics(self):
        r=cal.normalize(item(time="23:50",note="很长的中文说明"*14+",;"))
        with tempfile.TemporaryDirectory() as tmp:
            dest=Path(tmp)/"draft.ics"
            subprocess.run([sys.executable,"-B","-I","-X","utf8",cal.__file__,"--action","export-ics",
                            "--output",str(dest)],input=json.dumps([r,item(selected=False)]).encode(),
                           check=True,capture_output=True)
            raw=dest.read_bytes()
        self.assertTrue(all(len(line)<=75 for line in raw.split(b"\r\n")))
        text=raw.decode().replace("\r\n ","")
        self.assertIn("DTEND;TZID=Asia/Shanghai:20261225T002000",text)
        self.assertIn("BEGIN:VALARM",text)
        self.assertNotIn("ATTENDEE",text)
        self.assertEqual(text.count("BEGIN:VEVENT"),1)
        self.assertIn("UID:"+cal.identity(cal.normalize(item())),text)
        with self.assertRaises(ValueError):
            cal.normalize(item(note="\r\nATTENDEE:bad"))

    def test_calendar_authorization(self):
        with patch.dict(os.environ,{},clear=True),self.assertRaisesRegex(cal.State,"auth_required"):
            cal.Calendar()
        for forbidden in [[],[dict(summary=cal.DEFAULT_NAME,id="primary",accessRole="owner")],
                          [dict(summary=cal.DEFAULT_NAME,id="other",primary=True,accessRole="writer")]]:
            api=CalendarDouble()
            api.calendars=forbidden
            with self.assertRaisesRegex(cal.State,"calendar_not_found"):
                cal.synchronize(api,cal.DEFAULT_NAME,[cal.normalize(item())])
            self.assertFalse(api.calls)

    def test_create_update_repeat_and_move(self):
        api=CalendarDouble()
        def sync(**overrides):
            return cal.synchronize(api,cal.DEFAULT_NAME,[cal.normalize(item(**overrides))])
        self.assertEqual(sync()["created"],1)
        self.assertEqual(sync()["skipped"],1)
        self.assertEqual(sync(time="18:00")["updated"],1)
        self.assertEqual(sync(changed=True,date="2026-12-29")["updated"],1)
        self.assertEqual([r[0] for r in api.calls],["POST","PATCH","PATCH"])
        self.assertTrue(api.calls[-1][1].endswith(api.events[0]["id"]))
        api.events[0]["attendees"]=[{}]
        self.assertEqual(sync(changed=True)["skipped"],1)
        self.assertEqual(len(api.calls),3)

    def test_ambiguous_calendar_or_event(self):
        api=CalendarDouble()
        api.calendars*=2
        with self.assertRaisesRegex(cal.State,"calendar_not_found"):
            cal.target(api,cal.DEFAULT_NAME)
        api.calendars.pop()
        api.events=[dict(summary=item()["title"],id=str(i),start={"date":"2026-12-24"}) for i in range(2)]
        result=cal.synchronize(api,cal.DEFAULT_NAME,[cal.normalize(item())])
        self.assertEqual(result["skipped"],1)
        self.assertFalse(api.calls)

    def test_auth_required_sub_diagnostic_codes(self):
        with patch.dict(os.environ,{},clear=True):
            with self.assertRaises(cal.State) as cm:
                cal.Calendar()
            self.assertEqual((cm.exception.status, cm.exception.reason_code), ("auth_required", "env_missing"))

        import builtins
        real_import = builtins.__import__
        def deny_google(name, *args, **kwargs):
            if name.startswith("google."):
                raise ImportError("mock missing google-auth")
            return real_import(name, *args, **kwargs)
        with patch.dict(os.environ, {"HERMES_CALENDAR_OAUTH": r"C:\secret\cal.json"}, clear=True):
            with patch.object(builtins, "__import__", side_effect=deny_google):
                with self.assertRaises(cal.State) as cm:
                    cal.Calendar()
            self.assertEqual((cm.exception.status, cm.exception.reason_code), ("auth_required", "dep_missing"))
            self.assertNotIn("secret", str(cm.exception))

        class FakeCreds:
            @staticmethod
            def from_authorized_user_file(_path):
                raise ValueError(r"C:\secret\cal.json invalid")
        fake_oauth_mod = type("M", (), {"Credentials": FakeCreds})
        fake_transport_mod = type("M", (), {"AuthorizedSession": lambda c: c})
        with patch.dict(os.environ, {"HERMES_CALENDAR_OAUTH": r"C:\secret\cal.json"}, clear=True):
            with patch.dict(sys.modules, {
                "google": type("M", (), {}),
                "google.oauth2": type("M", (), {}),
                "google.oauth2.credentials": fake_oauth_mod,
                "google.auth": type("M", (), {}),
                "google.auth.transport": type("M", (), {}),
                "google.auth.transport.requests": fake_transport_mod,
            }):
                with self.assertRaises(cal.State) as cm:
                    cal.Calendar()
            self.assertEqual((cm.exception.status, cm.exception.reason_code), ("auth_required", "token_invalid"))
            self.assertNotIn("secret", str(cm.exception))

        api=CalendarDouble()
        api.calendars=[dict(id="secondary",summary=cal.DEFAULT_NAME,accessRole="reader")]
        with self.assertRaises(cal.State) as cm:
            cal.target(api, cal.DEFAULT_NAME)
        self.assertEqual((cm.exception.status, cm.exception.reason_code), ("auth_required", "scope_missing"))

        fake_cal = cal.Calendar.__new__(cal.Calendar)
        class FakeResp:
            def __init__(self, code): self.status_code = code
            def json(self): return {}
        fake_cal.client = type("C", (), {"request": lambda *_a, **_kw: FakeResp(403)})()
        with self.assertRaises(cal.State) as cm:
            fake_cal.request("GET", "users/me/calendarList")
        self.assertEqual(cm.exception.reason_code, "scope_missing")
        fake_cal.client = type("C", (), {"request": lambda *_a, **_kw: FakeResp(401)})()
        with self.assertRaises(cal.State) as cm:
            fake_cal.request("GET", "users/me/calendarList")
        self.assertEqual(cm.exception.reason_code, "token_invalid")
