"""Read only visible LEAP baseline and attendance cells. Never navigate, mutate or persist page data."""
import argparse
import base64
import datetime
import hashlib
import http.client
import json
import os
import re
import socket
import struct
import sys
import time
from urllib.parse import urlsplit


def emit_progress(percent, step):
    """Emit a structured JSONL progress event on stderr for the Electron host."""
    try:
        pct = max(0, min(100, int(percent)))
        sys.stderr.write(json.dumps({'type': 'progress', 'percent': pct, 'step': str(step)}, ensure_ascii=False) + '\n')
        sys.stderr.flush()
    except Exception:
        pass

# Static expression only: no input interpolated, no events, no network calls, ES6-safe (no optional chaining).
FRAME_EXPRESSION = r"""(function() {
  function isVisible(el) {
    return el && el.getClientRects && el.getClientRects().length > 0;
  }
  function cleanText(s, limit) {
    return String(s || '').replace(/\s+/g, ' ').trim().slice(0, limit || 80);
  }
  function directText(el) {
    var clone = el.cloneNode(true);
    var nested = clone.querySelectorAll('table');
    for (var i = 0; i < nested.length; i++) nested[i].remove();
    return cleanText(clone.innerText || clone.textContent || '', 80);
  }
  function directTrs(table) {
    var out = [];
    var kids = table.children || [];
    for (var i = 0; i < kids.length; i++) {
      var ch = kids[i];
      var tag = ch.tagName;
      if (tag === 'TR') {
        out.push(ch);
      } else if (tag === 'THEAD' || tag === 'TBODY' || tag === 'TFOOT') {
        var sub = ch.children || [];
        for (var j = 0; j < sub.length; j++) {
          if (sub[j].tagName === 'TR') out.push(sub[j]);
        }
      }
    }
    return out;
  }
  function rowCells(tr) {
    var out = [];
    var kids = tr.children || [];
    for (var i = 0; i < kids.length; i++) {
      var c = kids[i];
      var t = c.tagName;
      if (t === 'TH' || t === 'TD' || c.getAttribute('role') === 'cell' ||
          c.getAttribute('role') === 'columnheader' || c.getAttribute('role') === 'gridcell') {
        out.push(directText(c));
      }
    }
    return out;
  }
  function extractTable(table) {
    var trs = directTrs(table).filter(isVisible).slice(0, 120);
    return trs.map(rowCells).filter(function(r) { return r.length > 0; });
  }
  function extractSplitWrapper(wrap) {
    var head = wrap.querySelector('.el-table__header-wrapper table, .ivu-table-header table, .ant-table-header table, .vxe-table--header-wrapper table');
    var body = wrap.querySelector('.el-table__body-wrapper table, .ivu-table-body table, .ant-table-body table, .vxe-table--body-wrapper table');
    if (!head && !body) return null;
    var hRows = head ? directTrs(head).map(rowCells).filter(function(r) { return r.length > 0; }) : [];
    var bRows = body ? directTrs(body).filter(isVisible).slice(0, 120).map(rowCells).filter(function(r) { return r.length > 0; }) : [];
    var fixed = wrap.querySelector('.el-table__fixed .el-table__fixed-body-wrapper table, .ivu-table-fixed .ivu-table-fixed-body table, .ant-table-fixed-left table');
    if (fixed && bRows.length) {
      var fRows = directTrs(fixed).filter(isVisible).slice(0, 120).map(rowCells);
      if (fRows.length === bRows.length) {
        var fHead = wrap.querySelector('.el-table__fixed .el-table__fixed-header-wrapper table, .ivu-table-fixed .ivu-table-fixed-header table');
        if (fHead && hRows.length) {
          var fhRows = directTrs(fHead).map(rowCells);
          if (fhRows.length === hRows.length) {
            hRows = hRows.map(function(r, idx) {
              return r.map(function(c, ci) { return c || (fhRows[idx][ci] || ''); });
            });
          }
        }
        bRows = bRows.map(function(r, idx) {
          return r.map(function(c, ci) { return c || (fRows[idx][ci] || ''); });
        });
      }
    }
    var merged = hRows.concat(bRows);
    return merged.length ? merged : null;
  }
  function collectRoots(doc, depth, acc) {
    if (!doc || depth > 4) return;
    acc.push(doc);
    var all = doc.querySelectorAll ? doc.querySelectorAll('*') : [];
    for (var i = 0; i < all.length && acc.length < 12; i++) {
      if (all[i].shadowRoot) collectRoots(all[i].shadowRoot, depth + 1, acc);
    }
    var frames = doc.querySelectorAll ? doc.querySelectorAll('iframe') : [];
    for (var j = 0; j < frames.length && acc.length < 12; j++) {
      try {
        if (frames[j].contentDocument) collectRoots(frames[j].contentDocument, depth + 1, acc);
      } catch (e) {}
    }
  }
  var roots = [];
  collectRoots(document, 0, roots);
  var tables = [];
  var headers = [];
  var headerSeen = {};
  var detectedDates = [];
  var dateSeen = {};
  function pushHeader(txt) {
    var t = cleanText(txt, 24);
    if (!t || headerSeen[t] || headers.length >= 24) return;
    headerSeen[t] = 1;
    headers.push(t);
  }
  function pushDate(txt) {
    var t = cleanText(txt, 60);
    if (!t || dateSeen[t] || detectedDates.length >= 20) return;
    if (/\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}|\d{1,2}[-/.月]\d{1,2}/.test(t)) {
      dateSeen[t] = 1;
      detectedDates.push(t);
    }
  }
  for (var ri = 0; ri < roots.length; ri++) {
    var root = roots[ri];
    var wrappers = root.querySelectorAll ? root.querySelectorAll('.el-table, .ivu-table-wrapper, .ant-table, .vxe-table') : [];
    for (var wi = 0; wi < wrappers.length && tables.length < 16; wi++) {
      var merged = extractSplitWrapper(wrappers[wi]);
      if (merged) tables.push(merged);
    }
    var tbls = root.querySelectorAll ? root.querySelectorAll('table,[role=grid],[role=table]') : [];
    for (var ti = 0; ti < tbls.length && tables.length < 24; ti++) {
      var tb = tbls[ti];
      if (!isVisible(tb)) continue;
      var rows = extractTable(tb);
      if (rows.length) tables.push(rows);
      var ths = tb.querySelectorAll('th,[role=columnheader]');
      for (var hi = 0; hi < ths.length; hi++) pushHeader(directText(ths[hi]));
    }
    var ivuTabs = root.querySelectorAll ? root.querySelectorAll('.ivu-tabs-tab, .ivu-select-selected-value, .ivu-form-item-content, .el-tabs__item') : [];
    for (var xi = 0; xi < ivuTabs.length; xi++) {
      var txt = cleanText(ivuTabs[xi].innerText || ivuTabs[xi].textContent || '', 60);
      if (txt.length <= 45) pushDate(txt);
    }
  }
  var bodyText = (document.body && document.body.innerText) ? document.body.innerText : '';
  var lines = bodyText.split('\n').slice(0, 200).map(function(l) {
    return l.trim().split(/\t+|\s{2,}/);
  }).filter(function(r) { return r.length > 0 && r[0]; });
  if (lines.length) tables.push(lines);

  var sw = null;
  var isSw = (location.hostname && location.hostname.indexOf('scheduleweb') >= 0) ||
             !!document.querySelector('table.shopedit');
  if (isSw) {
    sw = { deptId: null, selectWeek: [], weeks: [], aiSchedulePullTime: '' };
    var anchor = document.querySelector('table.shopedit') || document.querySelector('#app');
    var vm = null;
    while (anchor) {
      if (anchor.__vue__) { vm = anchor.__vue__; break; }
      anchor = anchor.parentElement;
    }
    var cur = vm;
    for (var depth = 0; depth < 12 && cur; depth++) {
      var data = cur.$data || {};
      if (!sw.deptId) {
        var did = (data.searchForm && data.searchForm.ehrDeptId) || data.exhibitionEhrDeptId;
        if (did && Number(did) > 0) sw.deptId = Number(did);
      }
      if (!sw.selectWeek.length && Array.isArray(data.selectWeek) && data.selectWeek.length === 7) {
        sw.selectWeek = data.selectWeek.slice(0, 7).map(String);
      }
      if (!sw.weeks.length && Array.isArray(data.weeks)) {
        sw.weeks = data.weeks.slice(0, 12).map(function(w) {
          return {
            name: w && w.name ? String(w.name) : '',
            value: w && Array.isArray(w.value) ? w.value.slice(0, 7).map(String) : []
          };
        });
      }
      var store = cur.$store;
      if (store && store.state) {
        if (!sw.deptId && store.state.userData && Number(store.state.userData.deptId) > 0) {
          sw.deptId = Number(store.state.userData.deptId);
        }
        if (!sw.aiSchedulePullTime && store.state.schedule && store.state.schedule.shopInfo &&
            store.state.schedule.shopInfo.aiSchedulePullTime) {
          sw.aiSchedulePullTime = String(store.state.schedule.shopInfo.aiSchedulePullTime);
        }
      }
      cur = cur.$parent;
    }
  }
  return {
    url: location.href,
    title: document.title || '',
    login: !!document.querySelector('input[type=password]') && /登录|login/i.test(bodyText),
    tables: tables,
    headers: headers,
    detected_dates: detectedDates,
    scheduleweb: sw
  };
})()"""

