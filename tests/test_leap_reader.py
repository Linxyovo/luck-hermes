import base64
import datetime
import hashlib
import io
import json
import struct
import unittest
from contextlib import redirect_stderr
from unittest.mock import patch

from engine import leap_reader as leap


def _ws_server_text_frame(obj):
    raw = json.dumps(obj).encode('utf-8')
    if len(raw) < 126:
        return bytes([0x81, len(raw)]) + raw
    if len(raw) < 65536:
        return b'\x81\x7e' + struct.pack('!H', len(raw)) + raw
    return b'\x81\x7f' + struct.pack('!Q', len(raw)) + raw


def _decode_ws_client_frame(packet):
    b1, b2 = packet[0], packet[1]
    assert (b1 & 15) == 1
    assert (b2 & 0x80) == 0x80
    size = b2 & 0x7F
    idx = 2
    if size == 126:
        size = struct.unpack('!H', packet[idx:idx + 2])[0]
        idx += 2
    elif size == 127:
        size = struct.unpack('!Q', packet[idx:idx + 8])[0]
        idx += 8
    mask = packet[idx:idx + 4]
    idx += 4
    payload = bytes(packet[idx + i] ^ mask[i % 4] for i in range(size))
    return json.loads(payload)


class Reader(unittest.TestCase):
    today = datetime.date(2026, 12, 26)
    dates = leap.next_week(today)
    grid = [['日期'] + [d.isoformat() for d in dates],
            ['推荐工时'] + ['20.5h'] * 7, ['预计杯量'] + ['400'] * 7]
    tab = dict(
        type='page',
        title='运营系统&gt;人效管理&gt;考勤管理&gt;排班管理&gt;门店排班',
        url='https://leap.lkcoffee.com/11/1111010000',
        webSocketDebuggerUrl='ws://127.0.0.1:9222/devtools/page/TEST',
    )

    def test_dates_and_layouts(self):
        self.assertEqual(self.dates[-1], datetime.date(2027, 1, 3))
        for rows in (self.grid, list(zip(*self.grid))):
            result = leap.parse(rows, self.dates)
            self.assertEqual(result[-1], dict(date='2027-01-03', hours=20.5, cups=400))
        self.assertIsNone(leap.parse(self.grid, leap.next_week(self.dates[0])))
        self.assertIsNone(leap.parse([r[:-1] for r in self.grid], self.dates))

    def test_selected_week_holiday_and_incomplete_data(self):
        dates, _, _ = leap.resolve_dates(target_week='2026-12-28')
        rows = [dict(date=d.isoformat(),success=True,data=dict(scheduleDate=d.isoformat(),
            isSale=True,businessStartTime='07:30',businessEndTime='18:00',
            goodsPredict=[dict(recEmpNum=1, validItemValue=4, startTime='%02d:%02d' % (t//2, t%2*30))
                          for t in range(14,37)])) for d in dates]
        rows[4]['data'] = dict(isSale=False, isPlanClosed=False, goodsPredict=[])
        week, error = leap.parse_scheduleweb_week(rows,dates)
        self.assertIsNone(error)
        self.assertEqual((week[0]['business_open'],week[0]['business_close']),(15,36))
        self.assertEqual((week[0]['hours'],week[0]['cups']),(11.5,92))
        self.assertEqual(week[0]['hourly_cups']['07:00'],8)
        self.assertTrue(week[4]['closed'])
        self.assertFalse(week[4]['plan_closed'])
        self.assertEqual(week[4]['hours'],0)
        rows[3]['data']['scheduleDate']='2027-01-09'
        self.assertIn('日期',leap.parse_scheduleweb_week(rows,dates)[1])
        rows[3]['data']={'goodsPredict':[]}
        self.assertIn('尚未开放',leap.parse_scheduleweb_week(rows,dates)[1])

    def test_target_week_offset_semantics(self):
        # Even when system date is mid-week (2026-12-23), target week 2026-12-28's prev week is 2026-12-21..27.
        wednesday = datetime.date(2026, 12, 23)
        prev_dates, prev_label, prev_offset = leap.resolve_dates(
            today=wednesday, reference_week='prev', target_week='2026-12-28'
        )
        self.assertEqual(prev_label, '上周')
        self.assertEqual(prev_offset, 7)
        self.assertEqual(prev_dates[0].isoformat(), '2026-12-21')
        self.assertEqual(prev_dates[-1].isoformat(), '2026-12-27')

        prev2_dates, prev2_label, prev2_offset = leap.resolve_dates(
            today=wednesday, reference_week='prev2', target_week='2026-12-28'
        )
        self.assertEqual(prev2_label, '前两周')
        self.assertEqual(prev2_offset, 14)
        self.assertEqual(prev2_dates[0].isoformat(), '2026-12-14')
        self.assertEqual(prev2_dates[-1].isoformat(), '2026-12-20')

        official_dates, official_label, official_offset = leap.resolve_dates(
            today=wednesday, reference_week=None, target_week='2026-12-28'
        )
        self.assertEqual(official_label, '下周')
        self.assertEqual(official_offset, 0)
        self.assertEqual(official_dates[0].isoformat(), '2026-12-28')
        self.assertEqual(official_dates[-1].isoformat(), '2027-01-03')

    def test_nested_iframe_date_and_header_variants(self):
        dates = [datetime.date(2026, 12, 21) + datetime.timedelta(days=i) for i in range(7)]
        table = [
            ['指标', '12/21', '12-22', '12月23日', '星期四（2026-12-24）', '周五 25', '12.26', '2026/12/27'],
            ['排班工时', '22h', '22h', '22h', '22h', '22h', '16h', '15h'],
            ['系统推荐工时', '19.5小时', '19h', '19', '19h', '19h', '14h', '13.5h'],
            ['预计杯量', '220杯', '219杯', '221杯', '213杯', '214杯', '105杯', '1,200杯'],
        ]
        doc = {
            'login': False,
            'frames': [
                {'frame_label': 'leap.lkcoffee.com/11/1111010000', 'login': False, 'tables': [], 'headers': []},
                {'frame_label': 'scheduleweb.lkcoffee.com/schedule/shop/edit', 'login': False, 'tables': [table], 'headers': ['指标', '系统推荐工时', '预计杯量']},
            ],
        }
        with patch.object(leap, 'tabs', return_value=[self.tab]), patch.object(leap, 'snapshot', return_value=doc):
            res = leap.read(today=datetime.date(2026, 12, 23), reference_week='prev', target_week='2026-12-28')
            self.assertTrue(res['ok'])
            self.assertTrue(res['matched_target'])
            self.assertEqual(res['detected_week_start'], '2026-12-21')
            self.assertEqual(res['detected_week_end'], '2026-12-27')
            self.assertEqual(res['source_label'], 'scheduleweb.lkcoffee.com/schedule/shop/edit')
            self.assertEqual(res['days'][0], dict(date='2026-12-21', hours=19.5, cups=220, curve_source='fallback', recommended_curve=None))
            self.assertEqual(res['days'][-1], dict(date='2026-12-27', hours=13.5, cups=1200, curve_source='fallback', recommended_curve=None))

    def test_scheduleweb_payload_parsing_and_missing_cups(self):
        dates = [datetime.date(2026, 12, 21) + datetime.timedelta(days=i) for i in range(7)]
        hours_slots = [38, 38, 38, 38, 38, 28, 27]
        payloads = []
        for i, d in enumerate(dates):
            iso = d.isoformat()
            gp = [{'halfHour': '07:00~07:30', 'recEmpNum': hours_slots[i]}]
            if i == 0:
                gp[0]['validItemValue'] = 220
            emps = [
                {
                    'employeeNo': 'EMP01',
                    'employeeName': '伙伴甲',
                    'scheduleList': [{'startTime': iso + ' 06:30', 'endTime': iso + ' 15:00', 'scheduleType': 1}] if i >= 4 else [],
                },
                {
                    'employeeNo': 'EMP02',
                    'employeeName': '伙伴乙',
                    'scheduleList': [{'startTime': iso + ' 08:00', 'endTime': iso + ' 18:00', 'scheduleType': 1}] if i != 6 else [],
                },
            ]
            payloads.append({
                'date': iso,
                'success': True,
                'data': {
                    'isPlanClosed': False,
                    'isFocusClosed': False,
                    'goodsPredict': gp,
                    'scheduleEmpList': emps,
                },
            })
        doc = {
            'login': False,
            'frames': [{
                'frame_label': 'scheduleweb.lkcoffee.com/schedule/shop/edit',
                'login': False,
                'tables': [],
                'headers': ['时段'],
                'scheduleweb': {'deptId': 99999, 'selectWeek': [d.isoformat() for d in dates], 'aiSchedulePullTime': ''},
                'scheduleweb_payloads': payloads,
            }],
        }
        with patch.object(leap, 'tabs', return_value=[self.tab]), patch.object(leap, 'snapshot', return_value=doc):
            res = leap.read(today=datetime.date(2026, 12, 23), reference_week='prev', target_week='2026-12-28')
            self.assertTrue(res['ok'])
            self.assertEqual([x['hours'] for x in res['days']], [19.0, 19.0, 19.0, 19.0, 19.0, 14.0, 13.5])
            self.assertEqual(res['days'][0]['cups'], 220)
            self.assertNotIn('cups', res['days'][1])
            self.assertEqual(res['attendance'], [
                dict(id='EMP01', name='伙伴甲', ending_consecutive_days=3),
                dict(id='EMP02', name='伙伴乙', ending_consecutive_days=0),
            ])

    def test_scheduleweb_unscheduled_sunday_omits_attendance(self):
        dates = [datetime.date(2026, 12, 21) + datetime.timedelta(days=i) for i in range(7)]
        payloads = []
        for i, d in enumerate(dates):
            iso = d.isoformat()
            payloads.append({
                'date': iso,
                'success': True,
                'data': {
                    'isPlanClosed': False,
                    'isFocusClosed': False,
                    'goodsPredict': [{'recEmpNum': 30}],
                    'scheduleEmpList': [{'employeeNo': 'EMP01', 'employeeName': '伙伴甲', 'scheduleList': []}],
                },
            })
        self.assertEqual(leap.attendance_scheduleweb(payloads, dates), [])

    def test_scheduleweb_unreleased_next_week_diagnostic(self):
        dates = [datetime.date(2026, 12, 28) + datetime.timedelta(days=i) for i in range(7)]
        payloads = [
            {'date': d.isoformat(), 'success': True, 'data': {'isPlanClosed': False, 'isFocusClosed': False, 'goodsPredict': [], 'scheduleEmpList': []}}
            for d in dates
        ]
        doc = {
            'login': False,
            'frames': [{
                'frame_label': 'scheduleweb.lkcoffee.com/schedule/shop/edit',
                'login': False,
                'tables': [],
                'headers': ['时段', '张三占位'],
                'scheduleweb': {'deptId': 99999, 'selectWeek': [d.isoformat() for d in dates], 'aiSchedulePullTime': '2026-12-25 07:00'},
                'scheduleweb_payloads': payloads,
            }],
        }
        with patch.object(leap, 'tabs', return_value=[self.tab]), patch.object(leap, 'snapshot', return_value=doc):
            res = leap.read(today=datetime.date(2026, 12, 23), target_week='2026-12-28')
            self.assertFalse(res['ok'])
            self.assertEqual(res['detected_week_start'], '2026-12-28')
            self.assertEqual(res['detected_week_end'], '2027-01-03')
            self.assertIn('运营系统>人效管理>考勤管理>排班管理>门店排班', res['reason'])
            self.assertIn('scheduleweb.lkcoffee.com/schedule/shop/edit', res['reason'])
            self.assertIn('2026-12-25 07:00', res['reason'])
            self.assertIn('时段', res['reason'])
            self.assertNotIn('张三占位', res['reason'])

    def test_mismatched_week_auto_detected(self):
        other_monday = datetime.date(2026, 12, 14)
        other_grid = [
            ['日期'] + [(other_monday + datetime.timedelta(days=i)).isoformat() for i in range(7)],
            ['推荐工时'] + ['18h'] * 7,
        ]
        doc = {'login': False, 'tables': [other_grid], 'headers': ['日期', '推荐工时']}
        with patch.object(leap, 'tabs', return_value=[self.tab]), patch.object(leap, 'snapshot', return_value=doc):
            ref_res = leap.read(today=datetime.date(2026, 12, 23), reference_week='prev', target_week='2026-12-28')
            self.assertTrue(ref_res['ok'])
            self.assertFalse(ref_res['matched_target'])
            self.assertEqual(ref_res['detected_week_start'], '2026-12-14')
            self.assertEqual(ref_res['detected_week_end'], '2026-12-20')
            self.assertEqual(ref_res['attendance'], [])

            off_res = leap.read(today=datetime.date(2026, 12, 23), target_week='2026-12-28')
            self.assertFalse(off_res['ok'])
            self.assertEqual(off_res['detected_week_start'], '2026-12-14')
            self.assertIn('2026-12-14~2026-12-20', off_res['reason'])

    def test_reference_attendance_and_unknown_cells(self):
        grid = [self.grid[0], self.grid[1]]
        roster = [['工号', '姓名'] + grid[0][1:],
                  ['A', '店长'] + [''] * 3 + ['休', '通班', '07:00–13:00', '6h'],
                  ['B', '值班A'] + ['早班'] * 6 + ['休息'],
                  ['C', '伙伴B'] + ['早班'] * 6 + ['待定']]
        doc = dict(login=False, tables=[grid, roster])
        with patch.object(leap, 'tabs', return_value=[self.tab]), patch.object(leap, 'snapshot', return_value=doc):
            result = leap.read(self.dates[0], 'current')
            self.assertEqual(result['attendance'], [
                dict(id='A', name='店长', ending_consecutive_days=3),
                dict(id='B', name='值班A', ending_consecutive_days=0)])
            self.assertEqual(leap.attendance([list(zip(*roster))], self.dates), result['attendance'])
            doc['tables'] = [grid]
            self.assertEqual(leap.read(self.dates[0], 'current')['attendance'], [])

    def test_orders_are_not_cups(self):
        result = leap.parse(self.grid[:2] + [['预估单量'] + ['300单'] * 7], self.dates)
        self.assertNotIn('cups', result[0])
        self.assertEqual(result[0]['orders'], 300)

    def test_reference_weeks_hours_only_and_zero_closed(self):
        for ref, start in [('current', '2026-12-21'), ('prev', '2026-12-21'), ('prev2', '2026-12-14')]:
            monday = datetime.date.fromisoformat(start)
            grid = [['日期'] + [(monday + datetime.timedelta(days=i)).isoformat() for i in range(7)],
                    ['推荐工时'] + ['20'] * 6 + ['0']]
            with patch.object(leap, 'tabs', return_value=[self.tab]), patch.object(
                    leap, 'snapshot', return_value=dict(login=False, tables=[grid])):
                result = leap.read(self.today, ref)
                self.assertEqual(result['days'][0], dict(date=start, hours=20, curve_source='fallback', recommended_curve=None))
                self.assertFalse(leap.read(self.today)['ok'])

    def test_offline_missing_login(self):
        with patch.object(leap, 'tabs', side_effect=OSError()):
            self.assertIn('9222', leap.read()['reason'])
        with patch.object(leap, 'tabs', return_value=[]):
            self.assertIn('未找到', leap.read()['reason'])
        with patch.object(leap, 'tabs', return_value=[self.tab]), patch.object(
                leap, 'snapshot', return_value={'login': True}):
            self.assertIn('登录', leap.read()['reason'])
        with self.assertRaises(ValueError):
            leap.snapshot('ws://example.org:9222/devtools/page/X')
        with self.assertRaises(ValueError):
            leap._scheduleweb_fetch_expression(-1, ['2026-12-21'])
        with self.assertRaises(ValueError):
            leap._scheduleweb_fetch_expression(100, ['2026-12-21;bad'])

    def test_mock_cdp_read_only(self):
        # Simulate multi-frame CDP handshake, Runtime.enable context event, and read-only Runtime.evaluate.
        nonce = base64.b64encode(bytes(16))
        accept = base64.b64encode(hashlib.sha1(nonce + b'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest())
        frame_val = dict(
            url='https://scheduleweb.lkcoffee.com/schedule/shop/edit',
            title='智能排班-排班管理',
            login=False,
            tables=[self.grid],
            headers=['日期', '推荐工时'],
            detected_dates=[],
            scheduleweb=None,
        )
        wire = (
            b'HTTP/1.1 101 Switching Protocols\r\nSec-WebSocket-Accept: ' + accept + b'\r\n\r\n'
            + _ws_server_text_frame(dict(id=1, result=dict(frameTree=dict(
                frame=dict(id='F1', url='https://scheduleweb.lkcoffee.com/schedule/shop/edit', name='')
            ))))
            + _ws_server_text_frame(dict(method='Runtime.executionContextCreated', params=dict(
                context=dict(id=7, auxData=dict(isDefault=True, frameId='F1'))
            )))
            + _ws_server_text_frame(dict(id=2, result=dict()))
            + _ws_server_text_frame(dict(id=3, result=dict(result=dict(value=frame_val))))
        )
        with patch.object(leap, 'tabs', return_value=[self.tab]), patch.object(
                leap.socket, 'create_connection') as connect, patch.object(leap.os, 'urandom', side_effect=bytes):
            sock = connect.return_value.__enter__.return_value
            sock.makefile.return_value = io.BytesIO(wire)
            res = leap.read(self.today)
            self.assertTrue(res['ok'])
            sent = [_decode_ws_client_frame(call[0][0]) for call in sock.sendall.call_args_list[1:]]
            eval_cmds = [c for c in sent if c.get('method') == 'Runtime.evaluate']
            self.assertEqual(len(eval_cmds), 1)
            self.assertFalse(eval_cmds[0]['params']['userGesture'])
            self.assertNotRegex(
                eval_cmds[0]['params']['expression'],
                r'click|submit|fetch|XMLHttpRequest|dispatchEvent|POST|PUT|DELETE|PATCH|saveSchedule|deleteSchedule',
            )
            fetch_expr = leap._scheduleweb_fetch_expression(12345, [d.isoformat() for d in self.dates])
            self.assertIn('method:"GET"', fetch_expr)
            self.assertNotRegex(
                fetch_expr,
                r'click|submit|XMLHttpRequest|dispatchEvent|POST|PUT|DELETE|PATCH|saveSchedule|deleteSchedule',
            )
            single_expr = leap._scheduleweb_single_day_expression(12345, self.dates[0].isoformat())
            self.assertIn('method:"GET"', single_expr)
            self.assertNotRegex(
                single_expr,
                r'click|submit|XMLHttpRequest|dispatchEvent|POST|PUT|DELETE|PATCH|saveSchedule|deleteSchedule',
            )

    def test_progress_stream_emitted_on_stderr(self):
        doc = {'login': False, 'tables': [self.grid]}
        buf = io.StringIO()
        with patch.object(leap, 'tabs', return_value=[self.tab]), \
                patch.object(leap, 'snapshot', return_value=doc), \
                redirect_stderr(buf):
            res = leap.read(self.today)
        self.assertTrue(res['ok'])
        events = [json.loads(line) for line in buf.getvalue().splitlines() if line.strip()]
        self.assertGreaterEqual(len(events), 2)
        self.assertEqual(events[0]['type'], 'progress')
        self.assertEqual(events[-1]['percent'], 100)

    def test_scheduleweb_recommended_curve_and_fallback(self):
        dates, _, _ = leap.resolve_dates(target_week='2026-12-28')
        rows = [
            dict(
                date=d.isoformat(),
                success=True,
                data=dict(
                    scheduleDate=d.isoformat(),
                    isSale=True,
                    businessStartTime='07:30',
                    businessEndTime='18:00',
                    goodsPredict=[
                        dict(
                            recEmpNum=3 if t in (24, 25) else (2 if t in (16, 17, 18) else 1),
                            validItemValue=6,
                            startTime='%02d:%02d' % (t // 2, t % 2 * 30),
                        )
                        for t in range(14, 37)
                    ],
                ),
            )
            for d in dates
        ]
        rows[4]['data'] = dict(isSale=False, isPlanClosed=False, goodsPredict=[])
        week, error = leap.parse_scheduleweb_week(rows, dates)
        self.assertIsNone(error)
        self.assertEqual(week[0]['curve_source'], 'leap')
        self.assertEqual(len(week[0]['recommended_curve']), 48)
        self.assertEqual(week[0]['recommended_curve'][16], 2.0)
        self.assertEqual(week[0]['recommended_curve'][24], 3.0)
        self.assertEqual(week[0]['recommended_curve'][0], 0.0)
        self.assertEqual(week[4]['curve_source'], 'fallback')
        self.assertIsNone(week[4]['recommended_curve'])

        sw = dict(aiSchedulePullTime='2026-12-26 09:00:00')
        with patch.object(leap, 'tabs', return_value=[self.tab]), \
                patch.object(leap, 'snapshot', return_value={'login': False, 'tables': [], 'scheduleweb': sw, 'scheduleweb_payloads': rows}):
            res = leap.read(target_week='2026-12-28')
        self.assertTrue(res['ok'])
        self.assertEqual(res['curveSource'], 'leap')
        self.assertEqual(len(res['recommendedCurveByDay']), 7)
        self.assertEqual(len(res['recommendedCurveByDay'][0]), 48)
        self.assertIsNone(res['recommendedCurveByDay'][4])

        # DOM table fallback reports curveSource='fallback'
        dom_dates = leap.next_week(self.today)
        with patch.object(leap, 'tabs', return_value=[self.tab]), \
                patch.object(leap, 'snapshot', return_value={'login': False, 'tables': [self.grid]}):
            dom_res = leap.read(self.today)
        self.assertTrue(dom_res['ok'])
        self.assertEqual(dom_res['curveSource'], 'fallback')
        self.assertEqual(dom_res['recommendedCurveByDay'], [None] * 7)
        self.assertEqual(all(d['curve_source'] == 'fallback' for d in dom_res['days']), True)
        self.assertEqual(dom_dates[0].isoformat(), dom_res['detected_week_start'])

    def test_scheduleweb_slot_time_variants_and_25_slot_alignment(self):
        dates, _, _ = leap.resolve_dates(target_week='2026-12-28')
        # Mix startTime formats and halfHour fallback across 25 slots (06:30..18:30, ticks 13..37)
        expected = [1, 1, 2, 2, 2, 2, 1, 1, 1, 1, 1, 2, 1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 2, 2, 2]
        slots = []
        for idx, rec in enumerate(expected):
            t = 13 + idx
            hh, mm = t // 2, (t % 2) * 30
            nh, nm = (t + 1) // 2, ((t + 1) % 2) * 30
            if idx == 0:
                slots.append(dict(startTime='%02d:%02d' % (hh, mm), recEmpNum=rec, validItemValue=0))
            elif idx == 1:
                slots.append(dict(startTime='%02d:%02d:00' % (hh, mm), recEmpNum=rec, validItemValue=3))
            elif idx == 2:
                slots.append(dict(startTime='2026-12-30 %02d:%02d' % (hh, mm), recEmpNum=rec, validItemValue=10))
            elif idx == 3:
                slots.append(dict(startTime='', halfHour='%02d:%02d-%02d:%02d' % (hh, mm, nh, nm), recEmpNum=rec, validItemValue=25))
            else:
                slots.append(dict(startTime='%02d:%02d' % (hh, mm), recEmpNum=rec, validItemValue=5))
        rows = [
            dict(
                date=d.isoformat(),
                success=True,
                data=dict(
                    scheduleDate=d.isoformat(),
                    isSale=True,
                    businessStartTime='2026-12-30 07:00',
                    businessEndTime='2026-12-30 18:30',
                    goodsPredict=slots,
                ),
            )
            for d in dates
        ]
        week, error = leap.parse_scheduleweb_week(rows, dates)
        self.assertIsNone(error)
        self.assertEqual(week[2]['curve_source'], 'leap')
        self.assertEqual(week[2]['hours'], 19.0)
        self.assertEqual(week[2]['recommended_curve'][13:38], [float(x) for x in expected])
        self.assertEqual(week[2]['recommended_curve'][12], 0.0)
        self.assertEqual(week[2]['recommended_curve'][38], 0.0)
