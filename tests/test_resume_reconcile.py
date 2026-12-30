import datetime
import json
import sys
import subprocess
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from engine.loss_resume import Blocked, run
from engine.loss_status_reader import inspect_status, repeated_material
from engine.leap_reader import actual_week, WeekUnavailable


class LossStages(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.folder = self.root / 'compass_audit' / 'demo_20300116'
        self.folder.mkdir(parents=True)
        self.cache = self.root / 'state.json'
        self.day = '2030-01-15'
        a = {'日期': ['2030-01-01', self.day]}
        b = {'日期': [self.day, self.day]}
        for name, obj in [('A', a), ('B', b), ('损耗指标', dict(month=a, day=b))]:
            (self.folder / (name+'.json')).write_text(json.dumps({'门店':'demo', **obj}), encoding='utf8')
        for name in ['商品15', '有库存15', '库存不足15', '货物15', '损耗汇总01-15', '损耗明细01-15', '损耗单日明细15']:
            (self.folder / (name+'.csv')).write_text('停售时间\n'+self.day+' 09:00', encoding='utf-8-sig')
        self.exec = Mock(return_value=0)
        (self.folder/'损耗单日明细15.csv').write_text('item,rate\nx,1', encoding='utf8')
        (self.folder/'损耗明细01-15.csv').write_text('item,rate\nx,2', encoding='utf8')

    def start(self, stage):
        return run(self.day, stage, self.cache, self.root, SimpleNamespace(SHOP='demo'), self.exec)

    def test_fresh_and_stage_retries(self):
        self.assertEqual(self.start('collect_compass'), 0)
        self.assertEqual(self.exec.call_args_list[0].args[1:], ('--date','2030-01-16','--no-sync'))
        for stage, expected in [('write_ledger', ['--no-snapshot','--snapshot-only']),
                                ('refresh_snapshot', ['--snapshot-only'])]:
            self.exec.reset_mock()
            self.assertEqual(self.start(stage), 0)
            self.assertEqual([c.args[-1] for c in self.exec.call_args_list], expected)

    def test_stale_block_and_verified_snapshot_retry(self):
        for name in ('商品15.csv','库存不足15.csv'):
            (self.folder/name).write_text('停售时间\n2030-01-14 11:00', encoding='utf8')
        with patch('engine.loss_resume.refresh_stop') as stop:
            with self.assertRaisesRegex(Blocked, '非结算日'):
                self.start('write_ledger')
            self.exec.assert_not_called()
            def repair(api, path, day):
                for name in ('商品15.csv','库存不足15.csv'):
                    (path/name).write_text('停售时间\n'+day, encoding='utf8')
            stop.side_effect = repair
            self.exec.side_effect = [0, 1, 0]
            self.assertEqual(self.start('write_ledger'), 1)
            self.assertEqual(self.start('refresh_snapshot'), 0)
            self.assertEqual(stop.call_count, 2)
            paths = [c.args[2] for c in self.exec.call_args_list]
            self.assertEqual(len(set(paths)), 1)
            self.assertNotEqual(paths[0], str(self.folder))
            self.assertIn('2030-01-14', (self.folder/'商品15.csv').read_text(encoding='utf8'))

    def test_no_snapshot_after_ledger_failure(self):
        self.exec.return_value = 1
        self.assertEqual(self.start('write_ledger'), 1)
        self.assertEqual(self.exec.call_count, 1)

    def empty_day(self, stores='0', sku='-', rate='0.00%'):
        data = dict(门店='demo', 上下市状态=['新品','常规品'], 日期=[self.day,self.day],
                    卡片=['停售门店数量\n'+stores, '平均停售时长\n-', '店均停售SKU数量\n'+sku+'\n周同比\n-',
                          '店均停售SPU数量\n—', 'SKU停售率\n'+rate, 'SPU停售率\n0.00%'])
        for name, pair in [('B', [self.day,self.day]), ('C', ['2030-01-01','2030-01-16'])]:
            data['日期'] = pair
            (self.folder/(name+'.json')).write_text(json.dumps(data),encoding='utf8')
        for name, header in [('商品','停售关键词,商品名称,停售时间'), ('货物','停售关键词,停售商品数量'),
                             ('有库存','货物名称,停售时间'), ('库存不足','货物名称,停售时间')]:
            (self.folder/(name+'15.csv')).write_text(header+'\n',encoding='utf-8-sig')

    def test_existing_checkpoint_zero_reaches_both_stages_without_collection(self):
        self.empty_day()
        self.folder = self.folder.rename(self.root/'verified-20300116-demo')
        self.cache.write_text(json.dumps({'archive':self.folder.name}),encoding='utf8')
        original = (self.folder/'B.json').read_bytes()
        self.assertEqual(inspect_status(self.folder)['stop_sale']['label'], '已核实零停售')
        with patch('engine.loss_resume.refresh_stop', side_effect=AssertionError):
            self.assertEqual(self.start('write_ledger'), 0)
            self.assertEqual(self.start('refresh_snapshot'), 0)
        self.assertEqual([c.args[-1] for c in self.exec.call_args_list],
                         ['--no-snapshot','--snapshot-only','--snapshot-only'])
        paths = {Path(c.args[2]) for c in self.exec.call_args_list}
        self.assertEqual(len(paths), 1)
        folder = paths.pop()
        b = json.loads((folder/'B.json').read_text(encoding='utf8'))
        cards = {k: None if v in ('-', '—') else float(v.rstrip('%'))
                 for k,v,*_ in map(str.splitlines,b['卡片'])}
        self.assertEqual((cards['店均停售SKU数量'],cards['店均停售SPU数量']), (0,0))
        self.assertIsNone(cards['平均停售时长'])
        self.assertEqual((self.folder/'B.json').read_bytes(), original)
        for name in ['商品','货物','有库存','库存不足']:
            self.assertEqual(len((folder/(name+'15.csv')).read_text(encoding='utf8').splitlines()), 1)

    def test_empty_tables_with_nonzero_or_missing_metrics_never_post(self):
        for args in [dict(stores='1'),dict(stores='-'),dict(sku='2'),dict(rate='0.1%'),dict(rate='-')]:
            with self.subTest(args=args):
                self.empty_day(**args)
                with self.assertRaisesRegex(Blocked,'相互印证'):
                    self.start('write_ledger')
                self.assertEqual(inspect_status(self.folder)['stop_sale']['status'],'pending')
        self.exec.assert_not_called()

    def test_zero_cards_cannot_override_bad_headers_or_real_events(self):
        self.empty_day()
        path = self.folder/'货物15.csv'
        for content in ('无效表头', '停售关键词,停售商品数量\n示例,1'):
            path.write_text(content, encoding='utf8')
            with self.assertRaises(Blocked):
                self.start('write_ledger')
        self.exec.assert_not_called()

    def test_correct_stale_day_to_zero_in_one_attempt(self):
        (self.folder/'商品15.csv').write_text('停售时间\n2030-01-14 09:00',encoding='utf8')
        def refresh(api, path, day):
            self.folder = path
            self.empty_day()
        with patch('engine.loss_resume.refresh_stop', side_effect=refresh):
            self.assertEqual(self.start('write_ledger'),0)
        self.assertIn('店均停售SKU数量\n0\n周同比\n-',json.loads(
            (self.folder/'B.json').read_text(encoding='utf8'))['卡片'])

    def test_cli_uses_isolated_runner_and_snapshot_only(self):
        (self.root/'run_daily_loss_stopsale.py').write_text(
            'SHOP="demo" # --no-sync\nif __name__=="__main__":raise AssertionError()',encoding='utf8')
        (self.root/'sync_loss_stopsale_ledger.py').write_text(
            'import sys # --no-snapshot\nassert sys.argv[-1]=="--snapshot-only"',encoding='utf8')
        script = Path(__file__).resolve().parents[1]/'engine'/'loss_resume.py'
        task = subprocess.run([sys.executable, '-I','-B','-X','utf8','-u',script,self.day,
                               'refresh_snapshot', self.cache],cwd=self.root,capture_output=True)
        self.assertEqual(task.returncode, 0, task.stderr)
        self.assertIn(b'[Hermes:refresh_snapshot]',task.stdout)
        self.assertNotIn(b'write_ledger',task.stdout)

    def mock_material(self, fresh=True, mismatch=False):
        client = Mock()
        client.ev.return_value = fresh
        client.get_dates.return_value = [self.day, self.day]
        def select(ctx, start, day):
            client.get_dates.return_value = [start, day]
        client.set_date_range.side_effect = select
        def rates():
            return ['3.21%', '4.10%'] if client.get_dates.return_value[0] == self.day else ['2.11%', '2.91%']
        client.get_cards.side_effect = lambda ctx: ['原料损耗率（剔除去冰少冰）\n'+rates()[0], '原料损耗率\n'+rates()[1]]
        def table(ctx, name, size):
            row = ['']*size
            if size == 17:
                row[4:7] = ['demo'] + rates()
                if mismatch:
                    row[5] = '9%'
            else:
                row[5:8] = ['demo'] + rates()
            return ['col']*size, [row]
        client.read_table.side_effect = table
        def write(path, header, rows, **kwargs):
            path.write_text(','.join(header)+'\n'+','.join(rows[0]), encoding='utf8')
        return SimpleNamespace(SHOP='demo', CompassCDP=lambda: client, write_csv=write,
                               build_top15_csv=write, parse_pct=lambda v: float(v.rstrip('%')))

    @patch('engine.loss_resume.time.sleep')
    def test_requery_distinct_periods_preserves_zero_and_stages_verified_only(self, sleep):
        self.empty_day()
        self.folder = self.folder.rename(self.root/'verified-20300116-demo')
        self.cache.write_text(json.dumps({'archive':self.folder.name}), encoding='utf8')
        api = self.mock_material()
        with patch('engine.loss_resume.refresh_stop', side_effect=AssertionError):
            self.assertEqual(run(self.day,'repair_material',self.cache,self.root,api,self.exec),0)
        self.assertEqual(api.CompassCDP().ev.call_count,2)
        self.assertEqual([c.args[-1] for c in self.exec.call_args_list], ['--no-snapshot','--snapshot-only'])
        path = Path(self.exec.call_args_list[0].args[2])
        self.assertNotEqual(path, self.folder)
        report = inspect_status(path)
        self.assertEqual(report['stop_sale']['label'],'已核实零停售')
        self.assertEqual(report['material_loss']['daily_rate'],3.21)
        self.assertEqual(report['material_loss']['mtd_rate'],2.11)
        self.assertEqual(json.loads(self.cache.read_text())['archive'],path.name)

    @patch('engine.loss_resume.time.sleep')
    def test_search_not_confirmed_or_summary_mismatch_does_not_write(self, sleep):
        for api in (self.mock_material(fresh=False), self.mock_material(mismatch=True)):
            with self.assertRaises(Blocked):
                run(self.day,'repair_material',self.cache,self.root,api,self.exec)
            api.CompassCDP().close.assert_called_once()
            self.assertFalse(self.cache.exists())
            self.exec.assert_not_called()

    def test_stale_material_never_reaches_ledger_or_snapshot(self):
        data = (self.folder/'损耗明细01-15.csv').read_bytes()
        (self.folder/'损耗单日明细15.csv').write_bytes(data)
        report = json.loads((self.folder/'损耗指标.json').read_text(encoding='utf8'))
        for key in ('day','month'):
            report[key]['卡片'] = ['原料损耗率（剔除去冰少冰）\n2%']
        (self.folder/'损耗指标.json').write_text(json.dumps(report),encoding='utf8')
        self.assertEqual(inspect_status(self.folder)['material_loss']['status'],'error')
        with patch('engine.loss_resume.refresh_material') as refresh:
            for node in ('write_ledger','refresh_snapshot'):
                with self.assertRaises(Blocked):
                    self.start(node)
            refresh.assert_called_once()
        self.exec.assert_not_called()
        self.assertFalse(self.cache.exists())

    def test_previous_mtd_duplicate_and_first_day_exemption(self):
        self.assertFalse(repeated_material(self.folder,self.day))
        (self.root/'损耗明细01-14.csv').write_bytes((self.folder/'损耗明细01-15.csv').read_bytes())
        self.assertTrue(repeated_material(self.folder,self.day,self.root))
        for name in ('损耗单日明细01.csv','损耗明细01-01.csv'):
            (self.folder/name).write_text('same')
        self.assertFalse(repeated_material(self.folder,'2030-01-01',self.root))

    def test_material_only(self):
        (self.folder/'损耗明细01-15.csv').unlink()
        with patch('engine.loss_resume.refresh_material') as material:
            material.side_effect = lambda api, path, day: (path/'损耗明细01-15.csv').write_text('demo')
            self.assertEqual(self.start('summarize_ledger'), 0)
            material.assert_called_once()
            self.assertEqual(self.exec.call_count, 2)

    def test_format_error_redacts_secrets_and_prior_corrupt_archive_warns(self):
        from engine.loss_resume import _format_error
        import io
        from contextlib import redirect_stdout
        secret_err = RuntimeError(
            r"boom ops@example.com ya29.secret_tok_value 1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcd C:\Users\secret\file.json"
        )
        formatted = _format_error(secret_err)
        self.assertIn("RuntimeError: boom", formatted)
        for secret in ("ops@example.com", "ya29.secret_tok_value", "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcd", r"C:\Users\secret\file.json"):
            self.assertNotIn(secret, formatted)

        # Corrupted prior-day B.json should print a warning instead of silently passing.
        prior_dir = self.root / 'compass_audit' / 'demo_20300115'
        prior_dir.mkdir(parents=True)
        (prior_dir / 'B.json').write_text('{corrupt', encoding='utf8')
        buf = io.StringIO()
        with redirect_stdout(buf):
            self.assertEqual(self.start('write_ledger'), 0)
        self.assertIn('前日归档不可读，已跳过跨日查重', buf.getvalue())


class WeekRead(unittest.TestCase):
    def setUp(self):
        self.dates = [datetime.date(2099,12,28)+datetime.timedelta(days=i) for i in range(7)]
        self.rows = []
        for d in self.dates:
            iso = d.isoformat()
            shift = dict(scheduleType=1, scheduleDate=iso, startTime=iso+' 07:00', endTime=iso+' 12:00',
                         mealStartTime=iso+' 09:00', mealEndTime=iso+' 10:30')
            emp = dict(employeeId='internal', employeeName='值班A', scheduleList=[shift],
                       monthWorkHoursUp=200, currentHoursOfMonth=198, currentScheduleHoursOfMonth=26,
                       remainderScheduleHoursOfMonth=2)
            self.rows.append(dict(success=True, date=iso, data=dict(scheduleDate=iso,
                             businessStartTime='07:00',businessEndTime='12:00',scheduleEmpList=[emp])))

    def test_exclude_only_replaceable_ticks(self):
        value = actual_week(self.rows, self.dates)
        p = value['people'][0]
        self.assertEqual((p['base'], p['replace']), (184,14))
        self.assertNotIn('internal', str(value))
        for row in self.rows:
            row['data']['scheduleEmpList'][0]['currentScheduleHoursOfMonth']=10
        self.assertNotIn('base', actual_week(self.rows, self.dates)['people'][0])

    def test_missing_day_or_missing_shift_is_not_closed(self):
        with self.assertRaises(WeekUnavailable):
            actual_week(self.rows[:-1], self.dates)
        self.rows[4]['data']['scheduleEmpList']=[]
        with self.assertRaises(WeekUnavailable):
            actual_week(self.rows, self.dates)
        self.rows[4]['data']['isPlanClosed']=True
        self.assertTrue(actual_week(self.rows, self.dates)['days'][4]['closed'])
