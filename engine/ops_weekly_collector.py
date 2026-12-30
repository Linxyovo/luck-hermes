"""Read-only course capture: metadata filters + cropped JPEG pages, no text extraction from pages."""
import argparse
import base64
import hashlib
import json
import os
import random
import re
import shutil
import sys
import tempfile
import time
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urljoin, urlsplit

LIMIT = 25_000_000
DEFAULT_FOLDER = "01_瑞幸门店/02_产品配方与运营事务/运营事务通知_瑞幸大学"

TC_TO_SC = str.maketrans({
    "學": "学", "習": "习", "課": "课", "訓": "训", "歷": "历",
    "營": "营", "運": "运", "務": "务", "國": "国", "區": "区",
    "聯": "联", "鮮": "鲜", "漿": "浆", "機": "机", "檔": "档",
    "視": "视", "頻": "频", "試": "试", "問": "问", "調": "调",
    "頁": "页", "錄": "录", "門": "门", "專": "专", "無": "无",
    "廣": "广", "東": "东", "華": "华", "點": "点", "線": "线",
    "臺": "台", "產": "产", "潔": "洁", "蓋": "盖", "總": "总",
    "發": "发", "關": "关", "閉": "闭", "備": "备", "項": "项",
    "網": "网", "進": "进", "時": "时", "選": "选", "類": "类",
    "與": "与", "實": "实", "驗": "验", "據": "据", "單": "单",
    "轉": "转", "標": "标", "籤": "签", "號": "号", "優": "优",
    "連": "连", "請": "请", "該": "该", "說": "说", "內": "内",
    "圖": "图", "題": "题", "書": "书", "創": "创", "會": "会",
    "條": "条", "體": "体", "範": "范", "圍": "围", "對": "对",
    "應": "应", "設": "设", "計": "计", "碼": "码", "師": "师",
    "電": "电", "話": "话", "經": "经", "過": "过", "後": "后",
    "來": "来", "個": "个", "研": "研", "堂": "堂", "培": "培",
    "待": "待", "完": "完", "成": "成", "歷": "历",
})


def normalize_text(text):
    return str(text or "").translate(TC_TO_SC).replace("营运事务", "运营事务")


def compact_text(text):
    return re.sub(r"\s+", "", normalize_text(text))


def extract_date(text):
    m = re.search(r"(20\d\d)[年./-]?(\d{1,2})[月./-]?(\d{1,2})", compact_text(text))
    if not m:
        return ""
    candidate = f"{m.group(1)}{int(m.group(2)):02d}{int(m.group(3)):02d}"
    try:
        datetime.strptime(candidate, "%Y%m%d")
        return candidate
    except ValueError:
        return ""


def is_study_host(url):
    parsed = urlsplit(str(url or ""))
    host = (parsed.hostname or "").lower()
    return parsed.scheme == "https" and (
        host == "yunxuetang.cn" or host.endswith(".yunxuetang.cn") or "lkstudy" in host
    )


def match_study_tab(tabs):
    pages = [t for t in tabs if t.get("type") == "page" and urlsplit(str(t.get("url") or "")).scheme == "https"]
    tab = next((t for t in pages if is_study_host(t.get("url", ""))), None)
    if tab:
        return tab
    return next(
        (
            t for t in pages
            if re.search(
                r"瑞幸大学|瑞幸咖啡学习平台|线上课堂|我的学习|学习历史|我的培训",
                normalize_text(t.get("title", "")),
            )
        ),
        None,
    )


def map_project_beans(beans, project, origin):
    docs = []
    project_title = str(project.get("title") or "")
    project_date = extract_date(project.get("date") or project_title)
    for bean in beans or []:
        btype = bean.get("type")
        subtype = str(bean.get("subType") or "")
        tid = str(bean.get("targetId") or "").strip()
        name = str(bean.get("name") or "").strip()
        if not name or not tid:
            continue
        norm_name = normalize_text(name)
        if btype == 11 or subtype == "102":
            kind = "video"
        elif btype == 2:
            kind = "exam"
        elif re.search(r"问卷|调研", norm_name):
            kind = "survey"
        elif btype == 8 or subtype == "101":
            kind = "doc"
        else:
            continue
        url = f"https://{origin}/kng/#/doc/play?kngId={tid}"
        docs.append(dict(
            id=hashlib.sha256(url.encode()).hexdigest()[:20],
            title=name,
            url=url,
            date=extract_date(name) or project_date,
            meta=f"{project_title} {name}".strip(),
            region="",
            kind=kind,
            from_project=(kind == "doc"),
        ))
    return docs


class Stop(Exception):
    pass


def progress(percent,step):
    print(json.dumps(dict(type="progress",percent=percent,step=step),ensure_ascii=False),file=sys.stderr,flush=True)


def pause(page=False):
    time.sleep(random.uniform(0.8,1.5) if page else random.uniform(2,3))


def thursday():
    now = datetime.now(timezone(timedelta(hours=8))).date()
    return (now-timedelta(days=(now.weekday()-3)%7)).strftime("%Y%m%d")