HEADER_KEYWORDS = (
    '日期', '时段', '推荐', '建议', '预估', '预计', '预测', '工时', '杯', '单',
    '商品', '人员', '人数', '排班', '姓名', '工号', '岗位', '员工', '班次', '值班',
    '合计', '总计', '星期', '周一', '周二', '周三', '周四', '周五', '周六', '周日',
    '异常', '备注', '原因', '状态', '训练', '冗余', '吝啬', '营业',
)
HOURS_LABEL_RE = re.compile(r'推荐工时|建议工时|系统推荐|预估工时|预测工时|参考工时|目标工时')
HOURS_EXCLUDE_RE = re.compile(r'排班工时|实排工时|实际工时|欠工时|超工时|理论工时|差异工时')
CUPS_LABEL_RE = re.compile(r'预[测计估]杯量|预[测计估]杯数|商品预测数|预[测计估]商品数')
ORDERS_LABEL_RE = re.compile(r'预[测计估]单量|预[测计估]订单')
WEEKDAY_MAP = {'一': 0, '二': 1, '三': 2, '四': 3, '五': 4, '六': 5, '日': 6, '天': 6}


def _scheduleweb_fetch_expression(dept_id, dates):
    """Build a strictly read-only sequential GET expression for scheduleweb."""
    if not isinstance(dept_id, int) or isinstance(dept_id, bool) or dept_id <= 0:
        raise ValueError('invalid dept id')
    iso_dates = []
    for d in dates:
        if not re.fullmatch(r'\d{4}-\d{2}-\d{2}', d):
            raise ValueError('invalid date')
        iso_dates.append(d)
    cfg = json.dumps({'deptId': dept_id, 'dates': iso_dates})
    return (
        '(async function(){'
        'var cfg=' + cfg + ';'
        'var out=[];'
        'for(var i=0;i<cfg.dates.length;i++){'
        'var dt=cfg.dates[i];'
        'var u="/api/attendanceweb/schedule/getScheduleInfo.do_?scheduleDeptId="+cfg.deptId+"&scheduleDate="+encodeURIComponent(dt);'
        'if(location.origin!=="https://scheduleweb.lkcoffee.com") return null;'
        'var r=await fetch(u,{method:"GET",credentials:"include",redirect:"error"});'
        'var j=await r.json();'
        'out.push({date:dt,success:!!j.success,msg:j.msg||"",data:j.data||null});'
        'if(i<cfg.dates.length-1){await new Promise(function(res){setTimeout(res,2400);});}'
        '}'
        'return out;'
        '})()'
    )


def _scheduleweb_single_day_expression(dept_id, iso_date):
    """Build a strictly read-only single-day GET expression for scheduleweb."""
    if not isinstance(dept_id, int) or isinstance(dept_id, bool) or dept_id <= 0:
        raise ValueError('invalid dept id')
    if not re.fullmatch(r'\d{4}-\d{2}-\d{2}', iso_date):
        raise ValueError('invalid date')
    cfg = json.dumps({'deptId': dept_id, 'date': iso_date})
    return (
        '(async function(){'
        'var cfg=' + cfg + ';'
        'var u="/api/attendanceweb/schedule/getScheduleInfo.do_?scheduleDeptId="+cfg.deptId+"&scheduleDate="+encodeURIComponent(cfg.date);'
        'if(location.origin!=="https://scheduleweb.lkcoffee.com") return null;'
        'var r=await fetch(u,{method:"GET",credentials:"include",redirect:"error"});'
        'var j=await r.json();'
        'return {date:cfg.date,success:!!j.success,msg:j.msg||"",data:j.data||null};'
        '})()'
    )


