"""Weekly drafts. Only sync-google may write, and only to one writable secondary calendar."""
import argparse
import hashlib
import json
import os
import re
import sys
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import quote

ZONE = "Asia/Shanghai"
LOCAL = timezone(timedelta(hours=8))
PREFIXES = ("上新筹备", "明日上新", "下市清库", "事务截止")
CHANGE = "[日期变更]"
FORBIDDEN = ("线上考试", "线上学习", "配方背诵", "配方验收", "验收通关")
DEFAULT_NAME = "Luck-运营事务"


def records(text):
    text = re.sub(r"^```(?:json|markdown|md)?\s*|\s*```$", "", text.strip(), flags=re.I)
    if text.startswith("["):
        return json.loads(text)
    fields = {"日期":"date", "时间":"time", "开始时间":"time", "标题":"title", "事项":"title",
              "动作":"note", "备注":"note", "动作备注":"note", "极简动作备注":"note",
              "类型":"type", "原日期":"old_date", "变更":"changed"}
    rows, header = [], None
    for line in text.splitlines():
        if "|" not in line:
            continue
        parts = [c.strip().replace("**", "").replace(r"\|", "|")
                 for c in re.split(r"(?<!\\)\|", line.strip().strip("|"))]
        names = [fields.get(k, k) for k in parts]
        if {"date","time","title"} <= set(names):
            header = names
        elif header and not all(re.fullmatch(r":?-+:?", c) for c in parts):
            if len(header) != len(parts):
                raise ValueError("草稿表列数不符，请核对分隔符")
            rows.append(dict(zip(header, parts)))
    return rows


def normalize(row):
    if not isinstance(row, dict):
        raise ValueError("草稿行须为对象")
    def field(key, alias):
        v = row.get(key, row.get(alias, "")) or ""
        if not isinstance(v, str) or len(v) > 800 or re.search(r"[\x00-\x1f\x7f]", v):
            raise ValueError("草稿字段过长或含控制字符")
        return v.strip()
    day = field("date","日期").replace("/", "-")
    clock = field("time","时间").replace("：", ":")
    try:
        start = datetime.strptime(day+" "+clock,"%Y-%m-%d %H:%M")
    except ValueError:
        raise ValueError("日期或时间无效，请填写 YYYY-MM-DD 与 HH:mm") from None
    title = field("title","标题")
    note = field("note","备注") or field("action","动作") or field("动作备注","极简动作备注")
    old = field("old_date","原日期")
    if old:
        old = date.fromisoformat(old).isoformat()
    joined = title+" "+note
    changed = bool(old or re.search(r"[\[【]日期变更[\]】]", joined) or row.get("changed") in (True,"是",CHANGE))
    title = re.sub(r"[\[【]日期变更[\]】]", "", title).strip()
    kind = field("type","类型").strip("【】[]")
    if kind in PREFIXES and not any(k in title[:5] for k in PREFIXES):
        title = "【"+kind+"】"+title
    m = re.fullmatch(r"[\[【]?(上新筹备|明日上新|下市清库|事务截止)[\]】]?\s*[:：\-]?\s*(.*)",title)
    flat = re.sub(r"\s+", "", joined)
    reasons = [x for x in FORBIDDEN if x in flat]
    if "自然消耗下市" in flat and not re.search(r"(?<![不未])转一刀切|(?<![非不未])一刀切下市",flat):
        reasons.append("自然消耗下市")
    if not m or not m[2]:
        if not reasons:
            raise ValueError("请使用四类标准标题前缀并填写主题")
    else:
        title = "【"+m[1]+"】"+m[2]
    warning = ""
    regions = re.findall(r"[（(]([^()（）]+)[)）]", title)
    if title.startswith("【下市清库】") and not any(re.search("[\u4e00-\u9fff]",v) and
        not re.search(r"一刀切|清库|下市|待补|待定|仅剩|日期变更",v) for v in regions):
        warning = "缺少下市地区括号标注"
    return dict(date=start.date().isoformat(), time=start.strftime("%H:%M"), title=title+(CHANGE if changed else ""),
                note=note, timezone=ZONE, duration=30, changed=changed, old_date=old, warning=warning,
                blocked=bool(reasons), reason="、".join(reasons), selected=not reasons and row.get("selected",True) is True)


def topic(title):
    return re.sub(r"\s+","",title.replace(CHANGE,"").replace("【日期变更】",""))


