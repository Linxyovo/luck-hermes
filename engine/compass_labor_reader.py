"""Read only settled month-to-date store labor metrics from Compass (Rubik).
Never click export/download/submit/save, and never persist or output store names or PII.
"""
import argparse
import base64
import calendar
import datetime
import hashlib
import http.client
import json
import math
import os
import re
import socket
import struct
import sys
import time
from urllib.parse import urlsplit


BOARD_NAME = '运营-人员管理看板'
EXEMPT_COLS = (
    '苔花员工总工时',
    '会议工时',
    '培训工时',
    '咖啡师训练工时',
    '值班主管训练工时',
    '店长训练工时',
)
COMPASS_TAB_RE = re.compile(r'navigator\.lkcoffee\.com|compass\.lkcoffee\.com|rubik\.lkcoffee\.com|指南针', re.I)


def emit_progress(percent, step):
    """Emit a structured JSONL progress event on stderr for the Electron host."""
    try:
        pct = max(0, min(100, int(percent)))
        sys.stderr.write(json.dumps({'type': 'progress', 'percent': pct, 'step': str(step)}, ensure_ascii=False) + '\n')
        sys.stderr.flush()
    except Exception:
        pass


def resolve_mtd_window(today=None, month=None):
    """Resolve pure settled MTD window (YYYY-MM-01 .. yesterday for current month).
    Never includes unsettled 'today'.
    Returns (start_date, end_date, error_reason).
    """
    today = today or datetime.date.today()
    cur_ym = today.strftime('%Y-%m')
    target = (month or cur_ym).strip()
    if not re.fullmatch(r'\d{4}-\d{2}', target):
        return None, None, '月份格式无效，请使用 YYYY-MM'
    y, m = int(target[:4]), int(target[5:7])
    if not 1 <= m <= 12:
        return None, None, '月份格式无效，请使用 YYYY-MM'
    if target > cur_ym:
        return None, None, '所选月份尚未开始结算，请切换月份或手动输入'
    if target == cur_ym:
        if today.day == 1:
            return None, None, '本月 1 日尚无当月已结算数据（昨日属上月），请次日拉取或手动输入'
        return datetime.date(y, m, 1), today - datetime.timedelta(days=1), None
    last_day = calendar.monthrange(y, m)[1]
    return datetime.date(y, m, 1), datetime.date(y, m, last_day), None


def _num(val):
    if val is None:
        return None
    if isinstance(val, (int, float)) and not isinstance(val, bool):
        return float(val) if math.isfinite(val) else None
    text = str(val).strip().replace(',', '').replace('%', '')
    if not text or text in ('-', '--', '—', 'null', 'None'):
        return None
    try:
        value = float(text)
        return value if math.isfinite(value) else None
    except ValueError:
        return None


