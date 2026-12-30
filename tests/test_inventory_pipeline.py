import contextlib
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from engine import inventory_pipeline as pipe
from engine import inventory_verifier as verify


def snapshot(t, rows=12):
    return dict(ok=True, snapshot_99_updated_at=t, snapshot_97_updated_at=t,
                snapshot_99_rows=rows, snapshot_97_rows=2)


class Verifier(unittest.TestCase):
    def setUp(self):
        self.base = snapshot('2026-12-31T23:59:00+08:00')
        self.latest = snapshot('2027-01-01T00:01:00+08:00')

    def test_both_advance(self):
        self.assertTrue(verify.compare(self.base, self.latest)[0])
        self.assertFalse(verify.compare(self.base, self.base)[0])
        for key in ('snapshot_99_updated_at', 'snapshot_97_updated_at'):
            self.assertFalse(verify.compare(self.base, {**self.latest, key: self.base[key]})[0])
        utc = snapshot('2026-12-31T15:59:00Z')
        self.assertFalse(verify.compare(self.base, utc)[0])

    def test_empty_and_abnormal(self):
        for n in [0, -1, False, 1]:
            self.assertFalse(verify.compare(self.base, snapshot('2027-01-01T00:01:00', n))[0])
        self.assertFalse(verify.compare(self.base, dict(self.latest, snapshot_97_rows=0))[0])
        with self.assertRaises(ValueError):
            verify.metadata([['META', '模拟', '', '2026-01-01 12:00', 1, 20], [1, '{}']], True)
        # Non-GS header tabular 99 snapshot is valid in unified parser.
        parsed_99 = verify.parse_snapshot_metadata(
            [['META', '模拟', '2026-12-26', '2026-12-26T15:19:22', 0, 2],
             ['SKU编码', '品名'], ['SKU-1', '甲'], ['SKU-2', '乙']],
            trend=False,
        )
        self.assertEqual(parsed_99['status'], 'ok')
        self.assertEqual(parsed_99['rows'], 2)

    @patch.object(verify.desktop, 'locate_binary', return_value='mock')
    @patch.object(verify.subprocess, 'run')
    def test_readonly_ranges_and_protocol(self, call, _):
        with tempfile.TemporaryDirectory() as tmp, contextlib.redirect_stderr(io.StringIO()) as log:
            (Path(tmp)/'build_trend_snapshot.py').write_text('BOOK_ID = "fixture"\nraise RuntimeError()', encoding='utf8')
            meta = ['META', '模拟', '2027-01-01', '2027-01-01T00:01:00+08:00']
            call.side_effect = [subprocess.CompletedProcess([], 0, json.dumps(dict(values=rows)))
                                for rows in [[meta+[0, 1], ['标题'], ['模拟记录']], [meta+[1, 2], [1, '{}']]]]
            result = verify.check('verify', tmp, dict(self.base, snapshot_99_rows=1))
            self.assertTrue(result['verified'])
            self.assertEqual(json.loads(log.getvalue())['type'], 'progress')
            for item in call.call_args_list:
                self.assertEqual(item.args[0][1:4], ['readonly', 'read', 'fixture'])
            self.assertNotIn('模拟记录', json.dumps(result, ensure_ascii=False))

    def test_missing_baseline_and_redaction(self):
        with contextlib.redirect_stderr(io.StringIO()):
            with patch.object(verify, 'read_snapshots', return_value=self.latest):
                self.assertFalse(verify.check('verify', '', None)['verified'])
            with patch.object(verify, 'read_snapshots', side_effect=ConnectionError('private_detail')):
                value = verify.check('baseline', '')
                self.assertFalse(value['ok'])
                self.assertNotIn('private_detail', str(value))