def choose(docs, args):
    regular, extras, seen = [], [], set()
    keywords = [normalize_text(k.strip()) for k in re.split(r"[,，、;；]",args.region_keywords) if k.strip()]
    for doc in docs:
        raw_title = str(doc.get("title") or "")
        name = normalize_text(raw_title)
        meta = normalize_text(str(doc.get("meta") or "") + " " + raw_title)
        doc_date = extract_date(doc.get("date") or "") or extract_date(raw_title) or extract_date(meta)
        if doc["id"] in seen or doc_date != args.date:
            continue
        seen.add(doc["id"])
        if re.search(r"问卷|调研|纯考试|线上考试|考试$|纯视频|视频课|\.mp4",meta,re.I) or doc.get("kind") in ("video","exam","survey"):
            continue
        explicit_region = normalize_text(doc.get("region") or "")
        area = explicit_region or meta
        if any(re.search(r"(?:不含|除外|排除|不适用)[^()（）]*"+re.escape(k)+"|"+re.escape(k)+r"[^()（）]*除外",area) for k in keywords):
            continue
        if explicit_region:
            if "全国" not in explicit_region and not any(k in explicit_region for k in keywords):
                continue
        else:
            has_national = "全国" in area
            has_keyword = any(k in area for k in keywords)
            other_regional = bool(re.search(r"(?:分公司|大区|区域限定|试点|杭州|香港|西藏|广东|华南)",area))
            if not has_national and not has_keyword and other_regional:
                continue
        has_self = bool(re.search(r"直营|自营",meta))
        has_fran = bool(re.search(r"加盟|联营",meta))
        if has_self != has_fran:
            if has_self != (args.store_type=="self_operated"):
                continue
        if any((("无"+feature in meta or "非"+feature in meta) and enabled) or
               (re.search(r"(?<![无非])"+feature+r"(?:专用|门店|店限定)",meta) and not enabled)
               for feature,enabled in (("鲜果",args.has_fresh_fruit),("糖浆机",args.has_syrup_machine))):
            continue
        compact_name = compact_text(name)
        if "运营事务" in compact_name or doc.get("from_project"):
            regular.append(doc)
        elif re.search(r"新品|配方|上新",compact_name):
            extras.append(doc)
    if len(extras)<=3:
        return regular+extras,[]
    selected = set(args.selected_extra_docs)
    return (regular+[r for r in extras if r["id"] in selected],
            [dict(id=r["id"],title=r["title"]) for r in extras if r["id"] not in selected])


def pdf(pages):
    """Embed original DCT streams verbatim. Each tuple contains a JPEG path and its pixel dimensions."""
    objects = [b"<< /Type /Catalog /Pages 2 0 R >>",
               ("<< /Type /Pages /Count %d /Kids [%s] >>" %
                (len(pages)," ".join(f"{3+i*3} 0 R" for i in range(len(pages))))).encode()]
    for path,w,h in pages:
        number=len(objects)+1
        width,height=w*0.375,h*0.375
        cmd=f"q {width} 0 0 {height} 0 0 cm /Img Do Q".encode()
        image=path.read_bytes()
        objects.extend([
            (f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {width} {height}] "
             f"/Resources << /XObject << /Img {number+2} 0 R >> >> /Contents {number+1} 0 R >>").encode(),
            f"<< /Length {len(cmd)} >>\nstream\n".encode()+cmd+b"\nendstream",
            (f"<< /Type /XObject /Subtype /Image /Width {w} /Height {h} /ColorSpace /DeviceRGB "
             f"/BitsPerComponent 8 /Filter /DCTDecode /Length {len(image)} >>\nstream\n").encode()+image+b"\nendstream"])
    data=bytearray(b"%PDF-1.4\n%\xff\xff\xff\xff\n")
    offsets=[]
    for i,body in enumerate(objects,1):
        offsets.append(len(data))
        data.extend(f"{i} 0 obj\n".encode()+body+b"\nendobj\n")
    pos=len(data)
    data.extend(f"xref\n0 {len(objects)+1}\n0000000000 65535 f \n".encode())
    for n in offsets:
        data.extend(f"{n:010d} 00000 n \n".encode())
    data.extend(f"trailer\n<< /Size {len(objects)+1} /Root 1 0 R >>\nstartxref\n{pos}\n%%EOF\n".encode())
    return data


def pack(root,stamp,pages,volumes=None):
    groups=[]
    current=[]
    size=0
    for page in pages:
        needed=page[0].stat().st_size+800
        if current and size+needed+512>LIMIT:
            groups.append(current)
            current,size=[],0
        current.append(page)
        size+=needed
    if current:
        groups.append(current)
    files=[]
    for i,group in enumerate(groups,1):
        data=pdf(group)
        if len(data)>LIMIT:
            raise Stop("单页超出 25 MB，已停止归档，未压缩画质")
        suffix=f"_part{i}" if len(groups)>1 else ""
        path=root/f"{stamp}_运营事务高清合集{suffix}.pdf"
        path.write_bytes(data)
        files.append(path)
        if volumes is not None:
            volumes.append((path.name,len(group)))
    return files


