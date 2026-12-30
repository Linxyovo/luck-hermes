import copy
import json
import subprocess
import sys
import unittest
from pathlib import Path

from engine.schedule_solver import available, candidates, context, evaluate, solve, patterns, check_day

ROOT = Path(__file__).resolve().parents[1]


def sample():
    staff = [dict(id=str(i), name=name, priority_weight=i+1, has_green_lead=i < 2,
                  max_weekly_hours=cap, min_weekly_hours=goal, availability=['available']*7)
             for i, (name, cap, goal) in enumerate([
                 ('店长', 50, 42), ('值班A', 48, 26), ('伙伴B', 32, 12), ('伙伴C', 26, 8)])]
    staff[2]['availability'][1] = 'off'
    staff[3]['availability'][3] = 'no_morning'
    days = [dict(hours=h, cups=c, mode='weekend' if i >= 5 else 'inventory' if i == 3 else 'regular')
            for i, (h, c) in enumerate(zip([20.5, 20, 22, 21, 20.5, 14, 14],
                                           [420, 400, 440, 430, 410, 230, 210]))]
    return dict(week_config=dict(days=days), staff=staff)


def office():
    data = sample()
    for i, day in enumerate(data['week_config']['days']):
        start, end = (14, 37) if i < 5 else (15 if i == 5 else 16, 36)
        day.update(hours=[20, 20, 20, 20, 20, 11.5, 11][i],
                   business_open=start, business_close=end, shift_open=start-1, shift_close=end+1)
    return data


class CrossWeek(unittest.TestCase):
    def setUp(self):
        self.data = office()
        self.week = self.data['week_config']
        self.manager, self.other = self.data['staff'] = self.data['staff'][:2]
        for m in self.data['staff']:
            m.update(min_weekly_hours=0, max_weekly_hours=69)
        for d in self.week['days']:
            d.update(mode='weekend', business_open=15, business_close=36,
                     shift_open=14, shift_close=37, hours=11.5)

    def worked(self, plan):
        self.assertTrue(all(m['max_consecutive_in_window'] <= 6 for m in plan['summary']))
        self.assertEqual(plan['rules'][6:8], [7, 7])
        self.assertTrue(all(all(day['heat']) for day in plan['days']))
        return [any(s['id']=='0' for s in shifts) for shifts in plan['schedule']]

    def test_four_plus_two(self):
        self.manager['trailing_work_days'] = 4
        self.other['availability'][:2] = ['off']*2
        for plan in solve(self.data):
            self.assertEqual(self.worked(plan)[:3], [True, True, False])
            self.assertEqual(plan['summary'][0]['max_consecutive_in_window'], 6)

    def test_six_monday_rest(self):
        self.week['monday_manager_launch'] = False
        self.manager['trailing_work_days'] = 6
        self.other['availability'][1] = 'off'
        for plan in solve(self.data):
            self.assertEqual(self.worked(plan)[:2], [False, True])
            self.assertEqual(plan['summary'][0]['max_consecutive_in_window'], 6)

    def test_closed_reset(self):
        self.manager['trailing_work_days'] = 4
        self.other['availability'][:4] = ['off']*4
        self.week['days'][2]['mode'] = 'closed'
        for plan in solve(self.data):
            self.assertEqual(self.worked(plan)[:4], [True, True, False, True])

    def test_launch_and_exemption(self):
        self.manager['is_store_manager'] = False
        self.other['is_store_manager'] = True
        for plan in solve(self.data):
            self.assertTrue(any(s['id']=='1' and s['start']==14 for s in plan['schedule'][0]))
        self.other['availability'][0] = 'off'
        self.week['monday_manager_launch'] = False
        for plan in solve(self.data):
            self.assertTrue(self.worked(plan)[0])
            self.assertEqual(len(plan['schedule'][0]), 1)

    def test_sunday_lookahead_and_shortage(self):
        self.week['days'][0]['mode'] = 'closed'
        self.manager['trailing_work_days'] = 6
        self.other['availability'][1:6] = ['off']*5
        for plan in solve(self.data):
            self.assertFalse(self.worked(plan)[6])
            self.assertFalse(plan['manager_warning'])
        self.other['availability'][6] = 'off'
        plan = solve(self.data)[0]
        self.assertEqual(plan['summary'][0]['ending_consecutive_days'], 6)
        self.assertEqual(plan['manager_warning'], '周日满6·将卡死下周一上新')

    def test_conflicts(self):
        self.manager['trailing_work_days'] = 6
        with self.assertRaisesRegex(ValueError, 'R7.*R8.*关闭'):
            solve(self.data)
        self.manager['trailing_work_days'] = 0
        for state in ('off', 'no_morning'):
            self.manager['availability'][0] = state
            with self.assertRaisesRegex(ValueError, '休或早禁.*R8'):
                solve(self.data)

    def test_validate_cli(self):
        shifts = [[dict(id='0', start=14, end=37, rest_start=0, rest_end=0)] for _ in range(7)]
        def check():
            raw = subprocess.check_output([sys.executable, '-B', str(ROOT/'engine/schedule_solver.py'),
                                           '--validate'], input=json.dumps(dict(self.data, schedule=shifts)).encode())
            return json.loads(raw)['plans'][0]
        self.manager['trailing_work_days'] = 4
        plan = check()
        self.assertIn('连班 7 天', plan['days'][2]['issues'][6])
        self.assertFalse(plan['days'][1]['issues'][6])
        self.assertEqual(plan['summary'][0]['max_consecutive_in_window'], 11)
        shifts[0][0]['id'] = '1'
        plan = check()
        self.assertIn('07:00', plan['days'][0]['issues'][7])
        self.assertEqual(plan['rules'][6:8], [7, 6])
        self.assertTrue(plan['manager_warning'])