class Pipeline(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.src = [self.root/'a.JPG', self.root/'b.webp']
        for i, p in enumerate(self.src):
            p.write_bytes(b'mock-image'*(i+1))
        self.cfg = dict(workspace=str(self.root/'business'), user=str(self.root/'local'),
                        paths=list(map(str, self.src)), mode='inventory', date='2027-01-01',
                        channel='antigravity', remove=True)
        self.log = io.StringIO()
        self.enterContext(contextlib.redirect_stderr(self.log))

    def staged(self):
        m = pipe.stage(self.cfg)
        self.folder = pipe.staging(self.cfg, m['run'])
        self.proof = dict(run_id=m['run'], mode=self.cfg['mode'], date=self.cfg['date'],
                          images=len(self.src), completed=True)
        return m

    def receipt(self, **updates):
        (self.folder/'receipt.json').write_text(json.dumps({**self.proof, **updates}), encoding='utf8')

    def test_drive_priority_create_filter(self):
        drive = self.root/'G'/'我的云端硬盘'
        other = self.root/'H'/'My Drive'
        for folder in (drive, other):
            folder.mkdir(parents=True)
        self.assertFalse(pipe.inbox(self.cfg, 'locate', [drive, other])['exists'])
        folder = Path(pipe.inbox(self.cfg, 'create', [drive, other])['path'])
        self.assertEqual(folder, drive/pipe.SUBPATH)
        self.assertFalse((other/pipe.SUBPATH).exists())
        self.assertEqual(list(folder.iterdir()), [])
        for ext in ['JPG', 'Jpeg', 'WEBP', 'Heic', 'PNG', 'txt', 'png.exe']:
            (folder/('item.'+ext)).touch()
        (folder/'folder.jpg').mkdir()
        self.assertEqual(len(pipe.inbox({**self.cfg, 'inbox': str(folder)}, 'scan')['files']), 5)
        self.assertFalse(pipe.inbox(self.cfg, 'locate', [])['exists'])

    def test_protected_paths(self):
        with self.assertRaises(pipe.Stop):
            pipe.inbox(dict(self.cfg, inbox=str(self.root/'business'/'test')), 'create')
        self.assertFalse((self.root/'business').exists())
        with self.assertRaises(pipe.Stop):
            pipe.staging(self.cfg, '../old')

    def test_dispatch_rules(self):
        for channel in pipe.CHANNELS:
            for mode in pipe.MODES:
                self.cfg.update(mode=mode, channel=channel)
                m = self.staged()
                text = (self.folder/'dispatch_prompt.md').read_text(encoding='utf8')
                self.assertEqual(m['prompt'], text)
                for item in (channel if channel == 'codex' else 'Antigravity', mode, '2027-01-01',
                             '严禁本地 OCR', '经营看板', '消耗趋势摘要', 'receipt.json',
                             str(self.folder/'0001.jpg'), str(self.folder/'0002.webp')):
                    self.assertIn(item.lower(), text.lower())
                self.assertEqual('零干扰' in text, channel == 'codex')
        for line in self.log.getvalue().splitlines():
            self.assertEqual(json.loads(line)['percent'], 35)

    def test_focus_handoff_does_not_type(self):
        with patch.dict(pipe.os.environ, {'SystemRoot':str(self.root)}), patch.object(
                pipe.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0)) as run:
            for channel in pipe.CHANNELS:
                self.cfg['channel'] = channel
                pipe.dispatch(self.cfg)
                self.assertEqual(run.call_args.kwargs['env']['HERMES_AGENT'], channel)
                self.assertEqual(run.call_args.kwargs['env']['HERMES_WORK'], self.cfg['workspace'])
                self.assertNotRegex(run.call_args.args[0][-1], r'SendKeys|mouse_event|SendInput')
        self.assertEqual([json.loads(line)['percent'] for line in self.log.getvalue().splitlines()], [55, 55])

    def test_verified_cleanup(self):
        m = self.staged()
        self.receipt()
        expected = sum(p.stat().st_size for p in self.src)
        other = self.root/'other.jpg'
        other.touch()
        result = pipe.finish(self.cfg, m, 'verified')
        self.assertFalse(self.folder.exists())
        self.assertTrue(other.exists())
        self.assertFalse(any(p.exists() for p in self.src))
        self.assertEqual((result['count'], result['bytes']), (2, expected))

    def test_no_or_mismatched_receipt(self):
        m = self.staged()
        self.assertTrue(pipe.finish(self.cfg, m, 'verified')['pending'])
        for bad in [dict(run_id='old'), dict(images=1), dict(completed=False), dict(date='2026-01-01'),
                    dict(mode='arrival')]:
            self.receipt(**bad)
            self.assertTrue(pipe.finish(self.cfg, m, 'verified')['pending'])
        self.assertTrue(all(p.exists() for p in self.src))
        self.assertTrue(self.folder.exists())

    def test_fail_timeout_abort_no_deletion(self):
        m = self.staged()
        self.receipt()
        for outcome in ('failed','timeout','aborted','waiting'):
            self.assertTrue(pipe.finish(self.cfg, m, outcome)['protected'])
            self.assertTrue(all(p.exists() for p in self.src))
            self.assertTrue(self.folder.exists())

    def test_manual_keep_and_manual_delete(self):
        m = self.staged()
        pipe.finish(dict(self.cfg, remove=False), m, 'confirmed')
        self.assertFalse(self.folder.exists())
        self.assertTrue(all(p.exists() for p in self.src))
        m = self.staged()
        self.assertEqual(pipe.finish(self.cfg, m, 'confirmed')['count'], 2)

    def test_replacement_protects_whole_queue(self):
        m = self.staged()
        self.receipt()
        self.src[-1].write_bytes(b'another-image')
        with self.assertRaises(pipe.Stop):
            pipe.finish(self.cfg, m, 'verified')
        self.assertTrue(all(p.exists() for p in self.src))

    def test_cli_stage_jsonl(self):
        result = subprocess.run([sys.executable, '-B', '-I', '-X', 'utf8', pipe.__file__, '--action', 'stage'],
                                input=json.dumps(self.cfg).encode(), capture_output=True, check=True)
        self.assertEqual(json.loads(result.stderr)['type'], 'progress')
        self.assertEqual(len(json.loads(result.stdout)['files']), 2)

    def test_stage_uses_previous_business_date_and_rejects_invalid_dates(self):
        self.cfg['date'] = '2026-12-26'
        m = self.staged()
        text = (self.folder / 'dispatch_prompt.md').read_text(encoding='utf8')
        self.assertEqual(m['date'], '2026-12-26')
        self.assertIn('业务日期 2026-12-26', text)
        self.assertIn('"date": "2026-12-26"', text)

        for bad in ('', '2026-02-30', '2026-13-01', 'bad', None, 20261226):
            with self.subTest(bad=bad), self.assertRaisesRegex(pipe.Stop, '业务日期格式无效'):
                pipe.stage({**self.cfg, 'date': bad})