def exact(stream, n):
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
    masked = bytes(x ^ mask[i % 4] for i, x in enumerate(body))
    sock.sendall(header + mask + masked)


def _ws_recv(stream, want_id, events=None, max_frames=2048):
    buf = bytearray()
    for _ in range(max_frames):
        flags, byte2 = exact(stream, 2)
        opcode = flags & 15
        masked = byte2 & 0x80
        size = byte2 & 0x7F
        if size == 126:
            size = struct.unpack('!H', exact(stream, 2))[0]
        elif size == 127:
            size = struct.unpack('!Q', exact(stream, 8))[0]
        if masked:
            mask = exact(stream, 4)
        else:
            mask = None
        if len(buf) + size > 4_000_000:
            raise ValueError('invalid frame')
        payload = exact(stream, size)
        if mask:
            payload = bytes(x ^ mask[i % 4] for i, x in enumerate(payload))
        if opcode in (8, 9, 10):
            # Ignore ping/pong control frames; abort on close.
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


def _flatten_frame_tree(node, out=None):
    if out is None:
        out = []
    if not isinstance(node, dict):
        return out
    frame = node.get('frame')
    if isinstance(frame, dict):
        url = str(frame.get('url') or '')
        if url and url != 'about:blank':
            out.append({
                'id': str(frame.get('id') or ''),
                'url': url,
                'name': str(frame.get('name') or ''),
            })
    for child in node.get('childFrames') or []:
        _flatten_frame_tree(child, out)
    return out


def _frame_label(url, idx=0):
    if not url:
        return '主文档' if idx == 0 else 'iframe'
    parsed = urlsplit(url)
    host = parsed.hostname or ''
    if host == 'scheduleweb.lkcoffee.com' and parsed.path == '/schedule/shop/edit':
        return host + parsed.path
    return '主文档' if idx == 0 else 'iframe'


def _validate_ws_endpoint(endpoint):
    parsed = urlsplit(endpoint)
    if (parsed.scheme != 'ws' or parsed.hostname not in ('localhost', '127.0.0.1')
            or parsed.port != 9222 or not re.fullmatch('/devtools/page/[a-zA-Z0-9_-]+', parsed.path)):
        raise ValueError('unexpected endpoint')
    return parsed


class WeekUnavailable(Exception):
    pass


def week_expression(iso_dates, change=False):
    """Only the exact schedule-date selector can be changed. No form or shift actions."""
    return r"""(async (dates,change)=>{
      if(location.origin!=='https://scheduleweb.lkcoffee.com' ||
         location.pathname!=='/schedule/shop/edit') return 'unsafe'
      const visible=e=>e.getClientRects().length && getComputedStyle(e).visibility==='visible'
      const range=dates[0]+'~'+dates[6]
      const controls=[...document.querySelectorAll('.ivu-select')].filter(e=>
        visible(e) && /第\s*\d+\s*周/.test(e.innerText))
      if(controls.length!==1) return 'unknown'
      const root=controls[0]
      const items=()=>[...root.querySelectorAll('li.ivu-select-item')].filter(e=>{
        const match=e.textContent.trim().match(/^第\d+周（(\d{4}\/\d\d\/\d\d~\d{4}\/\d\d\/\d\d)）$/)
        return match && match[1].replaceAll('/','-')===range &&
          !e.classList.contains('ivu-select-item-disabled')
      })
      const ready=()=>{
        const days=[...document.querySelectorAll('.ivu-tabs-tab')].filter(visible)
          .map(e=>e.innerText.match(/\d{4}-\d\d-\d\d/)?.[0]).filter(Boolean)
        return items().length===1 && items()[0].classList.contains('ivu-select-item-selected')
          && days.join()===dates.join()
      }
      if(ready()) return 'ready'
      if(!change || items().length!==1) return 'missing'
      const blocked=()=>[...document.querySelectorAll('.ivu-modal-wrap,.ivu-drawer-wrap')].some(visible)
      if(blocked() || document.body.innerText.includes('未保存') ||
         document.activeElement?.matches('input,textarea,[contenteditable=true]')) return 'blocked'
      const sleep=ms=>new Promise(r=>setTimeout(r,ms))
      if(!items()[0].classList.contains('ivu-select-item-selected')){
        if(!visible(items()[0])) root.querySelector('.ivu-select-selection')?.click()
        await sleep(400)
        const options=items()
        if(blocked() || options.length!==1 || !visible(options[0])) return 'blocked'
        options[0].click()
      }
      for(let i=0;i<24;i++){
        await sleep(250)
        if(blocked()) return 'blocked'
        if(ready()) return 'ready'
      }
      return 'timeout'
    })(""" + json.dumps(iso_dates) + ',' + json.dumps(change) + ')'