class HolidayWindows(unittest.TestCase):
    def test_friday_closed_shifted_weekend(self):
        data = office()
        days = data['week_config']['days']
        days[3]['mode'] = 'regular'
        days[4]['mode'] = 'closed'
        days[6].update(business_open=15, shift_open=14)
        plans = solve(data)
        self.assertEqual(len(plans), 3)
        for plan in plans:
            self.assertEqual(plan['base'], 102.5)
            self.assertEqual(plan['holiday_summary']['full_time_reference'], 32)
            self.assertEqual(plan['schedule'][4], [])
            self.assertTrue(plan['days'][4]['exempt'])
            self.assertEqual(plan['days'][4]['heat'], [])
            self.assertFalse(any(plan['days'][4]['issues']))
            for index in (5, 6):
                shifts = plan['schedule'][index]
                self.assertEqual((shifts[0]['start'], shifts[-1]['end']), (14, 37))
                self.assertTrue(all(s['rest_end'] == 0 for s in shifts))
                self.assertEqual(plan['days'][index]['heat'], [1]*23)
                self.assertFalse(any(plan['days'][index]['issues'][:5]))
                self.assertEqual(plan['days'][index]['hours'], 11.5)
        schedule = copy.deepcopy(plans[0]['schedule'])
        schedule[5][0]['start'] += 1
        schedule[5][-1]['end'] -= 1
        issues = evaluate(dict(data, schedule=schedule))['days'][5]['issues']
        self.assertIn('07:00', issues[0])
        self.assertIn('18:30', issues[1])
        self.assertIn('无人', issues[3])

    def test_seamless_single_and_relay(self):
        for mode in ('weekend','holiday'):
            self.assertEqual(list(patterns(14, 37, mode)), [
                [(14,37,0,0)], [(14,26,0,0),(26,37,0,0)]])
        data = office()
        plan = solve(data)[0]
        self.assertEqual(plan['base'], 122.5)
        schedule = copy.deepcopy(plan['schedule'])
        schedule[5] = [dict(id='0', start=14, end=37, rest_start=20, rest_end=24)]
        self.assertIn('无人', evaluate(dict(data, schedule=schedule))['days'][5]['issues'][3])

    def test_long_day(self):
        data = office()
        data['week_config']['days'][0].update(business_close=44, shift_close=45, hours=27)
        for plan in solve(data):
            day, shifts = plan['days'][0], plan['schedule'][0]
            self.assertEqual(len(day['heat']), 32)
            self.assertGreaterEqual(min(day['heat']), 1)
            self.assertFalse(any(day['issues'][:5]))
            self.assertGreaterEqual(shifts[0]['end'], shifts[1]['start'])
            self.assertGreaterEqual(shifts[0]['end'], 32)
            for row in shifts:
                self.assertLessEqual(row['end']-row['start'], 25)
                self.assertLessEqual(row['rest_end']-row['rest_start'], 5)

    def test_three_closed_and_all_closed(self):
        data = office()
        for d in data['week_config']['days'][4:]:
            d['mode'] = 'closed'
        plan = solve(data)[0]
        self.assertEqual(plan['holiday_summary'], dict(open_days=4, closed_days=3,
                         deducted_hours=42.5, full_time_reference=32))
        self.assertEqual(plan['base'], 80)
        self.assertEqual(plan['schedule'][4:], [[], [], []])
        for d in data['week_config']['days']:
            d['mode'] = 'closed'
        result = solve(data)[0]
        self.assertEqual(result['base'], 0)
        self.assertEqual(result['hours'], 0)
        self.assertEqual(result['passed'], 9)

    def test_low_peak_restore_and_official(self):
        data = office()
        day = data['week_config']['days'][4]
        day['mode'] = 'holiday'
        original = day.copy()
        for mode, h, cups in [('holiday',13,267),('closed',0,0),('holiday',13,267)]:
            day['mode'] = mode
            row = solve(data)[0]['days'][4]
            self.assertEqual((row['recommended'],row['cups']), (h,cups))
            self.assertTrue(all(row['heat']))
        self.assertEqual(day, original)
        day.update(factor=.5)
        self.assertEqual(solve(data)[0]['base'], 112.5)
        day.update(official=True)
        self.assertEqual(solve(data)[0]['base'], 122.5)

    def test_capacity_shortfall(self):
        data = office()
        data['staff'][2].update(availability=['available']+['off']*3+['available']*3,
                                min_weekly_hours=28)
        for d in data['week_config']['days'][4:]:
            d['mode'] = 'closed'
        for plan in solve(data):
            self.assertIn('伙伴B 可供 1 天', ' '.join(plan['capacity_notes']))
            self.assertTrue(all(all(d['heat']) for d in plan['days'][:4]))
            self.assertLessEqual(plan['summary'][2]['days'], 1)