def is_archivable_ops_file(name, stamp):
    if name == "page_map.md":
        return True
    if re.fullmatch(re.escape(stamp) + r"_运营事务高清合集(?:_part[1-9]\d*)?\.pdf", name):
        return True
    return name.lower().endswith(".pdf") and bool(re.search(r"答卷|考试|试卷", name))


def validate_work_root(args):
    base = Path(args.work_dir).resolve()
    mount = os.getenv("HERMES_DRIVE_ROOT")
    if (mount and base.is_relative_to(Path(mount).resolve())) or any(
            part.lower() in ("my drive", "我的云端硬盘") for part in base.parts):
        raise Stop("本地工作目录不可设在 Drive 内，以免同步散图")
    parent = base / "ops_weekly"
    root = parent / (args.date + "_运营事务")
    if parent.is_symlink() or root.is_symlink() or parent.resolve() != parent or root.resolve() != root:
        raise Stop("归档目录不可重定向")
    return parent, root


def check_existing_root(root, replace_existing=False):
    if not root.exists():
        return
    if root.is_symlink() or not root.is_dir():
        raise Stop("归档目录不可重定向")
    if not replace_existing and (not (root / "page_map.md").is_file() or not (root / "raw_pages").is_dir()):
        raise Stop("目录中存在其他文件，未覆盖")


def archive(root,files,args):
    for f in files:
        if (f.is_symlink() or f.resolve().parent!=root.resolve() or not f.is_file() or
                not is_archivable_ops_file(f.name, args.date)):
            raise Stop("仅可归档本期合集 PDF、答卷 PDF 和 page_map.md，禁止上传散图")
    segments=args.drive_folder.split("/")
    if any(not part.strip(" .") or part!=part.strip() or re.search(r"[\\:\x00-\x1f]",part) for part in segments):
        raise Stop("Drive 文件夹路径无效")
    # Match the existing Drive for desktop layout. Ambiguous mounts need explicit selection.
    mount=os.getenv("HERMES_DRIVE_ROOT")
    if not mount and os.name=="nt":
        mounts=[Path(letter+":\\",name) for letter in "GHIJKLMNOPQRSTUVWXYZFEDC"
                for name in ("我的云端硬盘","My Drive") if Path(letter+":\\",name).is_dir()]
        if len(mounts)==1:
            mount=mounts[0]
    if not mount:
        raise Stop("请将 HERMES_DRIVE_ROOT 指向本机已挂载的 Drive 根目录，Sheets 授权不能用于传图")
    base=Path(mount)
    dest=base.joinpath(*segments)
    if (not base.is_absolute() or not base.is_dir() or not dest.resolve().is_relative_to(base.resolve())
            or root.resolve().is_relative_to(base.resolve()) or dest.resolve().is_relative_to(root.resolve())):
        raise Stop("Drive 未挂载或目录越界")
    dest.mkdir(parents=True,exist_ok=True)
    for source in files:
        target=dest/source.name
        if target.is_symlink() or target.exists() and target.read_bytes()!=source.read_bytes():
            raise Stop("云端已有同名不同内容，请核对，未覆盖")
    for source in files:
        target=dest/source.name
        if not target.exists():
            with target.open("xb") as file:
                file.write(source.read_bytes())