def snapshot(endpoint, dates=None, need_attendance=False):
    parsed = _validate_ws_endpoint(endpoint)
    key = base64.b64encode(os.urandom(16)).decode()
    with socket.create_connection(('127.0.0.1', 9222), timeout=15) as sock, sock.makefile('rb') as stream:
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

        frame_list = []
        contexts = {}
        try:
            ft_resp = call('Page.getFrameTree')
            frame_list = _flatten_frame_tree((ft_resp.get('result') or {}).get('frameTree'))
        except Exception:
            frame_list = []

        events = []
        try:
            call('Runtime.enable', events=events)
            for ev in events:
                if ev.get('method') == 'Runtime.executionContextCreated':
                    ctx = (ev.get('params') or {}).get('context') or {}
                    aux = ctx.get('auxData') or {}
                    if aux.get('isDefault') and aux.get('frameId'):
                        contexts[aux['frameId']] = ctx.get('id')
        except Exception:
            pass

        if not frame_list:
            frame_list = [{'id': '', 'url': '', 'name': ''}]

        frames = []
        for idx, fr in enumerate(frame_list):
            fid = fr['id']
            ctx_id = contexts.get(fid)
            if fid and ctx_id is None:
                try:
                    iw = call('Page.createIsolatedWorld', {'frameId': fid, 'worldName': 'leap_read'})
                    ctx_id = (iw.get('result') or {}).get('executionContextId')
                except Exception:
                    ctx_id = None
            params = {
                'expression': FRAME_EXPRESSION,
                'returnByValue': True,
                'timeout': 2500,
                'silent': True,
                'userGesture': False,
            }
            if ctx_id is not None:
                params['contextId'] = ctx_id
            elif idx > 0:
                continue
            try:
                resp = call('Runtime.evaluate', params)
                val = ((resp.get('result') or {}).get('result') or {}).get('value')
            except Exception:
                continue
            if not isinstance(val, dict):
                continue
            frame_info = {
                'frame_id': fid,
                'frame_label': _frame_label(val.get('url') or fr['url'], idx),
                'url': val.get('url') or fr['url'],
                'title': val.get('title') or '',
                'login': bool(val.get('login')),
                'tables': val.get('tables') or [],
                'headers': val.get('headers') or [],
                'detected_dates': val.get('detected_dates') or [],
                'scheduleweb': val.get('scheduleweb'),
                'scheduleweb_payloads': None,
                'scheduleweb_fetch_ctx': ctx_id,
            }
            sw = frame_info['scheduleweb']
            if (isinstance(sw, dict) and isinstance(sw.get('deptId'), int)
                    and sw['deptId'] > 0 and dates and not frame_info['login']):
                iso_dates = [d.isoformat() if isinstance(d, datetime.date) else str(d) for d in dates]
                emit_progress(35, '核对 LEAP 排班日期')
                def verify_week(change):
                    options = dict(params, expression=week_expression(iso_dates, change),
                                   awaitPromise=True, timeout=7500)
                    status = call('Runtime.evaluate', options).get('result', {}).get('result', {}).get('value')
                    if status == 'missing' and change:
                        raise WeekUnavailable('LEAP 尚未开放该周排班基线，可改用参考上周或手动录入')
                    if status != 'ready':
                        raise WeekUnavailable('无法确认目标周，请检查门店排班页是否加载完成或有待处理弹窗')
                verify_week(True)
                collected = []
                try:
                    for di, iso_dt in enumerate(iso_dates):
                        pct = 45 + int(di * 40 / max(1, len(iso_dates) - 1))
                        emit_progress(pct, '逐日只读采集 (%d/%d · %s)' % (di + 1, len(iso_dates), iso_dt[5:].replace('-', '/')))
                        fetch_params = {
                            'expression': _scheduleweb_single_day_expression(sw['deptId'], iso_dt),
                            'awaitPromise': True,
                            'returnByValue': True,
                            'timeout': 8000,
                            'silent': True,
                            'userGesture': False,
                        }
                        if ctx_id is not None:
                            fetch_params['contextId'] = ctx_id
                        f_resp = call('Runtime.evaluate', fetch_params)
                        f_val = ((f_resp.get('result') or {}).get('result') or {}).get('value')
                        if not isinstance(f_val, dict):
                            collected = None
                            break
                        collected.append(f_val)
                        if di < len(iso_dates) - 1:
                            time.sleep(2.4)
                    if isinstance(collected, list) and len(collected) == 7:
                        frame_info['scheduleweb_payloads'] = collected
                except Exception:
                    frame_info['scheduleweb_payloads'] = None
                if not frame_info['scheduleweb_payloads']:
                    raise WeekUnavailable('LEAP 逐日读取未完成，请检查网络和排班页登录状态')
                verify_week(False)
                frames = [frame_info]
                break
            frame_info.pop('scheduleweb_fetch_ctx', None)
            frames.append(frame_info)

        if not frames:
            raise OSError('no readable frames')
        return {
            'login': all(f['login'] for f in frames),
            'frames': frames,
            'tables': [t for f in frames for t in f['tables']],
        }


def next_week(today):
    monday = today + datetime.timedelta(days=7 - today.weekday())
    return [monday + datetime.timedelta(days=i) for i in range(7)]


def resolve_dates(today=None, reference_week=None, target_week=None):
    """Resolve the 7 calendar dates relative to target_week (preferred) or calendar next week."""
    if target_week:
        parsed = datetime.date.fromisoformat(target_week)
        target_monday = parsed - datetime.timedelta(days=parsed.weekday())
    else:
        target_monday = next_week(today or datetime.date.today())[0]
    mapping = {
        None: (0, '下周'),
        'current': (7, '本周'),
        'prev': (7, '上周'),
        'prev2': (14, '前两周'),
    }
    if reference_week not in mapping:
        raise ValueError('invalid reference week')
    offset_days, label = mapping[reference_week]
    start = target_monday - datetime.timedelta(days=offset_days)
    return [start + datetime.timedelta(days=i) for i in range(7)], label, offset_days


def extract_date(cell, ref_year=None, fallback_dates=None):
    text = str(cell or '')
    m = re.search(r'(?<!\d)(\d{4})[-年/.](\d{1,2})[-月/.](\d{1,2})(?!\d)', text)
    if m:
        y, month, day = map(int, m.groups())
        try:
            return datetime.date(y, month, day)
        except ValueError:
            return None
    m = re.search(r'(?<!\d)(\d{1,2})[-月/.](\d{1,2})(?!\d)', text)
    if m:
        month, day = map(int, m.groups())
        if fallback_dates:
            for d in fallback_dates:
                if d.month == month and d.day == day:
                    return d
        if ref_year:
            try:
                return datetime.date(ref_year, month, day)
            except ValueError:
                return None
    wm = re.search(r'(?:星期|周)([一二三四五六日天])\s*[（(]?\s*(\d{1,2})\s*[日号]?\s*[）)]?(?!\d)', text)
    if wm and fallback_dates:
        wd = WEEKDAY_MAP[wm.group(1)]
        dom = int(wm.group(2))
        for d in fallback_dates:
            if d.weekday() == wd and d.day == dom:
                return d
    return None


def day_index(cell, dates):
    text = str(cell or '')
    m = re.search(r'(?<!\d)(?:(\d{4})[-年/.])?(\d{1,2})[-月/.](\d{1,2})(?!\d)', text)
    if m:
        y, month, day = m.groups()
        for i, d in enumerate(dates):
            if (not y or int(y) == d.year) and d.month == int(month) and d.day == int(day):
                return i
    wm = re.search(r'(?:星期|周)([一二三四五六日天])\s*[（(]?\s*(\d{1,2})\s*[日号]?\s*[）)]?(?!\d)', text)
    if wm:
        wd = WEEKDAY_MAP[wm.group(1)]
        dom = int(wm.group(2))
        for i, d in enumerate(dates):
            if d.weekday() == wd and d.day == dom:
                return i
    return None