def parse_compass_labor_rows(rows, month, month_start, settled_until, kpis=None):
    """Parse sanitized store labor rows from 运营-人员管理看板 -> 门店工时明细.
    Strips all store names, store IDs, org names, and cup/revenue totals.
    """
    if not isinstance(rows, list):
        return None, '未能读取到门店工时明细表格数据'

    def row_metric(r, key):
        v = _num(r.get(key))
        return v if v is not None else 0.0

    active = [
        r for r in rows if isinstance(r, dict)
        and (row_metric(r, '自动排班工时') > 0 or row_metric(r, '考勤工时') > 0 or row_metric(r, '门店总工时') > 0)
    ]
    if not active:
        return None, '已打开 %s，但当前区间（%s~%s）无有效门店工时记录' % (
            BOARD_NAME, month_start.isoformat(), settled_until.isoformat(),
        )

    primary = max(active, key=lambda r: (row_metric(r, '考勤工时'), row_metric(r, '自动排班工时')))
    total_hours = round(row_metric(primary, '门店总工时'), 2)
    att_raw = _num(primary.get('考勤工时'))
    attendance_hours = round(att_raw if att_raw is not None and att_raw > 0 else total_hours, 2)
    exempt_raw = round(sum(row_metric(primary, col) for col in EXEMPT_COLS), 2)
    auto_hours = round(row_metric(primary, '自动排班工时'), 2)
    actual_schedule_hours = round(row_metric(primary, '实际排班工时'), 2)
    ach_raw = _num(primary.get('小时杯量达成比'))
    hr_eff = _num(primary.get('人效小时杯量', primary.get('实际小时杯量')))
    auto_eff = _num(primary.get('自动排班小时杯量'))

    supplied_net = _num(primary.get('净营业工时'))
    if attendance_hours <= 0 or auto_hours <= 0:
        return None, '考勤或自动排班工时缺失，请检查结算区间'
    exempt_hours = exempt_raw if supplied_net is None else round(attendance_hours - supplied_net, 2)
    if supplied_net is None and exempt_hours == 0.0 and ach_raw and ach_raw > 0 and auto_hours > 0:
        implied_net = auto_hours / (ach_raw / 100.0)
        if attendance_hours - implied_net >= 0.5:
            exempt_hours = round(attendance_hours - implied_net, 2)

    if not 0 <= exempt_hours < attendance_hours:
        return None, '净营业工时与考勤工时不一致，请核对查询结果'
    net_hours = round(attendance_hours - exempt_hours, 2)
    settled_diff = round(net_hours - auto_hours, 2)

    if ach_raw is not None and ach_raw > 0:
        achievement_pct = round(ach_raw, 2)
    elif net_hours > 0 and auto_hours > 0:
        achievement_pct = round(auto_hours / net_hours * 100.0, 2)
    else:
        achievement_pct = None

    area_rank_visible = len(active) >= 3
    area_rank = None
    area_total = None
    area_avg_achievement = None
    area_permission_note = '店长账号受行级权限隔离，仅可见本店数据'
    if area_rank_visible:
        ranked = []
        for r in active:
            a_val = _num(r.get('小时杯量达成比'))
            if a_val is None:
                au = row_metric(r, '自动排班工时')
                at = row_metric(r, '考勤工时') or row_metric(r, '门店总工时')
                ex = sum(row_metric(r, c) for c in EXEMPT_COLS)
                ne = max(0.0, at - ex)
                a_val = (au / ne * 100.0) if ne > 0 and au > 0 else 0.0
            ranked.append((a_val, r is primary))
        ranked.sort(key=lambda x: x[0], reverse=True)
        area_total = len(ranked)
        area_rank = next((i + 1 for i, (_, is_self) in enumerate(ranked) if is_self), None)
        vals = [x[0] for x in ranked if x[0] > 0]
        area_avg_achievement = round(sum(vals) / len(vals), 2) if vals else None
        area_permission_note = ''

    fields_hit = [
        k for k in (
            '考勤工时', '门店总工时', '自动排班工时', '实际排班工时',
            '小时杯量达成比', '人效小时杯量', '自动排班小时杯量',
        ) + EXEMPT_COLS if k in primary
    ]
    kpi_titles = [key for key in fields_hit if key in (kpis or [])]

    return {
        'month': month,
        'month_start': month_start.isoformat(),
        'settled_until': settled_until.isoformat(),
        'attendance_hours': attendance_hours,
        'exempt_hours': exempt_hours,
        'exempt_reconciled': supplied_net is None and exempt_hours != exempt_raw,
        'net_hours': net_hours,
        'auto_hours': auto_hours,
        'actual_schedule_hours': actual_schedule_hours,
        'settled_diff': settled_diff,
        'achievement_pct': achievement_pct,
        'hr_efficiency': round(hr_eff, 2) if hr_eff is not None else None,
        'auto_efficiency': round(auto_eff, 2) if auto_eff is not None else None,
        'area_rank_visible': area_rank_visible,
        'area_rank': area_rank,
        'area_total': area_total,
        'area_avg_achievement': area_avg_achievement,
        'area_permission_note': area_permission_note,
        'source_board': BOARD_NAME,
        'fields_hit': fields_hit,
        'kpi_titles': kpi_titles,
    }, None


def safety_cushion(diff_hours):
    """Classify month-end hour variance (negative = saved hours)."""
    if diff_hours <= -20:
        return 'safe', '前排稳健（安全垫充裕）'
    if diff_hours <= -10:
        return 'sweet', '甜蜜安全区'
    if diff_hours <= -5:
        return 'tight', '偏紧需盯控'
    return 'danger', '超支风险'