LIST = r"""(() => {
 const TITLE_RE = /运营事务|營運事務|新品|配方|上新|通知|产品|產品|糖浆|糖漿|清洁|清潔|杯盖|杯蓋/
 const findDate = text => {
   const compact = String(text || '').replace(/\s+/g, '')
   const m = compact.match(/(20\d\d)[年./-]?(\d{1,2})[月./-]?(\d{1,2})/)
   return m ? m[1] + m[2].padStart(2, '0') + m[3].padStart(2, '0') : ''
 }
 const out = []
 const seen = new Set()
 const push = row => {
   if (!row || !row.url || !row.date) return
   const title = String(row.title || '').trim().replace(/\s+/g, ' ').slice(0, 200)
   if (!TITLE_RE.test(title.replace(/\s+/g, ''))) return
   const key = row.url + '|' + title
   if (seen.has(key)) return
   seen.add(key)
   out.push({
     title,
     url: String(row.url),
     meta: String(row.meta || '').slice(0, 500),
     kind: String(row.kind || ''),
     region: String(row.region || ''),
     date: String(row.date),
   })
 }

 // 1. Yunxuetang Vue lists (pending tasks, recent study, study history)
 const taskWrap = document.querySelector('.study-task-list')
 const taskList = taskWrap && taskWrap.__vue__ && (taskWrap.__vue__.list || (taskWrap.__vue__.$props && taskWrap.__vue__.$props.list))
 if (Array.isArray(taskList)) {
   for (const item of taskList) {
     if (!item) continue
     const tag = String(item.tag || '')
     const isProject = item.catgCode === 'o2o' || /培训|培訓/.test(tag)
     const url = (isProject && item.subjectId)
       ? '/o2o/#/project/detail/' + item.subjectId
       : String(item.pcUrl || item.targetUrl || '')
     if (!url) continue
     push({
       title: item.title || '',
       url,
       meta: [tag, item.startTime || '', item.endTime || ''].join(' ').trim(),
       kind: isProject ? 'project' : '',
       region: '',
       date: findDate(item.title) || findDate(item.startTime),
     })
   }
 }

 const recWrap = document.querySelector('.study-recentl')
 const recList = recWrap && recWrap.__vue__ && (recWrap.__vue__.learData || (recWrap.__vue__.$data && recWrap.__vue__.$data.learData))
 if (Array.isArray(recList)) {
   for (const item of recList) {
     if (!item) continue
     const url = String(item.pcUrl || (item.projectId ? '/o2o/#/project/detail/' + item.projectId : ''))
     const isProject = item.projectType === 40 || /\/o2o\/#\/.*project\/detail\//.test(url)
     push({
       title: item.projectName || item.title || '',
       url,
       meta: '最近学习',
       kind: isProject ? 'project' : '',
       region: '',
       date: findDate(item.projectName || item.title),
     })
   }
 }

 const histWrap = document.querySelector('.study-history')
 const histGroups = histWrap && histWrap.__vue__ && (histWrap.__vue__.list || (histWrap.__vue__.$data && histWrap.__vue__.$data.list))
 if (Array.isArray(histGroups)) {
   for (const grp of histGroups) {
     if (!grp) continue
     const items = Array.isArray(grp.historyList) ? grp.historyList : []
     for (const item of items) {
       if (!item) continue
       const url = String(item.pcUrl || (item.projectId ? '/o2o/#/project/detail/' + item.projectId : ''))
       const isProject = item.projectType === 40 || /\/o2o\/#\/.*project\/detail\//.test(url)
       push({
         title: item.projectName || item.title || '',
         url,
         meta: '学习历史 ' + String(grp.date || ''),
         kind: isProject ? 'project' : '',
         region: '',
         date: findDate(item.projectName || item.title) || findDate(grp.date),
       })
     }
   }
 }

 // 2. Standard anchor / mock course lists (handles line-wrapped title dates)
 for (const el of document.querySelectorAll('a[href], [data-course-url]')) {
   const box = el.closest('[data-course],.course-item,.course-card,li,tr') || el
   const label = box.innerText || ''
   const titleRaw = (el.title || el.innerText || label).trim()
   const date = findDate(box.dataset.date || '') || findDate(titleRaw) || findDate(label)
   const url = el.dataset.courseUrl || el.href
   if (!url || /^javascript:/i.test(url)) continue
   push({
     title: titleRaw,
     url,
     meta: label,
     kind: box.dataset.type || '',
     region: box.dataset.region || '',
     date,
   })
 }
 return out
})()"""
PROJECT_BEANS_JS = r"""(() => {
 const el = document.querySelector('.yxtpd-task-study')
 const v = el && el.__vue__
 const periods = (v && (v.periodList || (v.$data && v.$data.periodList) || (v.$props && v.$props.periodList))) || []
 return periods.flatMap(p => (p.studentTaskBeans || []).map(b => ({
   type: b.type,
   subType: String(b.subType ?? ''),
   targetId: String(b.targetId ?? ''),
   name: String(b.name || b.targetName || ''),
 })))
})()"""
NEXT = """(() => {
 const next=[...document.querySelectorAll('button,a,[role=button]')].find(el=>
   el.offsetWidth && !el.disabled && el.getAttribute('aria-disabled')!=='true' &&
   !/disabled/.test(el.className) && /^(下一页|下一頁|Next|下页|下頁)$/.test((el.title||el.ariaLabel||el.innerText||'').trim()))
 if(!next)return false
 next.click(); return true
})()"""
BODY = r"""(() => {
 const visible=el=>el.offsetWidth>=220 && el.offsetHeight>=120
 const yxtImgs=[...document.querySelectorAll('.yxtbiz-doc-player__content-item img')]
 if(yxtImgs.length){
   const pending=yxtImgs.find(img=>!img.complete || img.naturalWidth<220)
   if(pending){
     pending.scrollIntoView({block:'center'})
     return []
   }
   return yxtImgs.filter(img=>/^https:\/\//i.test(img.src||'')).map(el=>{
     const b=el.getBoundingClientRect()
     return {x:b.left+scrollX,y:b.top+scrollY,width:Math.max(b.width,1),height:Math.max(b.height,1),scale:2/devicePixelRatio,imgUrl:el.src}
   })
 }
 const pages=[...document.querySelectorAll('.pdfViewer .page,[data-page-number],.document-page,.ppt-page,.yxtbiz-doc-player__content-item canvas,article,.course-content canvas,.course-content img,main canvas')].filter(visible)
 const unique=pages.filter(el=>!pages.some(p=>p!==el && p.contains(el)))
 return unique.map(el=>{
   const b=el.getBoundingClientRect()
   return {x:b.left+scrollX,y:b.top+scrollY,width:b.width,height:b.height,scale:2/devicePixelRatio}
 })
})()"""