def number(cell):
    match = re.fullmatch(
        r'\s*([\d,]+(?:\.\d+)?)\s*(?:hrs?|h|小时|工时|杯|单|件)?\s*',
        str(cell or ''),
        re.I,
    )
    if match:
        return float(match[1].replace(',', ''))
    return None


def _classify_field(label):
    clean = str(label or '').replace(' ', '')
    if HOURS_LABEL_RE.search(clean) and not HOURS_EXCLUDE_RE.search(clean):
        return 'hours'
    if CUPS_LABEL_RE.search(clean):
        return 'cups'
    if ORDERS_LABEL_RE.search(clean):
        return 'orders'
    return ''


def parse(rows, dates):
    rows = [[str(x).strip() for x in row] for row in rows if row]
    if not rows:
        return None
    width = max(map(len, rows))
    transpose = list(zip(*(r + [''] * (width - len(r)) for r in rows)))
    for grid in (rows, transpose):
        for idx, header in enumerate(grid):
            indices = [day_index(s, dates) for s in header]
            if not all(indices.count(i) == 1 for i in range(7)):
                continue
            found = {}
            for row in grid[idx + 1:]:
                if sum(day_index(s, dates) is not None for s in row) >= 2:
                    break
                label = ''.join(row[:2])
                field = _classify_field(label)
                if field and all(indices.index(i) < len(row) for i in range(7)):
                    values = [number(row[indices.index(i)]) for i in range(7)]
                    if all(v is not None and 0 <= v <= 1000000 for v in values):
                        found.setdefault(field, values)
            if 'hours' in found and all(0 <= h <= 1000 for h in found['hours']) and any(found['hours']):
                return [dict(date=d.isoformat(), **{k: v[i] for k, v in found.items()})
                        for i, d in enumerate(dates)]
    return None


def detect_any_week(rows, ref_year):
    """Detect any contiguous Monday..Sunday 7-day block in rows.
    Returns (dates, parsed_days_or_None).
    """
    rows = [[str(x).strip() for x in row] for row in rows if row]
    if not rows:
        return None, None
    width = max(map(len, rows))
    transpose = list(zip(*(r + [''] * (width - len(r)) for r in rows)))
    first_dates = None
    for grid in (rows, transpose):
        for header in grid:
            parsed_dates = [extract_date(c, ref_year=ref_year) for c in header]
            unique_sorted = sorted({d for d in parsed_dates if d is not None})
            for i in range(len(unique_sorted) - 6):
                cand = unique_sorted[i:i + 7]
                if (cand[0].weekday() == 0
                        and all((cand[k] - cand[0]).days == k for k in range(7))):
                    if first_dates is None:
                        first_dates = cand
                    result = parse(rows, cand)
                    if result:
                        return cand, result
    return first_dates, None


def _parse_slot_tick(slot):
    if not isinstance(slot, dict):
        return None
    raw = slot.get('startTime')
    if raw is None or str(raw).strip() == '':
        raw = slot.get('halfHour')
    if raw is None:
        return None
    text = str(raw).strip()
    m = re.match(r'^(?:\d{4}-\d\d-\d\d\s+)?(\d{1,2}):(00|30)(?::\d{2})?(?:\s*[-~–—]\s*\d{1,2}:(?:00|30)(?::\d{2})?)?$', text)
    if not m:
        return None
    hour = int(m[1])
    minute = int(m[2])
    if not (0 <= hour <= 23):
        return None
    return hour * 2 + minute // 30