def project_month_end_labor(
    month,
    settled_until,
    settled_diff,
    week_start,
    day_autos,
    day_nets,
    settled_net=None,
    settled_auto=None,
    gap_final_days=None,
    gap_estimate_diff=0.0,
):
    """Cross-month split and month-end labor projection (negative diff = saved hours)."""
    ws = datetime.date.fromisoformat(week_start)
    su = datetime.date.fromisoformat(settled_until) if settled_until and settled_until.startswith(month) else None
    gap_final_days = gap_final_days or {}

    gap_dates = []
    uncovered_gap_dates = []
    covered_gap_auto = 0.0
    covered_gap_net = 0.0
    if su is not None and ws > su + datetime.timedelta(days=1):
        cur = su + datetime.timedelta(days=1)
        while cur < ws:
            iso = cur.isoformat()
            if iso[:7] == month:
                gap_dates.append(iso)
                if iso in gap_final_days:
                    ga, gn = gap_final_days[iso]
                    covered_gap_auto += float(ga)
                    covered_gap_net += float(gn)
                else:
                    uncovered_gap_dates.append(iso)
            cur += datetime.timedelta(days=1)

    in_month_dates = []
    next_month_dates = []
    already_settled_dates = []
    in_month_auto = 0.0
    in_month_net = 0.0
    next_month_auto = 0.0
    next_month_net = 0.0
    week_auto = 0.0
    week_net = 0.0
    open_days = 0
    for i in range(7):
        dt = ws + datetime.timedelta(days=i)
        iso = dt.isoformat()
        da = float(day_autos[i])
        dn = float(day_nets[i])
        week_auto += da
        week_net += dn
        if da > 0:
            open_days += 1
        if iso[:7] != month:
            next_month_dates.append(iso)
            next_month_auto += da
            next_month_net += dn
        elif su is not None and dt <= su:
            already_settled_dates.append(iso)
        else:
            in_month_dates.append(iso)
            in_month_auto += da
            in_month_net += dn

    uncovered_est = float(gap_estimate_diff) if uncovered_gap_dates else 0.0
    gap_diff = round((covered_gap_net - covered_gap_auto) + uncovered_est, 2)
    in_month_diff = round(in_month_net - in_month_auto, 2)
    next_month_diff = round(next_month_net - next_month_auto, 2)
    week_diff = round(week_net - week_auto, 2)
    projected_month_diff = round(float(settled_diff) + gap_diff + in_month_diff, 2)

    projected_ach = None
    if settled_auto is not None and settled_net is not None and settled_auto > 0:
        uncovered_auto = (week_auto / max(1, open_days)) * len(uncovered_gap_dates) if uncovered_gap_dates else 0.0
        uncovered_net = uncovered_auto + uncovered_est
        total_auto = float(settled_auto) + covered_gap_auto + in_month_auto + uncovered_auto
        total_net = float(settled_net) + covered_gap_net + in_month_net + uncovered_net
        if total_net > 0:
            projected_ach = round(total_auto / total_net * 100.0, 2)

    tier, label = safety_cushion(projected_month_diff)
    return {
        'month': month,
        'in_month_dates': in_month_dates,
        'next_month_dates': next_month_dates,
        'already_settled_dates': already_settled_dates,
        'gap_dates': gap_dates,
        'uncovered_gap_dates': uncovered_gap_dates,
        'week_diff': week_diff,
        'in_month_diff': in_month_diff,
        'next_month_diff': next_month_diff,
        'gap_diff': gap_diff,
        'projected_month_diff': projected_month_diff,
        'projected_achievement_pct': projected_ach,
        'safety_tier': tier,
        'safety_label': label,
    }


def _exact(stream, n):
    result = stream.read(n)
    if len(result) != n:
        raise OSError('incomplete')
    return result


def _ws_send(sock, obj):
    body = json.dumps(obj).encode('utf-8')
    length = len(body)
    if length < 126:
        header = bytes([0x81, 0x80 | length])
    elif length < 65536:
        header = b'\x81\xfe' + struct.pack('!H', length)
    else:
        header = b'\x81\xff' + struct.pack('!Q', length)
    mask = os.urandom(4)
    sock.sendall(header + mask + bytes(x ^ mask[i % 4] for i, x in enumerate(body)))