def format_error(exc):
    if isinstance(exc, Stop):
        return str(exc)
    detail = str(exc or "")
    detail = re.sub(r"https?://[^\s\"'<>]+", "[链接]", detail, flags=re.I)
    detail = re.sub(r"(?:[A-Za-z]:[\\/]|\\\\)[^\s\"'<>]*", "[路径]", detail)
    detail = re.sub(r"/(?:Users|home|tmp)/[^\s\"'<>]+", "[路径]", detail)
    detail = re.sub(r"[\w.+-]+@[\w.-]+\.\w+", "[邮箱]", detail)
    detail = re.sub(r"[A-Za-z0-9_-]{26,}", "[已隐藏]", detail)
    detail = re.sub(r"\s+", " ", detail).strip()
    if len(detail) > 140:
        detail = detail[:137] + "..."
    name = type(exc).__name__
    return f"采集异常（{name}）：{detail}" if detail else f"采集异常（{name}）"


class Classroom:
    def __init__(self,base):
        if not re.fullmatch(r"http://(?:127\.0\.0\.1|localhost):\d{1,5}",base):
            raise Stop("请使用本机 Chrome 调试地址")
        try:
            import websocket
        except ImportError:
            raise Stop("缺少 websocket-client，请在设置中的 Python 环境安装")
        try:
            with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(base+"/json/list",timeout=4) as r:
                tabs=json.load(r)
        except Exception:
            raise Stop("Chrome 离线，请启动专用 Chrome 并打开瑞幸大学")
        tab=match_study_tab(tabs)
        if not tab:
            raise Stop("请先登录瑞幸大学并打开线上课堂或我的学习")
        self.origin=urlsplit(tab["url"]).netloc
        self.is_yxt=is_study_host(tab["url"])
        self.target_date=""
        ws=tab["webSocketDebuggerUrl"]
        if not ws.startswith("ws://"+urlsplit(base).netloc+"/devtools/page/"):
            raise Stop("非本机调试连接")
        self.socket=websocket.create_connection(ws,suppress_origin=True,timeout=25)
        self.seq=0
        self.session=None

    def cmd(self,method,**params):
        self.seq+=1
        msg=dict(id=self.seq,method=method,params=params)
        if self.session and not method.startswith("Target."):
            msg["sessionId"]=self.session
        self.socket.send(json.dumps(msg))
        while True:
            try:
                raw=self.socket.recv()
            except Exception as exc:
                if isinstance(exc, TimeoutError) or "timeout" in type(exc).__name__.lower():
                    raise Stop(f"浏览器操作超时（{method}），请确认 Chrome 9222 响应正常")
                raise
            reply=json.loads(raw)
            if reply.get("id")==self.seq:
                if "error" in reply:
                    raise Stop(f"浏览器读取失败（{method}），请检查课件预览权限")
                return reply["result"]

    def js(self,code):
        r=self.cmd("Runtime.evaluate",expression=code,returnByValue=True,awaitPromise=True)
        if "exceptionDetails" in r:
            raise Stop("课件视图不可读取，请重新打开线上课堂")
        return r["result"].get("value")

    def login(self):
        if self.js("!!document.querySelector('input[type=password]') || /登录|登入/.test(document.title) || /#\\/login/i.test(location.href)"):
            raise Stop("登录已失效，请在瑞幸大学重新登录")

    def _normalize_batch(self, batch):
        out=[]
        for row in batch or []:
            raw_url=str(row.get("url") or "")
            url=urljoin("https://"+self.origin+"/",raw_url)
            if urlsplit(url).scheme!="https" or urlsplit(url).netloc!=self.origin:
                continue
            item=dict(row)
            item.update(url=url,id=hashlib.sha256(url.encode()).hexdigest()[:20])
            out.append(item)
        return out

    def scan_route(self, route_path):
        target=self.cmd("Target.createTarget",url="about:blank",background=True)["targetId"]
        try:
            self.session=self.cmd("Target.attachToTarget",targetId=target,flatten=True)["sessionId"]
            self.cmd("Page.navigate",url="https://"+self.origin+route_path)
            pause()
            for _ in range(12):
                ready=self.js("!!document.querySelector('.study-task-list,.study-recentl,.study-history,.yxtf-tabs')")
                if ready:
                    break
                time.sleep(0.4)
            time.sleep(0.8)
            self.login()
            docs=[]
            visited=set()
            for _ in range(10):
                batch=self.js(LIST) or []
                fingerprint=tuple(d.get("url","") for d in batch)
                if fingerprint and fingerprint in visited:
                    break
                visited.add(fingerprint)
                docs.extend(self._normalize_batch(batch))
                if not self.js(NEXT):
                    break
                pause(True)
            return docs
        finally:
            self.session=None
            self.cmd("Target.closeTarget",targetId=target)

    def expand_project(self, project):
        target=self.cmd("Target.createTarget",url="about:blank",background=True)["targetId"]
        try:
            self.session=self.cmd("Target.attachToTarget",targetId=target,flatten=True)["sessionId"]
            self.cmd("Page.navigate",url=project["url"])
            pause()
            beans=[]
            for _ in range(15):
                beans=self.js(PROJECT_BEANS_JS) or []
                if beans:
                    break
                time.sleep(0.4)
            return map_project_beans(beans,project,self.origin)
        finally:
            self.session=None
            self.cmd("Target.closeTarget",targetId=target)

    def catalog(self):
        self.login()
        if self.is_yxt:
            href=str(self.js("location.href") or "")
            docs=[]
            docs.extend(self._normalize_batch(self.js(LIST) or []))
            if "#/userhome" not in href:
                docs.extend(self._normalize_batch(self.scan_route("/study/#/userhome")))
            if "#/history" not in href:
                docs.extend(self._normalize_batch(self.scan_route("/study/#/history")))
            dedup={}
            for row in docs:
                key=row["id"]
                if key not in dedup:
                    dedup[key]=row
            final=[]
            expanded_ids=set()
            for row in dedup.values():
                if row.get("kind")=="project":
                    rdate=extract_date(row.get("date") or row.get("title") or "")
                    norm_title=compact_text(row.get("title") or "")
                    if row["id"] in expanded_ids:
                        continue
                    if self.target_date and rdate != self.target_date:
                        continue
                    if not re.search(r"运营事务|新品|配方|上新",norm_title):
                        continue
                    expanded_ids.add(row["id"])
                    final.extend(self.expand_project(row))
                else:
                    final.append(row)
            merged={}
            for row in final:
                merged.setdefault(row["id"],row)
            return list(merged.values())

        if not self.js(r"/线上课堂|線上課堂|我的学习|我的學習|待学习|待學習|学习历史|學習歷史|我的培训|我的培訓/.test(document.title) || [...document.querySelectorAll('h1,h2,.active,[aria-selected=true]')].some(x=>/线上课堂|線上課堂|我的学习|我的學習|待学习|待學習|学习历史|學習歷史|我的培训|我的培訓/.test(x.innerText))"):
            if not self.js("""(() => {const a=[...document.querySelectorAll('a,button')].find(e=>/^(线上课堂|線上課堂|我的学习|我的學習)$/.test(e.innerText.trim()));if(!a)return false;a.click();return true})()"""):
                raise Stop("请打开瑞幸大学的线上课堂或我的学习列表")
        pause()
        docs=[]
        visited=set()
        for _ in range(100):
            self.login()
            batch=self.js(LIST)
            fingerprint=tuple(d["url"] for d in batch)
            if fingerprint and fingerprint in visited:
                raise Stop("课件列表翻页重复，请检查页面")
            visited.add(fingerprint)
            docs.extend(self._normalize_batch(batch))
            if not self.js(NEXT):
                return docs
            pause(True)
        raise Stop("列表页过多，请缩小筛选范围")

    def fetch_image(self, img_url, force_rgb=False):
        if not isinstance(img_url, str) or not img_url.lower().startswith("https://"):
            raise Stop("课件图片地址无效")
        expr = f"""(async () => {{
          const r = await fetch({json.dumps(img_url)});
          if (!r.ok) return {{ error: 'HTTP ' + r.status }};
          const blob = await r.blob();
          const buf = new Uint8Array(await blob.arrayBuffer());
          if (!{json.dumps(bool(force_rgb))} && blob.type === 'image/jpeg') {{
            let bin = '';
            for (let i = 0; i < buf.length; i += 32768) {{
              bin += String.fromCharCode(...buf.subarray(i, i + 32768));
            }}
            return {{ b64: btoa(bin), mime: blob.type }};
          }}
          const bmp = await createImageBitmap(blob);
          const c = document.createElement('canvas');
          c.width = bmp.width;
          c.height = bmp.height;
          const ctx = c.getContext('2d');
          ctx.fillStyle = '#fff';
          ctx.fillRect(0, 0, c.width, c.height);
          ctx.drawImage(bmp, 0, 0);
          if (bmp.close) bmp.close();
          const dataUrl = c.toDataURL('image/jpeg', 0.9);
          return {{ b64: dataUrl.split(',')[1] || '', mime: 'image/jpeg' }};
        }})()"""
        res = self.js(expr)
        if not isinstance(res, dict) or res.get("error") or not res.get("b64"):
            err = res.get("error") if isinstance(res, dict) else "empty response"
            raise Stop(f"课件原图获取失败（{err}）")
        return base64.b64decode(res["b64"])

    def capture(self,doc):
        # Isolate the viewer so switching courses never loses the source list.
        pause()
        target=self.cmd("Target.createTarget",url="about:blank",background=True)["targetId"]
        try:
            self.session=self.cmd("Target.attachToTarget",targetId=target,flatten=True)["sessionId"]
            self.cmd("Page.navigate",url=doc["url"])
            pause()
            seen=set()
            for _ in range(500):
                self.login()
                for _attempt in range(25):
                    clips=self.js(BODY)
                    if clips:
                        break
                    time.sleep(.4)
                if not clips:
                    raise Stop("未找到可截图的课件正文，已停止，未截取导航区")
                for i,clip in enumerate(clips):
                    if i:
                        pause(True)
                    img_url=clip.get("imgUrl") if isinstance(clip,dict) else None
                    if img_url:
                        raw=self.fetch_image(img_url)
                        try:
                            jpeg_size(raw)
                        except Stop:
                            raw=self.fetch_image(img_url,force_rgb=True)
                    else:
                        try:
                            shot=self.cmd("Page.captureScreenshot",format="jpeg",quality=90,
                                          captureBeyondViewport=True,clip=clip)
                        except Exception as exc:
                            is_timeout=(isinstance(exc,TimeoutError) or "timeout" in type(exc).__name__.lower() or "超时" in str(exc))
                            if not is_timeout:
                                raise
                            self.cmd("Target.activateTarget",targetId=target)
                            time.sleep(.3)
                            try:
                                shot=self.cmd("Page.captureScreenshot",format="jpeg",quality=90,
                                              captureBeyondViewport=True,clip=clip)
                            except Exception:
                                raise Stop("截图超时（Page.captureScreenshot），请确认 Chrome 窗口响应正常")
                        raw=base64.b64decode(shot["data"])
                    digest=hashlib.sha256(raw).digest()
                    if seen and digest in seen and len(clips)==1:
                        raise Stop("课件翻页后画面未变化，请核对课件")
                    seen.add(digest)
                    yield raw
                if not self.js(NEXT):
                    return
                pause(True)
            raise Stop("课件页数超限")
        finally:
            self.session=None
            try:
                self.cmd("Target.closeTarget",targetId=target)
            except Exception:
                pass