def parse(text, confirmed=False):
    data = records(text)
    if not isinstance(data,list) or not 1 <= len(data) <= 200:
        raise ValueError("需要 1–200 条 Markdown 表格或 JSON 草稿")
    rows, seen = [], set()
    for i, item in enumerate(data,1):
        if confirmed and (not isinstance(item,dict) or item.get("selected") is not True):
            continue
        try:
            row = normalize(item)
        except ValueError as e:
            raise ValueError(f"第 {i} 行：{e}") from None
        if confirmed:
            if row["blocked"]:
                raise ValueError(f"第 {i} 行触发红线，请重新质检")
            key = row["date"],topic(row["title"])
            if key in seen:
                raise ValueError("同日同主题重复，请取消重复项")
            seen.add(key)
        rows.append(row)
    if not rows:
        raise ValueError("未勾选可落盘的日历项")
    return rows


def times(row):
    start = datetime.fromisoformat(row["date"]+"T"+row["time"]).replace(tzinfo=LOCAL)
    return start, start+timedelta(minutes=30)


def identity(r):
    return hashlib.sha256((r["date"]+"|"+topic(r["title"])).encode()).hexdigest()


def ics(rows):
    def escape(s):
        return s.replace("\\","\\\\").replace(",","\\,").replace(";","\\;")
    def fold(s):
        parts = [""]
        for char in s:
            if len((parts[-1]+char).encode()) > 75:
                parts.append(" ")
            parts[-1] += char
        return "\r\n".join(parts)
    lines = ["BEGIN:VCALENDAR","VERSION:2.0","PRODID:-//Luck Hermes//Operations//ZH","CALSCALE:GREGORIAN",
             "BEGIN:VTIMEZONE","TZID:"+ZONE,"BEGIN:STANDARD","DTSTART:19700101T000000",
             "TZOFFSETFROM:+0800","TZOFFSETTO:+0800","TZNAME:CST","END:STANDARD","END:VTIMEZONE"]
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    for row in rows:
        start,end = times(row)
        lines += ["BEGIN:VEVENT","UID:"+identity(row)+"@hermes.local","DTSTAMP:"+stamp,
                  "DTSTART;TZID="+ZONE+start.strftime(":%Y%m%dT%H%M%S"),
                  "DTEND;TZID="+ZONE+end.strftime(":%Y%m%dT%H%M%S"),
                  "SUMMARY:"+escape(row["title"]),"DESCRIPTION:"+escape(row["note"]),
                  "BEGIN:VALARM","TRIGGER:-PT15M","ACTION:DISPLAY","DESCRIPTION:"+escape(row["title"]),
                  "END:VALARM","END:VEVENT"]
    return ("\r\n".join(map(fold,lines+["END:VCALENDAR"]))+"\r\n").encode("utf8")


class State(Exception):
    def __init__(self, status, reason_code=""):
        super().__init__(status)
        self.status = status
        self.reason_code = reason_code


class Calendar:
    def __init__(self):
        file = os.getenv("HERMES_CALENDAR_OAUTH")
        if not file:
            raise State("auth_required", "env_missing")
        try:
            from google.oauth2.credentials import Credentials
            from google.auth.transport.requests import AuthorizedSession
        except ImportError:
            raise State("auth_required", "dep_missing") from None
        try:
            self.client = AuthorizedSession(Credentials.from_authorized_user_file(file))
        except Exception:
            raise State("auth_required", "token_invalid") from None

    def request(self, method, path, **options):
        try:
            r = self.client.request(method,"https://www.googleapis.com/calendar/v3/"+path,
                                    timeout=20,allow_redirects=False,**options)
        except Exception as e:
            if type(e).__name__ == "RefreshError":
                raise State("auth_required", "token_invalid") from None
            raise State("unavailable") from None
        if r.status_code == 401:
            raise State("auth_required", "token_invalid")
        if r.status_code == 403:
            raise State("auth_required", "scope_missing")
        if not 200 <= r.status_code < 300:
            raise State("conflict" if r.status_code in (409,412) else "unavailable")
        return r.json()

    def pages(self,path,**kwargs):
        while True:
            result = self.request("GET",path,params=kwargs)
            yield from result.get("items",[])
            if not result.get("nextPageToken"):
                break
            kwargs["pageToken"] = result["nextPageToken"]


def target(api,name):
    if not name.strip() or name.strip().lower()=="primary":
        raise State("calendar_not_found")
    matches = [c for c in api.pages("users/me/calendarList",showHidden="true")
               if c.get("summary")==name and not c.get("primary") and c.get("id")
               and c["id"].lower()!="primary" and not c.get("deleted")]
    if len(matches)!=1:
        raise State("calendar_not_found")
    if matches[0].get("accessRole") not in ("owner","writer"):
        raise State("auth_required", "scope_missing")
    return "calendars/"+quote(matches[0]["id"],safe="")+"/events"