def _ws_recv(stream, want_id, events=None, max_frames=2048):
    buf = bytearray()
    for _ in range(max_frames):
        flags, byte2 = _exact(stream, 2)
        opcode = flags & 15
        masked = byte2 & 0x80
        size = byte2 & 0x7F
        if size == 126:
            size = struct.unpack('!H', _exact(stream, 2))[0]
        elif size == 127:
            size = struct.unpack('!Q', _exact(stream, 8))[0]
        mask = _exact(stream, 4) if masked else None
        if len(buf) + size > 4_000_000:
            raise ValueError('invalid frame')
        payload = _exact(stream, size)
        if mask:
            payload = bytes(x ^ mask[i % 4] for i, x in enumerate(payload))
        if opcode in (8, 9, 10):
            if opcode == 8:
                raise OSError('closed')
            continue
        if opcode not in (0, 1):
            raise ValueError('invalid frame')
        buf.extend(payload)
        if flags & 128:
            message = json.loads(buf)
            buf.clear()
            if message.get('id') == want_id:
                return message
            if events is not None and message.get('method'):
                events.append(message)
    raise OSError('timeout')


def _validate_ws_endpoint(endpoint):
    parsed = urlsplit(endpoint)
    if (parsed.scheme != 'ws' or parsed.hostname not in ('localhost', '127.0.0.1')
            or parsed.port != 9222 or not re.fullmatch('/devtools/page/[a-zA-Z0-9_-]+', parsed.path)):
        raise ValueError('unexpected endpoint')
    return parsed


def tabs():
    conn = http.client.HTTPConnection('127.0.0.1', 9222, timeout=2)
    try:
        conn.request('GET', '/json/list')
        return json.loads(conn.getresponse().read(1_000_000))
    finally:
        conn.close()


def _flatten_frames(node, out=None):
    if out is None:
        out = []
    if not isinstance(node, dict):
        return out
    fr = node.get('frame')
    if isinstance(fr, dict):
        out.append({
            'id': str(fr.get('id') or ''),
            'name': str(fr.get('name') or ''),
            'url': str(fr.get('url') or ''),
            'frag': str(fr.get('urlFragment') or ''),
        })
    for ch in node.get('childFrames') or []:
        _flatten_frames(ch, out)
    return out


# Scope all extraction to the visible shop detail tab. No synthetic input or query.
READ_BOARD_EXPRESSION = r"""(() => {
  const visible=e=>e.getClientRects().length>0 && getComputedStyle(e).visibility!=='hidden'
  const login=[...document.querySelectorAll('input[type=password]')].some(visible)
  const tabs=[...document.querySelectorAll('.board-tab-container .ant-tabs-tab-btn')]
  const tab=tabs.find(e=>visible(e) && e.textContent.trim()==='门店工时明细')
  if(!tab) return {login, found:false}
  const range=[...document.querySelectorAll('.ant-picker-range input')].filter(visible)
      .map(e=>e.value.trim().replaceAll('/','-')).slice(0,2)
  if(!tab.closest('.ant-tabs-tab-active') && tab.getAttribute('aria-selected')!=='true')
    return {found:true, inactive:true}
  const panel=tab.closest('.board-tab-container').querySelector('.ant-tabs-tabpane-active')
  const blocks=[...(panel?.querySelectorAll('.block-container,.table-block')||[])].filter(visible)
  const table=blocks.find(el=>el.innerText.includes('自动排班工时') && /考勤工时|门店总工时/.test(el.innerText))
  if(!table || document.querySelector('.ant-spin-spinning')) return {found:true, loading:true}
  const fields=__FIELDS__
  const keep=(headers,cells)=>Object.fromEntries(headers.flatMap((name,i)=>
    fields.includes(name) ? [[name,cells[i]]] : []))
  const headers=[...table.querySelectorAll('.LKTable-col-header')].map(e=>e.innerText.replace(/\s/g,''))
  const cols=[...table.querySelectorAll('.LKTable-data-col')].map(c=>
    [...c.querySelectorAll('.LKTable-data-cell')].map(e=>e.innerText.trim()))
  let rows=[]
  if(headers.length===cols.length && headers.includes('自动排班工时') && cols[0].length &&
     cols.every(col=>col.length===cols[0].length)){
    rows=cols[0].map((_,r)=>keep(headers,cols.map(col=>col[r])))
  } else {
    // Rubik lays out the header followed by column-major values.
    const lines=table.innerText.split('上一页')[0].trim().split(/\r?\n/).map(x=>x.trim())
    const n=lines.findIndex((v,i)=>i>lines.indexOf('自动排班工时') && /.+分公司$/.test(v))
    if(n>0 && (lines.length-n)%n===0) {
      const count=(lines.length-n)/n
      const names=lines.slice(0,n)
      for(let i=0;i<count;i++) rows.push(keep(names,names.map((_,j)=>lines[n+j*count+i])))
    }
  }
  return {found:true,dateRange:range,rows,multiple:/\d+\s*\/\s*(?:[2-9]|\d{2,})\b/.test(table.innerText.split('上一页').pop())}
})()""".replace('__FIELDS__', json.dumps(EXEMPT_COLS + (
    '考勤工时', '门店总工时', '自动排班工时', '实际排班工时', '小时杯量达成比',
    '人效小时杯量', '实际小时杯量', '自动排班小时杯量', '净营业工时',
)))

