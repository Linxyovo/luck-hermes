import datetime
import io
import json
import unittest
from contextlib import redirect_stderr
from unittest.mock import patch

from engine import compass_labor_reader as clr


def _sample_row(**overrides):
    row = {
        '分公司': '示例分公司',
        '城市': '示例城市',
        '门店部': '示例部',
        '区域': '区域A',
        '门店': '示例门店',
        '门店序号': '0001',
        '实际小时杯量': '12.50',
        '人效小时杯量': '12.80',
        '自动排班小时杯量': '12.00',
        '小时杯量达成比': '106.67%',
        '单店日均预测等效': '200.00',
        '单店日均等效商品数': '210.00',
        '门店总工时': '420',
        '苔花员工总工时': '10',
        '自动排班工时': '426.7',
        '实际排班工时': '405',
        '考勤工时': '420',
        '会议工时': '5',
        '培训工时': '5',
        '咖啡师训练工时': '0',
        '值班主管训练工时': '0',
        '店长训练工时': '0',
    }
    row.update(overrides)
    return row


class CompassLaborReaderTest(unittest.TestCase):
    def test_resolve_mtd_window(self):
        s, e, err = clr.resolve_mtd_window(today=datetime.date(2026, 12, 23))
        self.assertIsNone(err)
        self.assertEqual((s.isoformat(), e.isoformat()), ('2026-12-01', '2026-12-22'))

        s, e, err = clr.resolve_mtd_window(today=datetime.date(2026, 12, 1))
        self.assertIsNone(s)
        self.assertIsNone(e)
        self.assertIn('本月 1 日', err)

        s, e, err = clr.resolve_mtd_window(today=datetime.date(2026, 12, 23), month='2026-11')
        self.assertIsNone(err)
        self.assertEqual((s.isoformat(), e.isoformat()), ('2026-11-01', '2026-11-30'))

        s, e, err = clr.resolve_mtd_window(today=datetime.date(2026, 12, 23), month='2027-01')
        self.assertIsNone(s)
        self.assertIn('尚未开始', err)

    def test_parse_single_store_rls_and_no_pii(self):
        rows = [_sample_row(), _sample_row(门店='未开业', 考勤工时='0', 门店总工时='0', 自动排班工时='0')]
        parsed, err = clr.parse_compass_labor_rows(
            rows,
            '2026-12',
            datetime.date(2026, 12, 1),
            datetime.date(2026, 12, 22),
            kpis=['小时杯量达成比', '人效小时杯量'],
        )
        self.assertIsNone(err)
        self.assertEqual(parsed['attendance_hours'], 420.0)
        self.assertEqual(parsed['exempt_hours'], 20.0)
        self.assertEqual(parsed['net_hours'], 400.0)
        self.assertEqual(parsed['auto_hours'], 426.7)
        self.assertEqual(parsed['settled_diff'], -26.7)
        self.assertEqual(parsed['achievement_pct'], 106.67)
        self.assertFalse(parsed['area_rank_visible'])
        self.assertIn('权限', parsed['area_permission_note'])
        blob = json.dumps(parsed, ensure_ascii=False)
        self.assertNotIn('示例门店', blob)
        self.assertNotIn('示例分公司', blob)

    def test_parse_multi_store_area_ranking(self):
        rows = [
            _sample_row(考勤工时='400', 苔花员工总工时='0', 会议工时='0', 培训工时='0', 自动排班工时='440', 小时杯量达成比='110.00%'),
            _sample_row(考勤工时='380', 苔花员工总工时='0', 会议工时='0', 培训工时='0', 自动排班工时='395', 小时杯量达成比='103.95%'),
            _sample_row(考勤工时='360', 苔花员工总工时='0', 会议工时='0', 培训工时='0', 自动排班工时='385', 小时杯量达成比='106.94%'),
        ]
        parsed, err = clr.parse_compass_labor_rows(
            rows, '2026-12', datetime.date(2026, 12, 1), datetime.date(2026, 12, 22),
        )
        self.assertIsNone(err)
        self.assertTrue(parsed['area_rank_visible'])
        self.assertEqual(parsed['area_rank'], 1)
        self.assertEqual(parsed['area_total'], 3)
        self.assertAlmostEqual(parsed['area_avg_achievement'], 106.96, places=2)

    def test_only_login_route_or_form_means_login(self):
        self.assertFalse(clr.login_route('https://navigator.lkcoffee.com/workbench?login=true'))
        self.assertFalse(clr.login_route('https://compass.lkcoffee.com/#/board?redirect=/login'))
        self.assertTrue(clr.login_route('https://navigator.lkcoffee.com/#/login'))
        self.assertNotRegex(clr.READ_BOARD_EXPRESSION, r'click\(|dispatchEvent|submit|fetch\(')
        tab = dict(type='page', url='https://navigator.lkcoffee.com/workbench?login=true',
                   webSocketDebuggerUrl='mock')
        snap = dict(found=True, dateRange=['2026-12-01', '2026-12-22'], rows=[_sample_row()])
        with patch.object(clr, 'tabs', return_value=[tab]), patch.object(clr, 'snapshot_compass', return_value=snap):
            today = datetime.date(2026,12,23)
            self.assertTrue(clr.read(today)['ok'])
            snap['rows'].append({'考勤工时':'0', '自动排班工时':'-'})
            self.assertTrue(clr.read(today)['ok'])
            snap['rows'] *= 2
            self.assertIn('单一门店', clr.read(today)['reason'])
            snap['dateRange'] = []
            self.assertIn('查询', clr.read(today)['reason'])
            snap['login'] = True
            self.assertIn('登录', clr.read(today)['reason'])

    def test_missing_board_distinct_from_session(self):
        with patch.object(clr, 'tabs', return_value=[]):
            self.assertIn('未找到指南针标签页', clr.read(datetime.date(2026,12,23))['reason'])
        rows = [dict(_sample_row(), 净营业工时='390')]
        parsed, err = clr.parse_compass_labor_rows(rows, '2026-12', datetime.date(2026,12,1), datetime.date(2026,12,22))
        self.assertIsNone(err)
        self.assertEqual(parsed['net_hours'],390)

    def test_progress_stream_jsonl_format(self):
        tab = dict(type='page', title='指南针系统', url='https://navigator.lkcoffee.com/',
                   webSocketDebuggerUrl='ws://127.0.0.1:9222/devtools/page/TEST')
        snap = {
            'found': True,
            'dateRange': ['2026-12-01', '2026-12-22'],
            'login': False,
            'kpis': ['小时杯量达成比'],
            'rows': [_sample_row()],
        }
        buf = io.StringIO()
        with patch.object(clr, 'tabs', return_value=[tab]), \
                patch.object(clr, 'snapshot_compass', return_value=snap), \
                redirect_stderr(buf):
            res = clr.read(today=datetime.date(2026, 12, 23))
        self.assertTrue(res['ok'])
        events = [json.loads(line) for line in buf.getvalue().splitlines() if line.strip()]
        self.assertGreaterEqual(len(events), 3)
        percents = [e['percent'] for e in events]
        self.assertEqual(percents, sorted(percents))
        self.assertEqual(percents[-1], 100)
        for ev in events:
            self.assertEqual(ev['type'], 'progress')
            self.assertTrue(0 <= ev['percent'] <= 100)
            self.assertTrue(bool(ev['step']))

    def test_cross_month_projection_and_safety_tiers(self):
        # Target week 2026-12-28..2027-01-03, settled through 2026-12-22, gap 12/23..12/27.
        gap_days = {
            '2026-12-23': (20.0, 18.0),
            '2026-12-24': (20.0, 18.0),
            '2026-12-25': (20.0, 18.0),
            '2026-12-26': (11.5, 11.0),
            '2026-12-27': (11.0, 10.5),
        }
        proj = clr.project_month_end_labor(
            month='2026-12',
            settled_until='2026-12-22',
            settled_diff=-15.5,
            week_start='2026-12-28',
            day_autos=[20, 20, 20, 20, 0, 11.5, 11],
            day_nets=[18, 18, 18, 18, 0, 11, 10.5],
            settled_net=380.0,
            settled_auto=395.5,
            gap_final_days=gap_days,
        )
        self.assertEqual(len(proj['in_month_dates']), 4)
        self.assertEqual(proj['next_month_dates'], ['2027-01-01', '2027-01-02', '2027-01-03'])
        self.assertEqual(proj['uncovered_gap_dates'], [])
        self.assertEqual(proj['gap_diff'], -7.0)
        self.assertEqual(proj['in_month_diff'], -8.0)
        self.assertEqual(proj['next_month_diff'], -1.0)
        self.assertEqual(proj['projected_month_diff'], -30.5)
        self.assertEqual(proj['safety_tier'], 'safe')
        self.assertEqual(proj['safety_label'], '前排稳健（安全垫充裕）')
        self.assertAlmostEqual(proj['projected_achievement_pct'], (395.5 + 82.5 + 80.0) / (380.0 + 75.5 + 72.0) * 100, places=2)

        self.assertEqual(clr.safety_cushion(-20)[0], 'safe')
        self.assertEqual(clr.safety_cushion(-15)[0], 'sweet')
        self.assertEqual(clr.safety_cushion(-8)[0], 'tight')
        self.assertEqual(clr.safety_cushion(-2)[0], 'danger')


if __name__ == '__main__':
    unittest.main()