def jpeg_size(blob):
    # Chrome emits baseline or progressive RGB JPEG. Read SOF, never decode pixels.
    pos = 2
    if blob.startswith(b"\xff\xd8") and blob.endswith(b"\xff\xd9"):
        while pos+10 < len(blob) and blob[pos]==255:
            kind=blob[pos+1]
            size=int.from_bytes(blob[pos+2:pos+4],"big")
            if size<2 or kind==218:
                break
            if kind in (192,193,194) and blob[pos+9]==3:
                return (int.from_bytes(blob[pos+7:pos+9],"big"), int.from_bytes(blob[pos+5:pos+7],"big"))
            pos+=size+2
    raise Stop("正文截图格式异常")


def archive_existing(args):
    _parent, root = validate_work_root(args)
    if not root.exists():
        raise Stop("未找到本期已采集目录，请先执行无损采集")
    if root.is_symlink() or not root.is_dir():
        raise Stop("归档目录不可重定向")
    page_map = root / "page_map.md"
    if page_map.is_symlink() or not page_map.is_file():
        raise Stop("目录缺少 page_map.md，请核对或重新采集")
    collection_re = re.compile(re.escape(args.date) + r"_运营事务高清合集(?:_part[1-9]\d*)?\.pdf")
    collection_pdfs = []
    exam_pdfs = []
    for entry in sorted(root.iterdir(), key=lambda p: p.name):
        if entry.is_symlink() or not entry.is_file():
            continue
        if collection_re.fullmatch(entry.name):
            collection_pdfs.append(entry)
        elif is_archivable_ops_file(entry.name, args.date) and entry.name != "page_map.md":
            exam_pdfs.append(entry)
    if not collection_pdfs:
        raise Stop("目录缺少本期运营事务高清合集 PDF，请先执行采集")
    files = [*collection_pdfs, *exam_pdfs, page_map]
    progress(40, "校验本地合集并补传至 Drive")
    archive(root, files, args)
    pdf_files = [*collection_pdfs, *exam_pdfs]
    progress(100, "已补传至 Drive 同步目录")
    return dict(
        status="ok",
        archived=True,
        folder=str(root),
        files=list(map(str, pdf_files)),
        archived_files=[f.name for f in files],
        bytes=sum(f.stat().st_size for f in pdf_files),
    )