COMPASS_HOSTS = {'navigator.lkcoffee.com', 'compass.lkcoffee.com', 'rubik.lkcoffee.com'}


def login_route(url):
    route = urlsplit(url)
    path = route.path + '/' + route.fragment.split('?')[0]
    return route.hostname == 'auth.lkcoffee.com' or bool(re.search(r'(?:^|/)login(?:/|$)', path, re.I))


# Navigation is restricted to named read-only views. Re-resolve CDP contexts after
# each transition because the workbench replaces its embedded frames.
OPEN_OPS = r"""(async()=>{
  const one=(sel,text)=>{
    const a=[...document.querySelectorAll(sel)].filter(e=>e.offsetWidth && e.innerText.trim()===text)
    return a.length===1 ? a[0] : null
  }
  const menu=one('.ant-menu-submenu-title','系统看板')
  if(!menu) return false
  if(!menu.parentElement.classList.contains('ant-menu-submenu-open')) menu.click()
  await new Promise(r=>setTimeout(r,800))
  const link=one('.ant-menu-item','运营线看板')
  if(!link) return false
  link.click()
  return true
})()"""

OPEN_BOARD = r"""(()=>{
  const links=[...document.querySelectorAll('a.board-public-name-link')].filter(e=>
    e.offsetWidth && e.innerText.trim()==='运营-人员管理看板')
  if(links.length!==1) return false
  links[0].click()
  return true
})()"""

BOARD_READY = r"""document.body.innerText.slice(0,120).includes('运营-人员管理看板') &&
  [...document.querySelectorAll('.ant-picker-range input')].filter(e=>e.offsetWidth).length===2"""

PICK_DATES = r"""(async()=>{
  const period=__PERIOD__
  const sleep=ms=>new Promise(r=>setTimeout(r,ms))
  const inputs=[...document.querySelectorAll('.ant-picker-range input')]
  const ready=()=>inputs.map(e=>e.value).join()===period.join()
  if(ready()) return true
  if(inputs.length!==2 || !document.body.innerText.slice(0,120).includes('运营-人员管理看板')) return false
  inputs[0].dispatchEvent(new MouseEvent('mousedown',{bubbles:true}))
  inputs[0].focus()
  inputs[0].click()
  await sleep(650)
  for(const date of period) {
    for(let count=0;count<14;count++) {
      const picker=document.querySelector('.ant-picker-dropdown:not(.ant-picker-dropdown-hidden)')
      if(!picker) return false
      const cells=[...picker.querySelectorAll('.ant-picker-cell-in-view[title]')].filter(e=>e.offsetWidth)
      const cell=cells.find(e=>e.title===date)
      if(cell){
        if(cell.classList.contains('ant-picker-cell-disabled')) return false
        cell.querySelector('.ant-picker-cell-inner')?.click()
        await sleep(450)
        break
      }
      if(!cells.length || count===13) return false
      const arrow=date<cells[0].title ? '.ant-picker-header-prev-btn' : '.ant-picker-header-next-btn'
      const button=[...picker.querySelectorAll(arrow)].find(e=>e.offsetWidth && getComputedStyle(e).visibility==='visible')
      if(!button) return false
      button.click()
      await sleep(300)
    }
  }
  return ready()
})()"""

QUERY_BOARD = r"""(()=> {
  if(!document.body.innerText.slice(0,120).includes('运营-人员管理看板')) return false
  const range=[...document.querySelectorAll('.ant-picker-range input')].map(e=>e.value)
  if(range.join()!==__PERIOD__.join()) return false
  const actions=[...document.querySelectorAll('.filter-button button.ant-btn-primary')].filter(e=>
    e.offsetWidth && !e.disabled && /^(查询|搜索)$/.test(e.innerText.replace(/\s/g,'')))
  if(actions.length!==1) return false
  actions[0].click()
  return true
})()"""