def _parse_scheduleweb_day(payload):
    data = payload.get('data') if isinstance(payload, dict) else None
    if not isinstance(data, dict):
        return None
    gp = data.get('goodsPredict')
    if not isinstance(gp, list):
        gp = []
    hours = round(sum(float(x.get('recEmpNum') or 0) for x in gp if isinstance(x, dict)) * 0.5, 2)
    curve = [0.0] * 48
    curve_hits = 0
    for slot in gp:
        if not isinstance(slot, dict):
            continue
        tick = _parse_slot_tick(slot)
        if tick is None or slot.get('recEmpNum') is None:
            continue
        if 0 <= tick < 48:
            try:
                val = float(slot.get('recEmpNum'))
            except (TypeError, ValueError):
                continue
            if val >= 0:
                curve[tick] = round(val, 2)
                if val > 0:
                    curve_hits += 1
    has_cups = any(
        isinstance(x, dict) and 'validItemValue' in x and x.get('validItemValue') is not None
        for x in gp
    )
    entry = {'hours': hours}
    if has_cups:
        entry['cups'] = int(round(sum(
            float(x.get('validItemValue') or 0) for x in gp if isinstance(x, dict)
        )))
        hourly = {}
        for slot in gp:
            if not isinstance(slot, dict) or slot.get('validItemValue') is None:
                continue
            tick = _parse_slot_tick(slot)
            if tick is not None:
                key = '%02d:00' % (tick // 2)
                hourly[key] = hourly.get(key, 0) + float(slot['validItemValue'])
        if hourly and round(sum(hourly.values())) == entry['cups']:
            entry['hourly_cups'] = hourly
    closed = bool(data.get('isPlanClosed') or data.get('isFocusClosed'))
    entry['plan_closed'] = bool(data.get('isPlanClosed'))
    # Non-trading holidays can lack both a planned closure and a forecast.
    closed = closed or (data.get('isSale') is False and not gp
                        and not data.get('businessStartTime') and not data.get('businessEndTime'))
    entry['closed'] = closed
    if closed:
        entry.pop('hourly_cups', None)
        entry.update(hours=0, cups=0, recommended_curve=None, curve_source='fallback')
    else:
        if curve_hits > 0:
            entry['recommended_curve'] = curve
            entry['curve_source'] = 'leap'
        else:
            entry['recommended_curve'] = None
            entry['curve_source'] = 'fallback'
        for field, key in [('businessStartTime', 'business_open'), ('businessEndTime', 'business_close')]:
            if data.get(field):
                match = re.fullmatch(r'(?:\d{4}-\d\d-\d\d )?(\d{1,2}):(00|30)(?::00)?', str(data[field]))
                if not match:
                    return None
                entry[key] = int(match[1])*2 + int(match[2])//30
        if 'business_open' in entry or 'business_close' in entry:
            if not 0 <= entry.get('business_open', -1) < entry.get('business_close', -1) <= 48:
                return None
    return entry


def parse_scheduleweb_week(day_payloads, dates, ai_pull_time=''):
    """Parse 7 daily getScheduleInfo payloads into baseline days.
    Returns (days, None) on success or (None, diagnostic_reason) on failure.
    """
    if not isinstance(day_payloads, list) or len(day_payloads) != 7:
        return None, '未获取到完整 7 天排班数据'
    by_date = {}
    for item in day_payloads:
        if isinstance(item, dict) and item.get('date') and item.get('success'):
            by_date[item['date']] = item
    days = []
    for d in dates:
        iso = d.isoformat()
        payload = by_date.get(iso)
        if not payload:
            return None, '缺少 %s 的 LEAP 排班数据' % iso
        if (payload.get('data') or {}).get('scheduleDate', iso) != iso:
            return None, 'LEAP 返回日期与目标周不符'
        parsed = _parse_scheduleweb_day(payload)
        if parsed is None:
            return None, '%s 的 LEAP 返回结构异常' % iso
        days.append(dict(date=iso, **parsed))
    if (any(not day['closed'] and day['hours'] <= 0 for day in days)
            or all(day['closed'] and not day['plan_closed'] for day in days)
            and all(not (p.get('data') or {}).get('isFocusClosed') for p in day_payloads)):
        hint = ('（LEAP 推荐预计 %s 放出）' % ai_pull_time
                if re.fullmatch(r'\d{4}-\d\d-\d\d \d\d:\d\d(?::\d\d)?', ai_pull_time) else '')
        return None, 'LEAP 尚未开放该周完整排班基线，可改用参考上周或手动录入' + hint
    return days, None


def attendance_scheduleweb(day_payloads, dates):
    """Derive trailing consecutive working days from 7 daily getScheduleInfo payloads."""
    if not isinstance(day_payloads, list) or len(day_payloads) != 7:
        return []
    by_date = {}
    for item in day_payloads:
        if isinstance(item, dict) and item.get('date') and item.get('success') and isinstance(item.get('data'), dict):
            by_date[item['date']] = item['data']
    if len(by_date) != 7:
        return []

    day_closed = []
    day_working = []
    day_scheduled = []
    employees = {}
    for d in dates:
        data = by_date[d.isoformat()]
        closed = bool(data.get('isPlanClosed') or data.get('isFocusClosed'))
        emps = data.get('scheduleEmpList')
        if not isinstance(emps, list):
            emps = []
        working = set()
        for e in emps:
            if not isinstance(e, dict):
                continue
            eid = str(e.get('employeeNo') or e.get('employeeId') or '').strip()
            ename = str(e.get('employeeName') or '').strip()
            if not (eid or ename):
                continue
            key = (eid, ename)
            employees[key] = True
            slist = e.get('scheduleList')
            if isinstance(slist, list):
                has_work = any(
                    isinstance(s, dict)
                    and s.get('startTime') and s.get('endTime')
                    and s.get('scheduleType') not in (0, '0', 'rest', 'leave', 'off')
                    for s in slist
                )
                if has_work:
                    working.add(key)
        day_closed.append(closed)
        day_working.append(working)
        day_scheduled.append(closed or len(working) > 0)

    out = []
    for key in employees:
        count = 0
        for i in range(6, -1, -1):
            if not day_scheduled[i]:
                count = None
                break
            if day_closed[i] or key not in day_working[i]:
                break
            count += 1
        if count is not None:
            out.append(dict(id=key[0], name=key[1], ending_consecutive_days=min(6, count)))
    return out


def attendance(tables, dates):
    """Only use explicit work/rest cells for the requested calendar week.
    A blank, unknown or ambiguous Sunday suffix must never reset a saved streak.
    """
    def orientations():
        for table in tables:
            rows = [[str(x).strip() for x in row] for row in table if row]
            if rows:
                yield rows
                width = max(map(len, rows))
                yield list(zip(*(r + [''] * (width - len(r)) for r in rows)))

    records = {}
    for rows in orientations():
        for pos, header in enumerate(rows):
            indices = [day_index(str(c), dates) for c in header]
            if not all(indices.count(i) == 1 for i in range(7)):
                continue
            names = [i for i, x in enumerate(header) if x in ('姓名', '伙伴', '员工', '伙伴姓名', '员工姓名', '人员')]
            ids = [i for i, x in enumerate(header) if x in ('工号', '员工编号', '员工ID', '伙伴ID')]
            if not names and not ids:
                continue
            for row in rows[pos + 1:]:
                if sum(day_index(str(cell), dates) is not None for cell in row) >= 2:
                    break
                if not row or len(row) <= max(indices.index(i) for i in range(7)):
                    continue
                name = row[names[0]].strip() if names and names[0] < len(row) else ''
                uid = row[ids[0]].strip() if ids and ids[0] < len(row) else ''
                if not (name or uid):
                    continue
                count = 0
                for i in range(6, -1, -1):
                    cell = str(row[indices.index(i)]).strip()
                    if re.fullmatch(r'休|休息|休假|公休|调休|年假|闭店停业|未排班|OFF|0(?:\.0)?(?:h|小时)?', cell, re.I):
                        break
                    if (re.fullmatch(r'早班|晚班|中班|通班|上班|出勤|在岗|(?:[1-9]|1\d|2[0-3])(?:\.5|\.0)?(?:h|小时)?', cell, re.I)
                            or re.search(r'\d{1,2}[:：]\d{2}\s*[-~–—至]\s*\d{1,2}[:：]\d{2}', cell)):
                        count += 1
                    else:
                        count = None
                        break
                if count is not None:
                    records.setdefault((uid, name), set()).add(min(6, count))
    return [dict(id=k[0], name=k[1], ending_consecutive_days=next(iter(v)))
            for k, v in records.items() if len(v) == 1]


def _safe_headers(raw_headers):
    """Keep only short table/metric header tokens so diagnostics never leak PII."""
    out = []
    seen = set()
    for h in raw_headers or []:
        t = re.sub(r'\s+', ' ', str(h or '')).strip()
        if not t or len(t) > 16 or t in seen:
            continue
        if t in HEADER_KEYWORDS or t in ('系统推荐工时', '预计杯量', '推荐工时'):
            seen.add(t)
            out.append(t)
        if len(out) >= 6:
            break
    return out


def _normalize_doc(doc):
    if isinstance(doc, dict) and isinstance(doc.get('frames'), list):
        return doc['frames']
    if isinstance(doc, dict):
        return [{
            'frame_label': '主文档',
            'url': '',
            'title': '',
            'login': bool(doc.get('login')),
            'tables': doc.get('tables') or [],
            'headers': doc.get('headers') or [],
            'detected_dates': doc.get('detected_dates') or [],
            'scheduleweb': doc.get('scheduleweb'),
            'scheduleweb_payloads': doc.get('scheduleweb_payloads'),
        }]
    return []


def tabs():
    conn = http.client.HTTPConnection('127.0.0.1', 9222, timeout=2)
    try:
        conn.request('GET', '/json/list')
        return json.loads(conn.getresponse().read(1_000_000))
    finally:
        conn.close()


def _detect_dates_from_strings(strings, ref_year):
    found = sorted({d for s in (strings or []) for d in [extract_date(s, ref_year=ref_year)] if d is not None})
    for i in range(len(found) - 6):
        cand = found[i:i + 7]
        if cand[0].weekday() == 0 and all((cand[k] - cand[0]).days == k for k in range(7)):
            return cand
    return None


def _build_diag(frame_label, detected_dates, detail, raw_headers):
    title_clean = '运营系统>人效管理>考勤管理>排班管理>门店排班'
    parts = ['命中标签页「%s」（%s）' % (title_clean, frame_label or '主文档')]
    if detected_dates:
        parts.append('识别到日期 %s~%s' % (detected_dates[0].isoformat(), detected_dates[-1].isoformat()))
    parts.append(detail)
    safe = _safe_headers(raw_headers)
    if safe:
        parts.append('检测到表头：[%s]' % '、'.join(safe))
    return '，'.join(parts)


def actual_week(payloads, dates):
    """Export only display fields. Never pass personnel IDs or contacts through IPC."""
    from decimal import Decimal, ROUND_CEILING
    week = dates[0].isoformat()
    people, days, limits = {}, [], {}
    if len(payloads) != 7:
        raise WeekUnavailable('LEAP 实排未取全七天')
    for i, (payload, date) in enumerate(zip(payloads, dates)):
        iso = date.isoformat()
        data = payload.get('data') or {}
        if not payload.get('success') or payload.get('date') != iso or data.get('scheduleDate') != iso:
            raise WeekUnavailable('LEAP 实排日期不一致')
        info = _parse_scheduleweb_day(payload)
        if not info or not isinstance(data.get('scheduleEmpList'), list):
            raise WeekUnavailable('LEAP 当日排班信息不完整')
        closed = info['closed']
        if not closed and 'business_open' not in info:
            raise WeekUnavailable('营业时段缺失，无法确认闭店')
        days.append(dict(closed=closed, start=info.get('business_open'), end=info.get('business_close')))
        def tick(value):
            m = re.fullmatch(re.escape(iso)+r' (\d\d):(00|30)(?::00)?', str(value))
            if not m or int(m[1]) > 23:
                raise WeekUnavailable('实排含跨日或非半小时班次，请在 LEAP 核对')
            return int(m[1])*2 + int(m[2])//30
        for emp in data['scheduleEmpList']:
            name = (emp.get('employeeName') or '').strip()
            key = emp.get('employeeId') or emp.get('employeeNo')
            if not name or not key or not isinstance(emp.get('scheduleList'), list):
                raise WeekUnavailable('实排人员字段不完整')
            person = people.setdefault(key, dict(name=name, shifts=[None]*7))
            if person['name'] != name or emp.get('supportScheduleList') or emp.get('otherScheduleList'):
                raise WeekUnavailable('有跨店或额外班次，请在 LEAP 核对后出图')
            for s in emp['scheduleList']:
                if s.get('scheduleType') in (0, '0', 'rest','leave','off'):
                    continue
                if (s.get('scheduleType') not in (1,'1') or s.get('scheduleDate') != iso
                        or person['shifts'][i] or s.get('secondMealStartTime') or s.get('thirdMealStartTime')):
                    raise WeekUnavailable('实排含多班、多次中休或未知班型，不生成不完整班表')
                x,y = tick(s['startTime']), tick(s['endTime'])
                u,v = (tick(s['mealStartTime']),tick(s['mealEndTime'])) if (
                    s.get('mealStartTime') or s.get('mealEndTime')) else (0,0)
                if closed or x >= y or (v and not x < u < v < y):
                    raise WeekUnavailable('闭店状态或中休与实排冲突')
                person['shifts'][i] = dict(start=x,end=y,rest_start=u,rest_end=v)
            if iso[:7] == week[:7]:
                values = tuple(emp.get(k) for k in ('monthWorkHoursUp','currentHoursOfMonth',
                               'currentScheduleHoursOfMonth','remainderScheduleHoursOfMonth'))
                if key in limits and limits[key] != values:
                    raise WeekUnavailable('月工时数据已变化，请重新读取')
                limits[key] = values
        if not closed and not any(p['shifts'][i] for p in people.values()):
            raise WeekUnavailable(iso+' 营业日未查到班次，不能按全员休息出图')
    for key, p in people.items():
        if key not in limits or any(v is None for v in limits[key]):
            continue
        cap, used, booked, left = map(lambda v: Decimal(str(v)), limits[key])
        ticks = sum(s['end']-s['start']-s['rest_end']+s['rest_start']
                    for d,s in zip(dates,p['shifts']) if s and d.isoformat()[:7]==week[:7])
        replace = Decimal(ticks)/2
        # Only deduct future assignments that are included in LEAP's scheduled pool.
        if (not 0 < cap <= 744 or not 0 <= replace <= booked <= used <= 744
                or abs(cap-used-left) > Decimal('0.01') or dates[0] <= datetime.date.today()):
            continue
        base = (used-replace).quantize(Decimal('0.1'), rounding=ROUND_CEILING)
        p.update(base=float(base), cap=float(cap), used=float(used), replace=float(replace))
    return dict(week=week, days=days, people=list(people.values()))


def read(today=None, reference_week=None, target_week=None, actual=False):
    emit_progress(15, '连接 Chrome 9222')
    dates, label, _offset_days = resolve_dates(today=today, reference_week=reference_week, target_week=target_week)
    target_monday = next_week(today or datetime.date.today())[0]
    if target_week:
        parsed_tw = datetime.date.fromisoformat(target_week)
        target_monday = parsed_tw - datetime.timedelta(days=parsed_tw.weekday())
    ref_year = dates[0].year
    reason = '未找到 LEAP 标签页，请在专用 Chrome 打开' + label + '班表'
    extra = {}
    try:
        pages = tabs()
    except Exception:
        pages = []
        reason = '无法连接 Chrome 9222，请先启动专用浏览器'
    for tab in pages if isinstance(pages, list) else []:
        if not isinstance(tab, dict) or tab.get('type') != 'page':
            continue
        url = str(tab.get('url', ''))
        if urlsplit(url).hostname not in ('leap.lkcoffee.com', 'scheduleweb.lkcoffee.com'):
            continue
        try:
            try:
                doc = snapshot(tab['webSocketDebuggerUrl'], dates=dates, need_attendance=bool(reference_week))
            except TypeError:
                doc = snapshot(tab['webSocketDebuggerUrl'])
            frames = _normalize_doc(doc)
            if not frames or all(f.get('login') for f in frames):
                reason = 'LEAP 尚未登录，请先登录并打开' + label + '班表'
                continue

            all_tables = [t for f in frames for t in (f.get('tables') or [])]
            diag_candidate = None
            mismatched_ref = None

            for frame in frames:
                if frame.get('login'):
                    continue
                flabel = frame.get('frame_label') or '主文档'
                sw = frame.get('scheduleweb')
                sw_payloads = frame.get('scheduleweb_payloads')
                if isinstance(sw, dict) and sw_payloads is not None:
                    if actual:
                        return dict(ok=True, days=[], actual=actual_week(sw_payloads, dates))
                    ai_pull = str(sw.get('aiSchedulePullTime') or '')
                    sw_days, sw_err = parse_scheduleweb_week(sw_payloads, dates, ai_pull_time=ai_pull)
                    if sw_days:
                        has_curve = any(
                            not d.get('closed') and d.get('curve_source') == 'leap' and d.get('recommended_curve')
                            for d in sw_days
                        )
                        resp = dict(
                            ok=True,
                            days=sw_days,
                            curveSource='leap' if has_curve else 'fallback',
                            recommendedCurveByDay=[d.get('recommended_curve') for d in sw_days],
                            detected_week_start=dates[0].isoformat(),
                            detected_week_end=dates[-1].isoformat(),
                            matched_target=True,
                            source_label=flabel,
                        )
                        if reference_week:
                            emit_progress(92, '解析伙伴末尾连班')
                            try:
                                resp['attendance'] = attendance_scheduleweb(sw_payloads, dates)
                            except (TypeError, ValueError, AttributeError, IndexError):
                                resp['attendance'] = []
                        else:
                            emit_progress(92, '校验七天推荐工时与杯量')
                        emit_progress(100, '校验回填完成')
                        return resp
                    diag_candidate = (
                        flabel,
                        dates,
                        sw_err or '未识别到有效推荐工时',
                        frame.get('headers') or [],
                    )

                    break

                if actual:
                    continue
                for rows in frame.get('tables') or []:
                    result = parse(rows, dates)
                    if result:
                        fallback_days = [dict(d, curve_source='fallback', recommended_curve=None) for d in result]
                        response = dict(
                            ok=True,
                            days=fallback_days,
                            curveSource='fallback',
                            recommendedCurveByDay=[None] * 7,
                            detected_week_start=dates[0].isoformat(),
                            detected_week_end=dates[-1].isoformat(),
                            matched_target=True,
                            source_label=flabel,
                        )
                        if reference_week:
                            emit_progress(92, '解析伙伴末尾连班')
                            try:
                                response['attendance'] = attendance(all_tables, dates)
                            except (TypeError, ValueError, AttributeError, IndexError):
                                response['attendance'] = []
                        else:
                            emit_progress(92, '校验七天推荐工时与杯量')
                        emit_progress(100, '校验回填完成')
                        return response

                for rows in frame.get('tables') or []:
                    det_dates, det_result = detect_any_week(rows, ref_year)
                    if det_result and det_dates:
                        if reference_week and mismatched_ref is None:
                            is_adjacent = (target_monday - det_dates[0]).days == 7
                            att = []
                            if is_adjacent:
                                try:
                                    att = attendance(all_tables, det_dates)
                                except (TypeError, ValueError, AttributeError, IndexError):
                                    att = []
                            fallback_det = [dict(d, curve_source='fallback', recommended_curve=None) for d in det_result]
                            mismatched_ref = dict(
                                ok=True,
                                days=fallback_det,
                                curveSource='fallback',
                                recommendedCurveByDay=[None] * 7,
                                detected_week_start=det_dates[0].isoformat(),
                                detected_week_end=det_dates[-1].isoformat(),
                                matched_target=False,
                                source_label=flabel,
                                attendance=att,
                            )
                        elif not reference_week:
                            extra = {
                                'detected_week_start': det_dates[0].isoformat(),
                                'detected_week_end': det_dates[-1].isoformat(),
                            }
                            diag_candidate = (
                                flabel,
                                det_dates,
                                '与目标周 %s~%s 不符' % (dates[0].isoformat(), dates[-1].isoformat()),
                                frame.get('headers') or [],
                            )
                    elif det_dates and diag_candidate is None:
                        diag_candidate = (
                            flabel,
                            det_dates,
                            '但未找到推荐工时列',
                            frame.get('headers') or [],
                        )

                if diag_candidate is None:
                    sw_week = (sw or {}).get('selectWeek') if isinstance(sw, dict) else None
                    str_dates = _detect_dates_from_strings(sw_week or frame.get('detected_dates'), ref_year)
                    if str_dates or frame.get('headers') or isinstance(sw, dict):
                        diag_candidate = (
                            flabel,
                            str_dates,
                            '但未找到推荐工时列',
                            frame.get('headers') or [],
                        )

            if mismatched_ref is not None:
                emit_progress(100, '校验回填完成')
                return mismatched_ref

            if diag_candidate is not None:
                flabel, det_dates, detail, raw_headers = diag_candidate
                reason = _build_diag(flabel, det_dates, detail, raw_headers)
                if det_dates and not extra:
                    extra = {
                        'detected_week_start': det_dates[0].isoformat(),
                        'detected_week_end': det_dates[-1].isoformat(),
                    }
            else:
                reason = _build_diag(frames[0].get('frame_label'), None, '未识别' + label + '七天的推荐工时', [])
        except WeekUnavailable as exc:
            return dict(ok=False, reason=str(exc))
        except Exception:
            reason = 'LEAP 页面暂不可读，请确认页面已加载'
    result = dict(ok=False, reason=reason + '；也可手填或载入默认基线')
    result.update(extra)
    return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--reference-week', choices=['prev', 'current', 'prev2'])
    parser.add_argument('--target-week', '--week-start')
    parser.add_argument('--actual', action='store_true')
    args = parser.parse_args()
    print(json.dumps(read(reference_week=args.reference_week, target_week=args.target_week, actual=args.actual)))