def collect(args, source):
    parent, root = None, None
    if not args.dry_run:
        parent, root = validate_work_root(args)
        check_existing_root(root, replace_existing=getattr(args, "replace_existing", False))
    progress(8,"筛选本期课件")
    if isinstance(source, Classroom):
        source.target_date = args.date
    docs,pending=choose(source.catalog(),args)
    result=dict(status="ok",pending_extra_docs=pending,files=[],pages=0,bytes=0,folder="",archived=False)
    if args.dry_run or not docs:
        if not docs and not pending:
            raise Stop("未找到符合日期和门店条件的文档，请核对课程列表、登录与地区")
        if args.dry_run:
            result["matched_docs"]=[dict(id=d["id"],title=d["title"],date=extract_date(d.get("date") or d.get("title") or "")) for d in docs]
        progress(100,"列表核对完成")
        return result
    parent.mkdir(parents=True,exist_ok=True)
    with tempfile.TemporaryDirectory(dir=parent) as tmp:
        stage=Path(tmp)
        raw=stage/"raw_pages"
        raw.mkdir()
        pages=[]
        index=["# "+args.date+" 运营事务","","| 合集页码 | 课件 | 原页 |","|---:|---|---:|"]
        for i,doc in enumerate(docs):
            progress(12+int(i/len(docs)*75),f"截取课件 {i+1} / {len(docs)}")
            first=len(pages)
            for n,blob in enumerate(source.capture(doc),1):
                w,h=jpeg_size(blob)
                file=raw/f"{len(pages)+1:04}.jpg"
                file.write_bytes(blob)
                pages.append((file,w,h))
                index.append(f"| {len(pages)} | "+doc["title"].replace("|","／").replace("\n"," ")+f" | {n} |")
            if len(pages)==first:
                raise Stop("课件为空，未替换既有归档")
        progress(90,"原画质打包 · 每卷 ≤ 25 MB")
        volumes=[]
        parts=pack(stage,args.date,pages,volumes)
        index.extend(["","## 分卷范围",""])
        start=1
        for filename,count in volumes:
            index.append(f"- {filename} · 第 {start}–{start+count-1} 页")
            start+=count
        (stage/"page_map.md").write_text("\n".join(index)+"\n",encoding="utf8")
        if root.exists():
            replace_existing = getattr(args, "replace_existing", False)
            check_existing_root(root, replace_existing=replace_existing)
            tag = "_旧档_" if replace_existing else "_历史_"
            backup=parent/(root.name+tag+datetime.now().strftime("%H%M%S%f"))
            root.rename(backup)
            try:
                stage.rename(root)
            except Exception:
                backup.rename(root)
                raise
        else:
            stage.rename(root)
        parts=[root/f.name for f in parts]
    result.update(files=list(map(str,parts)),folder=str(root),pages=len(pages),bytes=sum(f.stat().st_size for f in parts))
    if args.upload_drive:
        progress(96,"归档合集与页码表")
        try:
            archive(root,[*parts,root/"page_map.md"],args)
            result["archived"]=True
        except (OSError,Stop) as exc:
            result["warning"]=str(exc) if isinstance(exc,Stop) else "归档失败，请检查 Drive 权限，本地文件已保留"
    progress(100,"本期合集已保存")
    return result