def event_date(e):
    start = e.get("start",{})
    if "dateTime" in start:
        dt = datetime.fromisoformat(start["dateTime"].replace("Z","+00:00"))
        return (dt.astimezone(LOCAL) if dt.tzinfo else dt).date().isoformat()
    return start.get("date")


def synchronize(api, name, rows):
    path = target(api,name)
    dates = [date.fromisoformat(r["date"]) for r in rows]
    changed = any(r["changed"] for r in rows)
    lower = min(dates)-timedelta(days=90 if changed else 0)
    upper = max(dates)+timedelta(days=91 if changed else 1)
    for r in rows:
        if r.get("old_date"):
            old = date.fromisoformat(r["old_date"])
            lower,upper = min(lower,old),max(upper,old+timedelta(days=1))
    existing = [e for e in api.pages(path,timeMin=lower.isoformat()+"T00:00:00+08:00",
                timeMax=upper.isoformat()+"T00:00:00+08:00",singleEvents="true",timeZone=ZONE)
                if e.get("status")!="cancelled"]
    out = dict(status="ok",created=0,updated=0,skipped=0,details=[])
    used = set()
    for row in rows:
        similar = [e for e in existing if topic(e.get("summary",""))==topic(row["title"])]
        matches = [e for e in similar if event_date(e)==row["date"]]
        if not matches and row["changed"]:
            matches = [e for e in similar if not row.get("old_date") or event_date(e)==row["old_date"]]
        start,end = times(row)
        body = dict(summary=row["title"],description=row["note"],
                    start=dict(dateTime=start.isoformat(),timeZone=ZONE),
                    end=dict(dateTime=end.isoformat(),timeZone=ZONE),
                    reminders=dict(useDefault=False,overrides=[dict(method="popup",minutes=15)]))
        action, reason = "skipped",""
        e = matches[0] if matches else {}
        opts = dict(params={"sendUpdates":"none"})
        if len(matches)>1 or e and (e.get("attendees") or e.get("recurringEventId") or
                                   e.get("attendeesOmitted") or e["id"] in used):
            reason = "重名、受邀或周期事件，请人工复核"
        elif not e and row.get("old_date") and similar:
            reason = "原日期与已有主题不一致，请人工复核"
        elif e:
            used.add(e["id"])
            if all(e.get(k)==v for k,v in body.items()):
                reason = "内容一致"
            else:
                api.request("PATCH",path+"/"+quote(e["id"],safe=""),json=body,
                            headers={"If-Match":e["etag"]} if e.get("etag") else {},**opts)
                action = "updated"
        else:
            api.request("POST",path,json=dict(body,id=identity(row)),**opts)
            action = "created"
        out[action]+=1
        out["details"].append(dict(title=row["title"],action=action,reason=reason))
    return out


def main():
    ap=argparse.ArgumentParser()
    ap.add_argument("--action",required=True,choices=("parse","export-ics","sync-google","calendar-status"))
    ap.add_argument("--calendar-name",default=DEFAULT_NAME)
    ap.add_argument("--output",type=Path)
    args=ap.parse_args()
    if args.action=="calendar-status":
        target(Calendar(),args.calendar_name)
        return dict(status="ready")
    rows=parse(sys.stdin.buffer.read(1024*1024).decode("utf8"),args.action!="parse")
    if args.action=="parse":
        return dict(status="ok",rows=rows)
    if args.action=="export-ics":
        if not args.output or args.output.suffix.lower()!=".ics":
            raise ValueError("请选择 .ics 输出文件")
        args.output.parent.mkdir(parents=True,exist_ok=True)
        with args.output.open("xb") as file:
            file.write(ics(rows))
        return dict(status="ok",path=str(args.output),count=len(rows))
    return synchronize(Calendar(),args.calendar_name,rows)


if __name__=="__main__":
    try:
        result=main()
    except State as e:
        result=dict(status=e.status)
        if e.reason_code:
            result["reason_code"]=e.reason_code
    except (ValueError,OSError) as e:
        print(str(e) if type(e) is ValueError else "请检查草稿格式、权限或输出文件",file=sys.stderr)
        sys.exit(1)
    except Exception:
        print("日历处理异常，请检查授权或草稿格式",file=sys.stderr)
        sys.exit(1)
    print(json.dumps(result,ensure_ascii=False))