FOCUS_SHOP = r"""(()=> {
  if(!document.body.innerText.slice(0,120).includes('运营-人员管理看板')) return false
  const tabs=[...document.querySelectorAll('.board-tab-container .ant-tabs-tab-btn')].filter(e=>
    e.offsetWidth && e.innerText.trim()==='门店工时明细')
  if(tabs.length!==1) return false
  const tab=tabs[0]
  tab.scrollIntoView({block:'center'})
  if(tab.getAttribute('aria-selected')!=='true') tab.click()
  document.querySelector('.pc-dashboard')?.dispatchEvent(new Event('scroll'))
  return true
})()"""


def snapshot_compass(endpoint, start_iso, end_iso):
    parsed = _validate_ws_endpoint(endpoint)
    key = base64.b64encode(os.urandom(16)).decode()
    with socket.create_connection(('127.0.0.1', 9222), timeout=20) as sock, sock.makefile('rb') as stream:
        sock.sendall(('GET %s HTTP/1.1\r\nHost: 127.0.0.1:9222\r\nUpgrade: websocket\r\n'
                      'Connection: Upgrade\r\nSec-WebSocket-Version: 13\r\n'
                      'Sec-WebSocket-Key: %s\r\n\r\n' % (parsed.path, key)).encode())
        if b' 101 ' not in stream.readline(256):
            raise OSError('upgrade')
        headers = http.client.parse_headers(stream)
        digest = hashlib.sha1((key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').encode()).digest()
        if headers.get('Sec-WebSocket-Accept') != base64.b64encode(digest).decode():
            raise OSError('handshake')

        seq = [0]

        def call(method, params=None, events=None):
            seq[0] += 1
            cid = seq[0]
            msg = {'id': cid, 'method': method}
            if params is not None:
                msg['params'] = params
            _ws_send(sock, msg)
            return _ws_recv(stream, cid, events=events)

        def refresh_frames():
            ft = call('Page.getFrameTree')
            frames = _flatten_frames((ft.get('result') or {}).get('frameTree'))
            evs = []
            call('Runtime.enable', events=evs)
            ctxs = {}
            for ev in evs:
                if ev.get('method') == 'Runtime.executionContextCreated':
                    ctx = (ev.get('params') or {}).get('context') or {}
                    aux = ctx.get('auxData') or {}
                    if aux.get('isDefault') and aux.get('frameId'):
                        ctxs[aux['frameId']] = ctx.get('id')
            return frames, ctxs

        def eval_in(ctx_id, expression, user_gesture=False, timeout_ms=4000):
            params = {
                'expression': expression,
                'returnByValue': True,
                'timeout': timeout_ms,
                'silent': True,
                'userGesture': user_gesture,
                'awaitPromise': True,
            }
            if ctx_id is not None:
                params['contextId'] = ctx_id
            resp = call('Runtime.evaluate', params)
            return ((resp.get('result') or {}).get('result') or {}).get('value')

        period = json.dumps([start_iso, end_iso])
        def contexts():
            # Runtime.enable only enumerates existing contexts when newly enabled.
            call('Runtime.disable')
            frames, ids = refresh_frames()
            return [(urlsplit(fr['url']).hostname, ids[fr['id']]) for fr in frames
                    if fr['id'] in ids and urlsplit(fr['url']).scheme == 'https'
                    and urlsplit(fr['url']).hostname in COMPASS_HOSTS]

        def locate(host, expression, attempts=1):
            for i in range(attempts):
                if i:
                    time.sleep(.6)
                for domain, ctx in contexts():
                    if domain == host and eval_in(ctx, expression):
                        return ctx
            return None

        emit_progress(25, '定位指南针人员管理看板')
        board = locate('rubik.lkcoffee.com', BOARD_READY)
        if not board:
            for _, ctx in contexts():
                if eval_in(ctx, "[...document.querySelectorAll('input[type=password]')].some(e=>e.offsetWidth)"):
                    return dict(login=True)
            emit_progress(35, '打开系统看板 · 运营线看板')
            if not locate('compass.lkcoffee.com', OPEN_BOARD):
                if not locate('navigator.lkcoffee.com', OPEN_OPS):
                    return dict(found=False)
                time.sleep(2.5)
                if not locate('compass.lkcoffee.com', OPEN_BOARD, 8):
                    return dict(found=False)
            time.sleep(2.5)
            board = locate('rubik.lkcoffee.com', BOARD_READY, 12)
            if not board:
                return dict(found=False)

        emit_progress(51, '核对已结算日期范围')
        if not eval_in(board, PICK_DATES.replace('__PERIOD__', period), timeout_ms=13000):
            return dict(found=True, dateRange=[])
        emit_progress(65, '只读查询人员工时')
        if not eval_in(board, QUERY_BOARD.replace('__PERIOD__', period)):
            return dict(found=True, query_failed=True)
        time.sleep(3.2)
        emit_progress(80, '核对门店工时明细')
        if not eval_in(board, FOCUS_SHOP):
            return dict(found=True, inactive=True)
        time.sleep(1.9)
        for _ in range(10):
            snap = eval_in(board, READ_BOARD_EXPRESSION)
            if snap and snap.get('rows'):
                return snap
            time.sleep(.8)
        return dict(found=True, loading=True)


def read(today=None, month=None):
    emit_progress(12, '连接 Chrome 9222 并定位指南针会话')
    start_date, settled_until, err = resolve_mtd_window(today=today, month=month)
    if err:
        return dict(ok=False, reason=err)
    target_month = start_date.strftime('%Y-%m')
    reason = '未找到指南针标签页，请在专用 Chrome 打开人员管理看板的「门店工时明细」'
    try:
        pages = tabs()
    except Exception:
        return dict(ok=False, reason='无法连接 Chrome 9222，请先启动专用浏览器；也可手动填写本月已结算数据')

    for tab in pages if isinstance(pages, list) else []:
        if not isinstance(tab, dict) or tab.get('type') != 'page':
            continue
        title = str(tab.get('title', ''))
        url = str(tab.get('url', ''))
        host = urlsplit(url).hostname
        if host not in COMPASS_HOSTS and not (host == 'auth.lkcoffee.com' and COMPASS_TAB_RE.search(title + ' ' + url)):
            continue
        if login_route(url):
            reason = '指南针登录态已失效，请在专用 Chrome 重新登录后重试'
            continue
        try:
            snap = snapshot_compass(tab['webSocketDebuggerUrl'], start_date.isoformat(), settled_until.isoformat())
            if not isinstance(snap, dict):
                reason = '指南针页面响应异常，请确认看板已加载'
                continue
            if snap.get('login'):
                reason = '指南针尚未登录，请先登录并重试'
                continue
            if not snap.get('found'):
                reason = '已找到指南针，请打开「%s → 门店工时明细」后重试' % BOARD_NAME
                continue
            if snap.get('query_failed'):
                reason = '未找到唯一的工时查询按钮，请检查人员管理看板'
                continue
            if snap.get('inactive'):
                reason = '请在人员管理看板切换至「门店工时明细」'
                continue
            if snap.get('loading'):
                reason = '工时明细尚未加载完成，请等待查询结果后重试'
                continue
            if snap.get('dateRange') != [start_date.isoformat(), settled_until.isoformat()]:
                reason = '请在指南针查询 %s 至 %s 的已结算工时，再重新拉取' % (start_date, settled_until)
                continue
            active = [row for row in (snap.get('rows') or []) if any(
                (_num(row.get(key)) or 0) > 0 for key in ('考勤工时', '门店总工时', '自动排班工时'))]
            if snap.get('multiple') or len(active) > 1:
                reason = '检测到多条工时明细，请在指南针筛选单一门店'
                continue
            emit_progress(92, '核算净营业工时、工时差异与达成比')
            parsed, parse_err = parse_compass_labor_rows(
                active,
                target_month,
                start_date,
                settled_until,
                kpis=snap.get('kpis') or [],
            )
            if parsed:
                emit_progress(100, '指南针本月已结算工时同步完成')
                return dict(ok=True, **parsed)
            reason = parse_err or '未识别到有效门店工时明细'
        except Exception:
            reason = '指南针看板暂不可读，请确认页面已加载完成'

    return dict(ok=False, reason=reason + '；也可手动输入兜底')


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--month')
    args = parser.parse_args()
    print(json.dumps(read(month=args.month), ensure_ascii=False))