class Solver(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.data = sample()
        cls.plans = solve(cls.data)

    def test_top_three(self):
        self.assertEqual(len({str(p['schedule']) for p in self.plans}), 3)
        for p in self.plans:
            self.assertEqual(p['passed'], 9, p['days'][0]['issues'])
            self.assertEqual([s['sales'] for s in p['scenarios']], [85, 90, 97, 100])
            self.assertEqual(len(p['days'][0]['heat']), 25)
            self.assertAlmostEqual(p['scenarios'][-1]['achievement'], 100*p['base']/p['hours'], places=1)

    def test_green(self):
        for p in self.plans:
            self.assertEqual(p['rules'][:2], [7, 7])
        data = copy.deepcopy(self.data)
        for s in data['staff']:
            s['has_green_lead'] = False
        p = evaluate(dict(data, schedule=self.plans[0]['schedule']))
        self.assertEqual(p['rules'][:2], [0, 0])
        with self.assertRaisesRegex(ValueError, '绿值'):
            solve(data)

    def test_unavailable(self):
        data = sample()
        data['staff'][2]['availability'][2] = 'no_afternoon'
        for p in solve(data):
            for day, shifts in enumerate(p['schedule']):
                for s in shifts:
                    state = data['staff'][int(s['id'])]['availability'][day]
                    self.assertNotEqual(state, 'off')
                    if state == 'no_morning':
                        self.assertGreaterEqual(s['start'], 26)
                    if state == 'no_afternoon':
                        self.assertLessEqual(s['end'], 26)
        self.assertFalse(available(data['staff'][2], 2, 25, 27))

    def test_priority(self):
        for p in self.plans:
            self.assertTrue(40 <= p['summary'][0]['hours'] <= 44.5, p['summary'])
            for row, member in zip(p['summary'], self.data['staff']):
                self.assertLessEqual(row['hours'], member['max_weekly_hours'])

    def test_relay(self):
        # Legacy early handoff remains available only when this store opts out.
        data=copy.deepcopy(self.data)
        data['week_config']['weekdayMinOffTime']='none'
        w, staff = context(data)
        relay = next(row for _, row, _, _ in candidates(w, staff, 0)
                     if len(row) == 3 and row[1]['end'] == row[2]['start'] == 26 and row[2]['end'] == 38)
        self.assertTrue(staff[int(relay[2]['id'])]['has_green_lead'])
        p = evaluate(dict(data, schedule=[relay]+self.plans[0]['schedule'][1:]))
        self.assertFalse(any(p['days'][0]['issues'][:5]))

    def test_inventory_offset(self):
        for p in self.plans:
            self.assertEqual(p['days'][3]['heat'][-4:], [2]*4)
            self.assertTrue(any(d['hours'] <= 18 and d['heat'][-4:] == [1]*4 for d in p['days'][:5]))
            self.assertTrue(88 <= p['ratio'] <= 92)

    def test_weekend(self):
        for day in self.plans[0]['schedule'][5:]:
            self.assertEqual(len(day), 1)
            self.assertTrue(self.data['staff'][int(day[0]['id'])]['has_green_lead'])

    def test_larger_roster_preserves_backup_teams(self):
        data = sample()
        for i in range(4, 8):
            data['staff'].append(dict(data['staff'][0], id=str(i), name='伙伴'+str(i),
                                      priority_weight=i+1, min_weekly_hours=0))
        for plan in solve(data):
            self.assertTrue(all(plan['schedule']))
            self.assertEqual(plan['passed'], 9)

    def test_validate_cli(self):
        schedule = copy.deepcopy(self.plans[0]['schedule'])
        schedule[0][0].update(start=13, end=38, rest_start=20, rest_end=27)
        raw = subprocess.check_output([sys.executable, '-B', str(ROOT/'engine/schedule_solver.py'), '--validate'],
                                      input=json.dumps(dict(self.data, schedule=schedule)).encode())
        plan = json.loads(raw)['plans'][0]
        self.assertIn('3.5h', plan['days'][0]['issues'][2])
        self.assertEqual(plan['rules'][2], 6)
        self.assertLess(plan['score'], self.plans[0]['score'])


class BalanceAndInventory(unittest.TestCase):
    def test_balance_edges_and_theory(self):
        d = office()
        d['week_config']['theory_hours'] = 32
        m = d['staff'][1]
        m.update(is_deputy=True, min_weekly_hours=0)
        for end, color in [(-37.5,'red'),(-37,'amber'),(-30,'amber'),(-29.5,'ok'),
                           (31.5,'ok'),(32,'amber'),(40,'amber'),(40.5,'red')]:
            m['balance'] = end+32
            plan = evaluate(dict(d,schedule=[[]]*7))
            r = plan['summary'][1]
            self.assertEqual((r['week_delta'],r['ending_balance'],r['balance_level']),(-32,end,color))
            self.assertEqual('期末结余' in plan['days'][0]['issues'][5],color=='red')
            self.assertNotIn('ending_balance',plan['summary'][2])

    def test_cap_and_repayment(self):
        data = office()
        data['week_config']['fulltimeBalancePolicy']='catchup_first'
        for balance in (38,40,-10):
            data['staff'][0]['balance'] = balance
            for plan in solve(data):
                member = plan['summary'][0]
                self.assertTrue(all(all(r['heat']) for r in plan['days']))
                self.assertLessEqual(member['ending_balance'],40)
                self.assertEqual(member['effective_cap'], min(50,80-balance))
                if balance < 0:
                    self.assertGreater(member['hours'],45)

    def test_weekly_deputy_and_monthly_manager(self):
        data = office()
        manager, deputy = data['staff'][:2]
        manager['availability'][3]='no_afternoon'
        with self.assertRaisesRegex(ValueError,'周盘须全职'):
            solve(data)
        deputy['is_deputy']=True
        plans=solve(data)
        for p in plans:
            self.assertTrue(any(s['id']=='1' and s['end']==38 for s in p['schedule'][3]))
        data['week_config']['days'][3]['mode']='monthly'
        with self.assertRaisesRegex(ValueError,'月盘须店长'):
            solve(data)
        self.assertIn('月盘',evaluate(dict(data,schedule=plans[0]['schedule']))['days'][3]['issues'][1])
        manager['availability'][3]='available'
        for p in solve(data):
            self.assertTrue(any(s['id']=='0' and s['end']==38 for s in p['schedule'][3]))
            self.assertEqual(p['days'][3]['heat'][-4:],[2]*4)

    def test_short_shifts_and_peaks(self):
        d=office()
        w,staff=context(d)
        for i in range(7):
            for _,shifts,_,_ in candidates(w,staff,i):
                for s in shifts:
                    rest=s['rest_end']-s['rest_start']
                    if rest>=3:
                        self.assertGreaterEqual(min(s['rest_start']-s['start'],s['end']-s['rest_end']),5)
        plans=solve(d)
        self.assertEqual(len(set(p['hours'] for p in plans))>=2,True)
        self.assertTrue(any(all(n>=2 for n in row['heat'][2:8]+row['heat'][10:15])
                            for row in plans[0]['days'][:5]))
        for day in d['week_config']['days']:
            day['mode']='closed'
        self.assertEqual(len(solve(d)),1)



class BalanceDecimalStaggered(unittest.TestCase):
    def low(self):
        d=office()
        d['week_config']['theory_hours']=32
        d['staff'][0]['balance']=-10.4
        d['staff'][1].update(is_deputy=True,balance=12.3,min_weekly_hours=26)
        for i,day in enumerate(d['week_config']['days']):
            day['cups']=round(day['hours']*12)
            if i==4:
                day['mode']='closed'
        return d

    def test_decimal_balance_exact_and_edges(self):
        d=self.low()
        # Four 10-hour working days at a half-hour time resolution.
        day=[dict(id='0',start=13,end=38,rest_start=19,rest_end=24)]
        result=evaluate(dict(d,schedule=[day]*4+[[],[],[]]))
        m=result['summary'][0]
        self.assertEqual((m['balance'],m['hours'],m['week_delta'],m['ending_balance']),(-10.4,40,8,-2.4))
        for end,color in ((-37.1,'red'),(-37.0,'amber'),(-36.9,'amber'),(39.9,'amber'),(40.0,'amber'),(40.1,'red')):
            d['staff'][0]['balance']=round(end+32,1)
            row=evaluate(dict(d,schedule=[[]]*7))['summary'][0]
            self.assertEqual((row['ending_balance'],row['balance_level']),(end,color))
        for bad in (-200.1,200.1,1.25):
            d['staff'][0]['balance']=bad
            with self.assertRaises(ValueError):
                context(d)

    def test_staggered_pair_and_split_rejection(self):
        d=self.low(); w,staff=context(d)
        roster={m['id']:m for m in staff}
        shifts=[dict(id='0',start=13,end=38,rest_start=20,rest_end=25),
                dict(id='1',start=15,end=38,rest_start=25,rest_end=30)]
        heat,problems=check_day(w,roster,0,shifts)
        self.assertTrue(all(heat))
        self.assertFalse(any(problems))
        for bad in (dict(id='0',start=15,end=34,rest_start=25,rest_end=30),
                    dict(id='0',start=15,end=28,rest_start=21,rest_end=24)):
            self.assertTrue(check_day(w,roster,0,[bad])[1][2])
        bad=[dict(shifts[0]),dict(shifts[1],rest_start=19,rest_end=24)]
        self.assertIn('无人',check_day(w,roster,0,bad)[1][3])

    def test_low_mode_solver_repayment_and_distinct_display(self):
        d=self.low();d['week_config']['fulltimeBalancePolicy']='catchup_first'; plans=solve(d)
        self.assertEqual(len(plans),3)
        self.assertEqual(len({(p['score'],p['hours'],p['summary'][0]['hours']) for p in plans}),3)
        for p in plans:
            self.assertEqual(p['passed'],9,p['days'][0]['issues'])
            self.assertTrue(all(all(r['heat']) for r in p['days']))
            self.assertTrue(all(not any(r['issues'][:5]) for r in p['days']))
            m=p['summary'][0]
            self.assertTrue(38<=m['hours']<=42.5,m)
            self.assertLessEqual(m['ending_balance'],40)
            self.assertEqual(m['ending_balance'],round(-10.4+m['hours']-32,1))
            for day in p['schedule']:
                for s in day:
                    rest=s['rest_end']-s['rest_start']
                    if rest>=3: self.assertGreaterEqual(min(s['rest_start']-s['start'],s['end']-s['rest_end']),5)


class PolicyControls(unittest.TestCase):
    def test_weekday_floor_and_exemptions(self):
        d=BalanceDecimalStaggered().low()
        d['week_config']['days'][3]['mode']='monthly'
        d['staff'][0]['availability']=['available']*7
        d['staff'][1]['availability']=['available']*7
        def shifts(end):
            return [dict(id='1',start=13,end=end,rest_start=0,rest_end=0),
                    dict(id='0',start=19,end=38,rest_start=0,rest_end=0)]
        for floor,end,valid in [('16:00',31,False),('16:00',32,True),('15:00',30,True),('none',27,True)]:
            d['week_config']['weekdayMinOffTime']=floor
            w,staff=context(d);roster={m['id']:m for m in staff}
            for day in range(4):
                self.assertEqual('工作日首位离岗' not in check_day(w,roster,day,shifts(end))[1][3],valid)
        d['week_config']['weekdayMinOffTime']='16:00'
        d['week_config']['days'][1].update(mode='holiday',official=True)
        d['week_config']['days'][5].update(shift_open=14,shift_close=38,business_open=15,business_close=37)
        w,staff=context(d);roster={m['id']:m for m in staff}
        for day,a in [(1,13),(5,14)]:
            relay=[dict(id='1',start=a,end=26,rest_start=0,rest_end=0),dict(id='0',start=26,end=38,rest_start=0,rest_end=0)]
            self.assertFalse(any(check_day(w,roster,day,relay)[1]))
        self.assertFalse(any(check_day(w,roster,4,[])[1]))
        for key in ('weekdayMinOffTime','fulltimeBalancePolicy','weekendRelayPolicy'):
            bad=copy.deepcopy(d);bad['week_config'][key]='bad'
            with self.assertRaises(ValueError):context(bad)

    def test_severe_balance_correction_can_adjust_reference_target(self):
        d=BalanceDecimalStaggered().low()
        d['staff'][0]['balance']=31
        d['staff'][1]['balance']=-25
        w,staff=context(d)
        self.assertLess(staff[0]['anchor'],w['theory_hours'])
        self.assertLessEqual(staff[0]['min_weekly_hours'],staff[0]['anchor'])
        self.assertGreater(staff[1]['anchor'],w['theory_hours']+4)
        self.assertLessEqual(staff[0]['max_weekly_hours'],w['theory_hours']+40-31)

    def test_precise_balanced_segments(self):
        w,staff=context(BalanceDecimalStaggered().low());roster={m['id']:m for m in staff}
        for start,end,u,v,valid in [(13,32,19,24,True),(15,32,20,25,True),(15,34,25,30,False),(15,29,21,24,True),(15,28,21,24,False),(15,36,19,23,False)]:
            s=dict(id='0',start=start,end=end,rest_start=u,rest_end=v)
            self.assertEqual(not check_day(w,roster,0,[s])[1][2],valid)

    def test_all_policy_modes(self):
        d=BalanceDecimalStaggered().low()
        results={}
        for bp,rp in [('balanced','relay'),('catchup_first','relay'),('share_parttime','relay'),('balanced','full_day'),('balanced','auto')]:
            x=copy.deepcopy(d);x['week_config'].update(weekdayMinOffTime='16:00',fulltimeBalancePolicy=bp,weekendRelayPolicy=rp)
            plans=solve(x);self.assertEqual(len(plans),3)
            for p in plans:
                self.assertEqual(p['passed'],9,p['days'][0]['issues'])
                self.assertTrue(all(-37<=m['ending_balance']<=40 for m in p['summary'] if 'ending_balance' in m))
                for i,day in enumerate(p['schedule'][:4]):
                    if len(day)>=2: self.assertTrue(all(s['end']>=32 for s in day))
                if rp=='relay':
                    self.assertLessEqual(sum(any(s['id']=='0' for s in p['schedule'][i]) for i in (5,6)),1)
                    self.assertLessEqual(p['summary'][0]['ending_consecutive_days'],1)
                if rp=='full_day':
                    self.assertEqual([len(p['schedule'][i]) for i in (5,6)],[1,1])
            results[bp,rp]=plans[0]
        def hrs(bp):return results[bp,'relay']['summary'][0]['hours']
        self.assertTrue(32<=hrs('balanced')<=36,hrs('balanced'))
        self.assertGreater(hrs('catchup_first'),hrs('balanced'))
        self.assertLess(hrs('share_parttime'),hrs('catchup_first'))
        share=results['share_parttime','relay']
        self.assertTrue(all(r['hours']>=d['staff'][i]['min_weekly_hours'] for i,r in enumerate(share['summary']) if i>=2))
        self.assertNotEqual(results['balanced','auto']['schedule'],results['balanced','relay']['schedule'])


class WeekdayGuards(unittest.TestCase):
    def setUp(self):
        self.data = BalanceDecimalStaggered().low()
        self.week = self.data['week_config']
        self.week.update(low=82, high=87, fulltimeBalancePolicy='balanced',
                         weekendRelayPolicy='relay', weekdayMinOffTime='16:00')
        self.week['days'][3].update(hours=21.5, mode='monthly')

    @staticmethod
    def shift(i, start, end, u=0, v=0):
        return dict(id=str(i), start=start, end=end, rest_start=u, rest_end=v)

    def issues(self, shifts, day=2):
        w, staff = context(self.data)
        return check_day(w, {m['id']:m for m in staff}, day, shifts)[1]

    def test_wednesday_validate_cli_both_guards(self):
        schedule = [[], [], [self.shift(0,13,32), self.shift(1,29,38)], [], [], [], []]
        raw = subprocess.check_output([sys.executable, '-B', str(ROOT/'engine/schedule_solver.py'), '--validate'],
                                      input=json.dumps(dict(self.data, schedule=schedule)).encode())
        plan = json.loads(raw)['plans'][0]
        issues = plan['days'][2]['issues']
        self.assertRegex(issues[2], '周三 .*9.5h 超过 6.5h')
        self.assertIn('周三 第二人 14:30 到岗，晚于 08:00 上限', issues[3])
        self.assertIn('08:00 早峰不足两人', issues[3])
        self.assertTrue(all(n < 7 for n in plan['rules'][2:4]))

    def test_deadlines_and_early_break(self):
        for mode in ('regular', 'inventory', 'monthly'):
            self.week['days'][2]['mode'] = mode
            for limit,tick in [('07:30',15),('08:00',16),('08:30',17),('none',None)]:
                self.week['weekdayMaxSecondArrival'] = limit
                for t in (15,16,17,18):
                    pair = [self.shift(0,13,38,20,25), self.shift(1,t,38,25,30)]
                    self.assertEqual(bool(self.issues(pair)[3]), tick is not None and t>tick)
        self.week['days'][2]['mode'] = 'regular'
        self.week['weekdayMaxSecondArrival'] = '08:00'
        early = [self.shift(0,13,32,18,23), self.shift(1,16,38,23,28)]
        self.assertIn('早峰中休', self.issues(early)[3])
        self.assertIn('09:00 早峰不足两人', self.issues(early)[3])
        self.week['weekdayMaxSecondArrival'] = '09:00'
        with self.assertRaisesRegex(ValueError, '到位'):
            context(self.data)

    def test_both_sides_of_break_and_solo_exemption(self):
        for start,end in [(19,24),(27,32)]:
            self.assertIn('7.0h',self.issues([self.shift(0,13,38,start,end),self.shift(1,16,29)])[2])
        for mode in ('weekend','holiday'):
            self.week['days'][2].update(mode=mode, shift_open=14, shift_close=37,
                                        business_open=15, business_close=36)
            self.assertFalse(any(self.issues([self.shift(0,14,37)])))
            self.assertFalse(any(self.issues([self.shift(0,14,26),self.shift(1,26,37)])))
            self.assertIn('7.0h',self.issues([self.shift(0,14,28),self.shift(1,28,37)])[2])

    def test_low_budget_templates(self):
        w, staff = context(self.data)
        hours = {ticks/2 for _, pair, ticks, _ in candidates(w,staff,2)
                 if len(pair)==2 and sorted((s['start'],s['end']) for s in pair)==[(13,32),(16,38)]
                 and any(s['end']==38 and s['rest_end']-s['rest_start']==5 for s in pair)}
        self.assertTrue({15.5,16} <= hours)

    def test_104h_month_end_three_green_plans(self):
        self.week['weekdayMaxSecondArrival'] = '08:00'
        plans = solve(self.data)
        self.assertEqual(len(plans),3)
        self.assertEqual(len({json.dumps(p['schedule']) for p in plans}),3)
        for p in plans:
            self.assertEqual((p['base'],p['passed'],p['summary'][0]['balance']),(104,9,-10.4))
            self.assertTrue(82 <= p['hours']/104*100 <= 87)
            self.assertEqual(p['schedule'][4],[])
            for day,shifts in enumerate(p['schedule']):
                if day<4:
                    self.assertGreaterEqual(len(shifts),2)
                    self.assertLessEqual(sorted(s['start'] for s in shifts)[1],16)
                    self.assertGreaterEqual(min(s['end'] for s in shifts),32)
                    self.assertTrue(all(not s['rest_start'] or s['rest_start']>=19 for s in shifts))
                    for t in range(16,19):
                        self.assertGreaterEqual(p['days'][day]['heat'][t-13],2)
                if len(shifts)>=2:
                    for s in shifts:
                        x,y,u,v = (s[k] for k in ('start','end','rest_start','rest_end'))
                        self.assertLessEqual(max(u-x,y-v) if v else y-x,13)


class CurveAndRelay(unittest.TestCase):
    @staticmethod
    def _curve(a, b, overrides=None):
        arr = [0.0] * 48
        for t in range(a, b):
            arr[t] = 1.0
        for t, val in (overrides or {}).items():
            arr[t] = float(val)
        return arr

    def _base_payload(self, staff, days, low=80, high=105, strategy='curve_adaptive'):
        return dict(
            staff=staff,
            week_config=dict(
                start_date='2026-12-28',
                low=low,
                high=high,
                coverageStrategy=strategy,
                days=days,
            ),
        )

    def test_curve_driven_two_person_morning_peak_store(self):
        curve = self._curve(13, 38, {t: 2 for t in range(16, 21)})
        days = [
            dict(
                mode='regular' if i < 5 else 'weekend',
                shift_open=13 if i < 5 else 14,
                shift_close=38 if i < 5 else 37,
                business_open=14 if i < 5 else 15,
                business_close=37 if i < 5 else 36,
                hours=15.0 if i < 5 else 11.5,
                cups=220 if i < 5 else 140,
                recommended_curve=curve if i < 5 else self._curve(14, 37),
                curve_source='leap',
            )
            for i in range(7)
        ]
        staff = [
            dict(id='0', name='M0', priority_weight=1, has_green_lead=True, is_store_manager=True, max_weekly_hours=44, min_weekly_hours=32, balance=0, availability=['available']*7),
            dict(id='1', name='P1', priority_weight=2, has_green_lead=True, max_weekly_hours=40, min_weekly_hours=12, availability=['available']*7),
            dict(id='2', name='P2', priority_weight=3, has_green_lead=False, max_weekly_hours=40, min_weekly_hours=12, availability=['available']*7),
        ]
        plans = solve(self._base_payload(staff, days, low=80, high=115))
        self.assertGreaterEqual(len(plans), 1)
        p = plans[0]
        self.assertEqual(p['days'][0]['curve_source'], 'leap')
        self.assertTrue(all(p['days'][0]['heat'][t - 13] >= 2 for t in range(16, 21)))

    def test_curve_driven_three_person_midday_evening_mall_store(self):
        # Mall peaks at 3 staff during 12:00-14:00 (24..28) and 18:00-20:00 (36..40)
        curve = self._curve(18, 42, {t: 2 for t in range(22, 41)})
        for t in list(range(24, 28)) + list(range(36, 40)):
            curve[t] = 3.0
        days = [
            dict(
                mode='regular',
                shift_open=18,
                shift_close=42,
                business_open=19,
                business_close=41,
                hours=25.5,
                cups=560,
                recommended_curve=curve,
                curve_source='leap',
            )
            for _ in range(7)
        ]
        staff = [
            dict(id='0', name='M0', priority_weight=1, has_green_lead=True, is_store_manager=True, max_weekly_hours=48, min_weekly_hours=36, balance=0, availability=['available']*7),
            dict(id='1', name='F1', priority_weight=2, has_green_lead=True, is_deputy=True, max_weekly_hours=48, min_weekly_hours=36, balance=0, availability=['available']*7),
            dict(id='2', name='P1', priority_weight=3, has_green_lead=True, max_weekly_hours=40, min_weekly_hours=12, availability=['available']*7),
            dict(id='3', name='P2', priority_weight=4, has_green_lead=False, max_weekly_hours=40, min_weekly_hours=12, availability=['available']*7),
            dict(id='4', name='P3', priority_weight=5, has_green_lead=False, max_weekly_hours=40, min_weekly_hours=8, availability=['available']*7),
        ]
        plans = solve(self._base_payload(staff, days, low=75, high=115))
        self.assertGreaterEqual(len(plans), 1)
        peak_heat = plans[0]['days'][0]['heat']
        self.assertTrue(all(peak_heat[t - 18] >= 3 for t in range(24, 28)))
        self.assertTrue(all(peak_heat[t - 18] >= 3 for t in range(36, 40)))

    def test_no_curve_falls_back_gracefully(self):
        data = BalanceDecimalStaggered().low()
        data['week_config'].update(low=82, high=92, coverageStrategy='curve_adaptive')
        for d in data['week_config']['days']:
            d.pop('recommended_curve', None)
            d.pop('curve_source', None)
        plans = solve(data)
        self.assertGreaterEqual(len(plans), 1)
        self.assertEqual(plans[0]['days'][0]['curve_source'], 'fallback')

    def test_day_relay_saturday_seamless_and_conflict(self):
        data = BalanceDecimalStaggered().low()
        data['week_config'].update(low=82, high=95, weekendRelayPolicy='full_day')
        data['week_config']['days'][5]['staffing'] = 'day_relay'
        plans = solve(data)
        self.assertGreaterEqual(len(plans), 1)
        sat = sorted(plans[0]['schedule'][5], key=lambda s: s['start'])
        self.assertEqual(len(sat), 2)
        self.assertEqual(len({s['id'] for s in sat}), 2)
        # Seamless handoff: no overlap/hour inflation
        self.assertEqual(sat[0]['end'], sat[1]['start'])
        d5 = data['week_config']['days'][5]
        span_hours = (d5['shift_close'] - d5['shift_open']) / 2
        total_hours = sum((s['end'] - s['start'] - (s['rest_end'] - s['rest_start'])) / 2 for s in sat)
        self.assertEqual(total_hours, span_hours)
        for s in sat:
            self.assertLessEqual(s['end'] - s['start'], 13)
        self.assertEqual(plans[0]['days'][5]['staffing'], 'day_relay')

        # Conflict when only 1 staff is available on a day_relay day
        bad = BalanceDecimalStaggered().low()
        bad['week_config'].update(low=82, high=95)
        bad['week_config']['days'][5]['staffing'] = 'day_relay'
        for idx, member in enumerate(bad['staff']):
            if idx != 0:
                member['availability'][5] = 'off'
        with self.assertRaisesRegex(ValueError, '接力'):
            solve(bad)

    def test_curve_trough_breaks_eliminate_morning_redundancy(self):
        # Desensitized 25-slot curve (06:30..19:00, ticks 13..37, 19.0h):
        # 2 staff at 07:30-09:30, 12:00-12:30, 15:00-19:00; 1 staff trough at 09:30-12:00 & 12:30-15:00
        pattern25 = [1, 1, 2, 2, 2, 2, 1, 1, 1, 1, 1, 2, 1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 2, 2, 2]
        curve = [0.0] * 48
        for idx, val in enumerate(pattern25):
            curve[13 + idx] = float(val)
        days = [
            dict(
                mode='regular' if i < 5 else 'weekend',
                shift_open=13 if i < 5 else 14,
                shift_close=38 if i < 5 else 37,
                business_open=14 if i < 5 else 15,
                business_close=37 if i < 5 else 36,
                hours=19.0 if i < 5 else 11.5,
                cups=210 if i < 5 else 140,
                recommended_curve=curve if i < 5 else self._curve(14, 37),
                curve_source='leap',
            )
            for i in range(7)
        ]
        staff = [
            dict(id='0', name='M0', priority_weight=1, has_green_lead=True, is_store_manager=True, max_weekly_hours=50, min_weekly_hours=36, balance=0, availability=['available']*7),
            dict(id='1', name='F1', priority_weight=2, has_green_lead=True, is_deputy=True, max_weekly_hours=48, min_weekly_hours=28, balance=0, availability=['available']*7),
            dict(id='2', name='P1', priority_weight=3, has_green_lead=False, max_weekly_hours=32, min_weekly_hours=8, availability=['available']*7),
        ]
        for low, high in ((88, 92), (88, 100)):
            plans = solve(self._base_payload(staff, days, low=low, high=high))
            self.assertGreaterEqual(len(plans), 1)
            wed = plans[0]['days'][2]
            self.assertEqual(wed['curve_source'], 'leap')
            self.assertEqual(wed['heat'][19 - 13], 1, wed)
            self.assertEqual(wed['heat'][20 - 13], 1, wed)
            self.assertEqual(wed['redundant_slots'], 0, wed)
            self.assertEqual(plans[0]['passed'], 9, wed['issues'])


class MonthlyHoursCap(unittest.TestCase):
    def test_defaults_legacy_migration_and_validation(self):
        data = office()
        data['staff'][2]['is_student'] = True
        w, staff = context(data)
        self.assertEqual(staff[0]['monthlyMaxHours'], 180.0)
        self.assertEqual(staff[1]['monthlyMaxHours'], 180.0)
        self.assertEqual(staff[2]['monthlyMaxHours'], 140.0)
        self.assertEqual(staff[3]['monthlyMaxHours'], 180.0)
        self.assertTrue(all(m['mtdScheduledHours'] == 0.0 for m in staff))

        bad = copy.deepcopy(data)
        bad['staff'][0]['monthlyMaxHours'] = -5
        with self.assertRaisesRegex(ValueError, '月工时上限'):
            context(bad)

        bad_mtd = copy.deepcopy(data)
        bad_mtd['staff'][0]['mtdScheduledHours'] = 10.25
        with self.assertRaisesRegex(ValueError, '0.1h|小数'):
            context(bad_mtd)

        bad_role = copy.deepcopy(data)
        bad_role['staff'][0]['is_student'] = True
        with self.assertRaisesRegex(ValueError, '学生兼职'):
            context(bad_role)

    def test_month_end_cap_routes_hours_and_respects_decimal_precision(self):
        data = office()
        data['week'] = '2026-12-21'
        # Manager has 155h scheduled MTD (default cap 180h) -> at most 25h remaining this week
        data['staff'][0]['mtdScheduledHours'] = 155
        data['staff'][0]['min_weekly_hours'] = 42
        # Student partner C has 130h MTD (default cap 140h) -> at most 10h remaining
        data['staff'][3]['is_student'] = True
        data['staff'][3]['mtdScheduledHours'] = 130
        # Extra green lead backup so manager cap doesn't starve coverage
        data['staff'].append(dict(
            id='4', name='伙伴D', priority_weight=5, has_green_lead=True,
            max_weekly_hours=48, min_weekly_hours=0, availability=['available'] * 7,
        ))
        plans = solve(data)
        self.assertGreaterEqual(len(plans), 1)
        for p in plans:
            by_id = {r['id']: r for r in p['summary']}
            self.assertLessEqual(by_id['0']['same_month_hours'], 25.0)
            self.assertLessEqual(by_id['0']['projected_month_hours'], 180.0)
            self.assertLessEqual(by_id['3']['same_month_hours'], 10.0)
            self.assertLessEqual(by_id['3']['projected_month_hours'], 140.0)
            self.assertEqual(by_id['3']['monthly_max_hours'], 140.0)
            self.assertEqual(p['rules'][8], 7)

        # 0.1h precision: 155.4 + 24.5 = 179.9 <= 180.0 (25.0 would overflow to 180.4)
        dec_data = copy.deepcopy(data)
        dec_data['staff'][0]['mtdScheduledHours'] = 155.4
        dec_plans = solve(dec_data)
        for p in dec_plans:
            r0 = next(r for r in p['summary'] if r['id'] == '0')
            self.assertLessEqual(r0['same_month_hours'], 24.5)
            self.assertLessEqual(r0['projected_month_hours'], 180.0)

    def test_month_end_short_launch_three_person_handoff(self):
        data = office()
        data['week'] = '2026-12-28'
        data['staff'][0].update(mtdScheduledHours=166, min_weekly_hours=0)
        data['week_config']['days'][0].update(curve_source='leap', recommended_curve=[1]*48)
        data['week_config']['days'][3]['mode'] = 'monthly'
        w, staff = context(data)
        options = [row for _,row,_,_ in candidates(w, staff, 0) if len(row)==3
                   and any(s['id']=='0' and s['start']==13 and s['end']==22 for s in row)]
        self.assertTrue(options)
        heat, issues = check_day(w, {m['id']:m for m in staff}, 0, options[0])
        self.assertFalse(any(issues))
        self.assertTrue(all(heat))

    def test_cross_month_week_splits_december_and_january_accurately(self):
        data = office()
        data['week'] = '2026-12-28'  # Mon..Thu in Dec (4 days), Fri..Sun in Jan (3 days)
        # Manager has 158h in Dec -> only 22h left in Dec, but full 180h fresh in Jan
        data['staff'][0]['mtdScheduledHours'] = 158
        data['staff'][0]['min_weekly_hours'] = 0
        data['staff'][0]['max_weekly_hours'] = 50
        data['staff'].append(dict(
            id='4', name='伙伴D', priority_weight=5, has_green_lead=True,
            max_weekly_hours=48, min_weekly_hours=0, availability=['available'] * 7,
        ))
        plans = solve(data)
        self.assertGreaterEqual(len(plans), 1)
        p = plans[0]
        r0 = next(r for r in p['summary'] if r['id'] == '0')
        self.assertLessEqual(r0['same_month_hours'], 22.0)
        self.assertLessEqual(r0['projected_month_hours'], 180.0)
        self.assertLessEqual(r0['next_month_hours'], 180.0)
        self.assertEqual(p['rules'][8], 7)

        # Direct evaluate check: 20h in Dec + 21h in Jan => Dec=178<=180, Jan=21<=180 => PASS
        sched = [[] for _ in range(7)]
        sched[0] = [dict(id='0', start=14, end=34, rest_start=0, rest_end=0)]  # 10h Dec
        sched[1] = [dict(id='0', start=14, end=34, rest_start=0, rest_end=0)]  # 10h Dec
        sched[4] = [dict(id='0', start=14, end=34, rest_start=0, rest_end=0)]  # 10h Jan
        sched[5] = [dict(id='0', start=14, end=36, rest_start=0, rest_end=0)]  # 11h Jan
        ev = evaluate(dict(data, schedule=sched))
        r0_ev = next(r for r in ev['summary'] if r['id'] == '0')
        self.assertEqual(r0_ev['same_month_hours'], 20.0)
        self.assertEqual(r0_ev['next_month_hours'], 21.0)
        self.assertEqual(r0_ev['projected_month_hours'], 178.0)
        self.assertEqual(r0_ev['remaining_month_hours'], 2.0)
        self.assertEqual(r0_ev['monthly_level'], 'amber')
        self.assertEqual(ev['rules'][8], 7)

        # Same schedule on an all-December week => 158 + 41 = 199 > 180 => RED
        same_month = copy.deepcopy(data)
        same_month['week'] = '2026-12-14'
        ev_red = evaluate(dict(same_month, schedule=sched))
        r0_red = next(r for r in ev_red['summary'] if r['id'] == '0')
        self.assertEqual(r0_red['projected_month_hours'], 199.0)
        self.assertEqual(r0_red['monthly_level'], 'red')
        self.assertEqual(ev_red['rules'][8], 0)
        self.assertIn('超过上限', ev_red['days'][0]['issues'][8])

    def test_cross_month_reserves_relief_for_only_available_day(self):
        data = office()
        data['week'] = '2026-12-28'
        w = data['week_config']
        w.update(low=85, high=90, weekendRelayPolicy='relay', fulltimeBalancePolicy='balanced',
                 weekdayMinOffTime='16:00', weekdayMaxSecondArrival='08:00', monday_manager_launch=True)
        for i, d in enumerate(w['days']):
            d.update(hours=19, curve_source='leap', recommended_curve=[0]*13+[1]*2+[2]*4+[1]*5+[2]+[1]*5+[2]*8+[0]*10)
            if i >= 5:
                d.update(mode='holiday', hours=14, business_open=15, business_close=36,
                         shift_open=14, shift_close=37, recommended_curve=[0]*14+[1]*18+[2]*5+[0]*11)
        w['days'][3]['mode'] = 'monthly'
        w['days'][4]['mode'] = 'closed'
        lead, a, temp, b = data['staff']
        lead.update(monthlyMaxHours=190, mtdScheduledHours=175.5, min_weekly_hours=0, balance=-9, trailing_work_days=1)
        for m in (a,b):
            m.update(max_weekly_hours=30, min_weekly_hours=20, has_green_lead=True,
                     priority_weight=2, availability=['available']*7)
        a['availability'][5:] = ['off']*2
        temp.update(max_weekly_hours=8, min_weekly_hours=6, availability=['off','available']+['off']*5)
        plans = solve(data)
        self.assertEqual(len(plans), 3)
        for p in plans:
            self.assertEqual(p['passed'], 9)
            self.assertFalse(p['schedule'][4])
            self.assertIn('2', [s['id'] for s in p['schedule'][1]])
            self.assertFalse(any(s['id']=='0' for day in p['schedule'][1:3] for s in day))
            manager = next(m for m in p['summary'] if m['id']=='0')
            self.assertEqual(manager['projected_month_hours'], 190)
            self.assertEqual(manager['same_month_hours'], 14.5)
            self.assertGreater(manager['next_month_hours'], 0)

    def test_insufficient_monthly_budget_raises_specific_conflict(self):
        data = office()
        data['week'] = '2026-12-14'
        for m in data['staff']:
            m['mtdScheduledHours'] = 178  # only 2h left each -> 8h total << store floor
        with self.assertRaisesRegex(ValueError, 'R9 月工时上限.*店长.*剩余额度'):
            solve(data)

        # Manager alone exhausted blocks Monday launch with explicit message
        launch_bad = office()
        launch_bad['week'] = '2026-12-14'
        launch_bad['staff'][0]['mtdScheduledHours'] = 179
        with self.assertRaisesRegex(ValueError, 'R9 月工时上限冲突.*店长.*1.0h'):
            solve(launch_bad)

    def test_cross_month_unsolvable_reports_r9_same_and_next_month_limits(self):
        data = office()
        data['week'] = '2026-12-28'  # Mon..Thu in Dec, Fri..Sun in Jan
        w = data['week_config']
        w['days'][3]['mode'] = 'monthly'
        w['days'][4]['mode'] = 'closed'
        for m in data['staff']:
            m.update(monthlyMaxHours=30, mtdScheduledHours=10, max_weekly_hours=40, min_weekly_hours=0)
        # Total quota clears pre-check, but removing all staff on Wed leaves an unsolvable gap in solve().
        for m in data['staff']:
            m['availability'][2] = 'off'
        with self.assertRaisesRegex(ValueError, r'R9 月工时上限冲突.*周三.*本月剩余额度 20\.0h.*次月可用额度 30\.0h'):
            solve(data)

    def test_validate_cli_reports_r9_violation(self):
        data = office()
        data['week'] = '2026-12-14'
        data['staff'][0]['mtdScheduledHours'] = 175
        sched = [[dict(id='0', start=14, end=34, rest_start=0, rest_end=0)] for _ in range(1)] + [[] for _ in range(6)]
        raw = subprocess.check_output(
            [sys.executable, '-B', str(ROOT / 'engine/schedule_solver.py'), '--validate'],
            input=json.dumps(dict(data, schedule=sched)).encode(),
        )
        plan = json.loads(raw)['plans'][0]
        self.assertIn('185.0h', plan['days'][0]['issues'][8])
        self.assertLess(plan['rules'][8], 7)
        self.assertLess(plan['passed'], 9)
        self.assertEqual(plan['summary'][0]['monthly_level'], 'red')


if __name__ == '__main__':
    unittest.main()