def arguments(argv=None):
    p=argparse.ArgumentParser()
    p.add_argument("--date",default=thursday())
    p.add_argument("--work-dir",type=Path,required=True)
    p.add_argument("--cdp-url",default="http://127.0.0.1:9222")
    p.add_argument("--region-keywords",default="")
    p.add_argument("--store-type",choices=("self_operated","franchise"),default="self_operated")
    p.add_argument("--has-fresh-fruit",action=argparse.BooleanOptionalAction,default=True)
    p.add_argument("--has-syrup-machine",action=argparse.BooleanOptionalAction,default=True)
    p.add_argument("--selected-extra-docs",default="[]")
    p.add_argument("--upload-drive",action="store_true")
    p.add_argument("--archive-only",action="store_true")
    p.add_argument("--replace-existing",action="store_true")
    p.add_argument("--drive-folder",default=DEFAULT_FOLDER)
    p.add_argument("--gsheets-bin",help="保留兼容，Sheets 授权不用于 Drive")
    p.add_argument("--dry-run",action="store_true")
    args=p.parse_args(argv)
    try:
        if not re.fullmatch(r"[0-9]{8}",args.date) or datetime.strptime(args.date,"%Y%m%d").strftime("%Y%m%d")!=args.date:
            raise ValueError()
        args.selected_extra_docs=json.loads(args.selected_extra_docs)
        if not isinstance(args.selected_extra_docs,list) or not all(isinstance(v,str) for v in args.selected_extra_docs):
            raise ValueError()
    except ValueError:
        raise Stop("日期或补采清单无效")
    return args


if __name__=="__main__":
    try:
        args=arguments()
        if args.archive_only:
            result=archive_existing(args)
        else:
            if not args.dry_run:
                _parent, root = validate_work_root(args)
                check_existing_root(root, replace_existing=args.replace_existing)
            progress(2,"连接本机瑞幸大学会话")
            source=Classroom(args.cdp_url)
            try:
                result=collect(args,source)
            finally:
                source.socket.close()
    except Exception as e:
        reason=format_error(e)
        progress(0,reason)
        print(json.dumps(dict(status="error",reason=reason),ensure_ascii=False))
        sys.exit(2)
    print(json.dumps(result,ensure_ascii=False))
