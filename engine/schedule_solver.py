"""Offline weekly roster search. Times are absolute half-hour ticks since midnight."""
import json
import sys
from itertools import product
from heapq import nsmallest
from datetime import date, timedelta
from decimal import Decimal, InvalidOperation

TITLES = ('权重均衡最优', '甜蜜区控工时', '接力防疲劳')
MAX_CONSECUTIVE_WORK_DAYS = 6
DEFAULT_MONTHLY_MAX_HOURS = 180
STUDENT_MONTHLY_MAX_HOURS = 140
RULE_COUNT = 9
SUNDAY_WARNING = '周日满6·将卡死下周一上新'
LIGHT = ('weekend', 'holiday')
COUNTS = ('inventory', 'monthly')
MODES = ('regular', 'closed') + COUNTS + LIGHT
FLOORS = {'16:00': 32, '15:00': 30, 'none': 0}
ARRIVALS = {'07:30': 15, '08:00': 16, '08:30': 17, 'none': None}
PEAK_END = 19  # 09:30, exclusive
MAX_CONTINUOUS = 13  # 6.5 hours at half-hour resolution
BALANCE_POLICIES = ('balanced', 'catchup_first', 'share_parttime')
RELAY_POLICIES = ('relay', 'full_day', 'auto')
COVERAGE_STRATEGIES = ('curve_adaptive', 'manual_override')
DAY_STAFFING = ('auto', 'solo', 'day_relay')


def uses_curve(w, day):
    d = w['days'][day]
    return (
        w.get('coverageStrategy', 'curve_adaptive') == 'curve_adaptive'
        and d.get('staffing', 'auto') == 'auto'
        and d.get('curve_source') == 'leap'
        and isinstance(d.get('recommended_curve'), list)
        and len(d['recommended_curve']) == 48
        and any(d['recommended_curve'][t] > 0 for t in range(d['shift_open'], d['shift_close']))
    )


def _curve_peak_windows(curve, a, b, threshold):
    windows = []
    start = None
    for t in range(a, b):
        if curve[t] >= threshold:
            if start is None:
                start = t
        elif start is not None:
            windows.append((start, t))
            start = None
    if start is not None:
        windows.append((start, b))
    return windows


def _curve_trough_windows(curve, a, b, threshold=1.5):
    windows = []
    start = None
    for t in range(a, b):
        if curve[t] < threshold:
            if start is None:
                start = t
        elif start is not None:
            windows.append((start, t))
            start = None
    if start is not None:
        windows.append((start, b))
    return windows


def _valid_support_shift(x, y, a, b):
    x = max(a, x)
    y = min(b, y)
    if y - x < 4:
        # Expand minimally to 2h minimum shift inside [a, b]
        need = 4 - (y - x)
        x = max(a, x - need // 2)
        y = min(b, x + 4)
        if y - x < 4:
            x = max(a, b - 4)
            y = b
    if y - x > MAX_CONTINUOUS:
        y = x + MAX_CONTINUOUS
    return (x, y, 0, 0)


def _curve_shapes(a, b, mode, curve):
    """Generate curve-driven multi-staff shapes adapted to arbitrary peak patterns."""
    span = b - a
    inventory = mode in COUNTS
    tail = b if inventory else b - 4
    mid = (a + b + 1) // 2
    peak = max((curve[t] for t in range(a, b)), default=1.0)
    shapes = []

    if span <= 25 and peak < 1.5 and not inventory:
        shapes.append([(a, b, 0, 0)])
    if 8 <= span <= 2 * MAX_CONTINUOUS:
        # Exact 2-person seamless relay
        for split in range(max(a + 4, b - MAX_CONTINUOUS), min(b - 4, a + MAX_CONTINUOUS) + 1):
            shapes.append([(a, split, 0, 0), (split, b, 0, 0)])
    if 12 <= span <= 25:
        # Two staggered overlapping full/near-full shifts with compliant breaks
        for second in sorted({a, min(b - 5, a + 2), min(b - 5, a + 4)}):
            for r1 in (4, 5):
                u1 = min(b - r1 - 5, max(a + 5, mid - r1))
                if u1 - a >= 5 and b - (u1 + r1) >= 5:
                    shapes.append([(a, b, u1, u1 + r1), (second, tail, 0, 0)])
                    u2 = u1 + r1
                    if tail - (u2 + r1) >= 5 and u2 - second >= 5:
                        shapes.append([(a, b, u1, u1 + r1), (second, tail, u2, u2 + r1)])
        if inventory:
            shapes.append([(a, b, max(a + 5, mid - 5), min(b - 5, mid)),
                           (a, mid, 0, 0), (mid, b, 0, 0)])

        # Trough-aligned staggered 2-person shapes so breaks land inside 1-person curve troughs
        troughs = _curve_trough_windows(curve, a, b, 1.5)
        w2_local = _curve_peak_windows(curve, a, b, 1.5)
        interior_troughs = [(t0, t1) for t0, t1 in troughs if t0 > a and t1 < b]
        breaks_set = set()
        for t0, t1 in interior_troughs:
            for r in (3, 4, 5):
                cand1 = (t0, t0 + r)
                if a < cand1[0] < cand1[1] < b:
                    breaks_set.add(cand1)
                start2 = max(t0, t1 - r)
                cand2 = (start2, start2 + r)
                if a < cand2[0] < cand2[1] < b:
                    breaks_set.add(cand2)
                if t1 - t0 > r:
                    cand3 = (t0 + 1, t0 + 1 + r)
                    if a < cand3[0] < cand3[1] < b:
                        breaks_set.add(cand3)
        breaks = sorted(breaks_set)
        s2_cands = sorted(
            {a, min(b - 4, a + 2), min(b - 4, a + 3), min(b - 4, a + 4)}
            | ({w2_local[0][0]} if w2_local and a <= w2_local[0][0] <= b - 4 else set())
        )
        e_cands = sorted(
            {b, max(a + 10, b - 1), max(a + 10, b - 2), max(a + 10, b - 4)}
            | ({max(a + 10, min(b, w2_local[-1][1]))} if w2_local else set())
        )
        if inventory:
            e_cands = [b]
        for e1 in e_cands:
            e2_list = [b] if e1 < b else e_cands
            for s2 in s2_cands:
                for e2 in e2_list:
                    for u1, v1 in breaks:
                        if not (4 <= u1 - a <= MAX_CONTINUOUS and 4 <= e1 - v1 <= MAX_CONTINUOUS):
                            continue
                        if e2 - s2 <= MAX_CONTINUOUS and e2 - s2 >= 4:
                            shapes.append([(a, e1, u1, v1), (s2, e2, 0, 0)])
                        for u2, v2 in breaks:
                            if not (v1 <= u2 or v2 <= u1):
                                continue
                            if 4 <= u2 - s2 <= MAX_CONTINUOUS and 4 <= e2 - v2 <= MAX_CONTINUOUS:
                                shapes.append([(a, e1, u1, v1), (s2, e2, u2, v2)])

    # Add peak-support shifts aligned directly to actual LEAP curve peaks
    base_pairs = []
    if 8 <= span <= 2 * MAX_CONTINUOUS:
        split_candidates = sorted({mid, max(a + 4, min(b - 4, b - MAX_CONTINUOUS)), max(a + 4, min(b - 4, a + MAX_CONTINUOUS))})
        for sp in split_candidates:
            if sp - a <= MAX_CONTINUOUS and b - sp <= MAX_CONTINUOUS:
                base_pairs.append([(a, sp, 0, 0), (sp, b, 0, 0)])
                if inventory and sp < b - 4:
                    base_pairs.append([(a, sp, 0, 0), (max(a, b - 4), b, 0, 0)])
    if span <= 25:
        u1 = max(a + 5, min(b - 10, mid - 2))
        if u1 - a >= 5 and b - (u1 + 5) >= 5:
            base_pairs.append([(a, b, u1, u1 + 5)])
    if not base_pairs:
        base_pairs.append([(a, mid, 0, 0), (mid, b, 0, 0)])

    w2 = _curve_peak_windows(curve, a, b, 1.5)
    w3 = _curve_peak_windows(curve, a, b, 2.5)
    w4 = _curve_peak_windows(curve, a, b, 3.5)

    for base in base_pairs:
        shapes.append(base)
        # Merge two-level peaks into 1 support shift per window (up to 3 windows)
        if w2:
            merged_w2 = [_valid_support_shift(x, y, a, b) for x, y in w2[:3]]
            shapes.append(base + merged_w2)
            # Also allow one single continuous support covering combined midday/morning window if <=6.5h
            if len(w2) >= 2 and w2[-1][1] - w2[0][0] <= MAX_CONTINUOUS:
                shapes.append(base + [_valid_support_shift(w2[0][0], w2[-1][1], a, b)])
            if len(w2) == 1:
                shapes.append(base + [merged_w2[0]])
        if w3:
            merged_w3 = [_valid_support_shift(x, y, a, b) for x, y in w3[:2]]
            # Base (1–2 people) + level-2 support + level-3 support -> reaches 3+ concurrent staff
            if w2:
                all_w2 = [_valid_support_shift(x, y, a, b) for x, y in w2[:2]]
                shapes.append(base + [all_w2[0]] + [merged_w3[0]])
                if len(merged_w3) >= 2 and merged_w3[1] != merged_w3[0]:
                    shapes.append(base + merged_w3)
                    # Dual-peak mall pattern: two staggered break-compliant leads + morning/evening half-day relays
                    if len(base) == 2 and span <= 25:
                        w2a = max(a, w2[0][0])
                        w2b = min(b, w2[-1][1])
                        r = 4
                        u1 = max(a + 5, min(b - 13, w3[0][1]))
                        u2 = max(w2a + 5, min(w2b - 5 - r, u1 + r))
                        if (u1 - a <= MAX_CONTINUOUS and b - (u1 + r) <= MAX_CONTINUOUS
                                and u2 - w2a <= MAX_CONTINUOUS and w2b - (u2 + r) <= MAX_CONTINUOUS
                                and u1 + r <= u2):
                            shapes.append([
                                (a, b, u1, u1 + r),
                                (w2a, w2b, u2, u2 + r),
                                (a, mid, 0, 0),
                                (mid, b, 0, 0),
                            ])
                    if len(base) == 2:
                        s_a, s_b = merged_w3[0], merged_w3[1]
                        shapes.append(base + [s_a, s_b])
            else:
                shapes.append(base + merged_w3)
        if w4 and len(base) == 2:
            # High-volume 4-person peak: base 2 + 2 helpers covering peak window
            s4 = _valid_support_shift(w4[0][0], w4[0][1], a, b)
            shapes.append(base + [s4, s4])
    return shapes


def weekday_window(w, day):
    return day < 5 and w['days'][day]['mode'] in ('regular', *COUNTS)


def weekday_floor(w, day):
    return FLOORS[w['weekdayMinOffTime']] if weekday_window(w, day) else 0


def policy_anchor(policy, theory, balance):
    if policy == 'catchup_first':
        return theory + min(10, max(0, -balance)) - min(6, max(0, balance-25))
    if policy == 'share_parttime':
        return theory - (4 if balance >= -20 else 0) + min(8, max(0, -balance-20)) - min(4, max(0, balance-25))
    return theory + (min(4, max(0, -balance/5)) if balance >= -20 else min(10, -balance-14)) - min(8, max(0, balance-25))


def clock(t):
    return '%02d:%02d' % (t // 2, (t % 2) * 30)


def available(member, day, start, end):
    state = member['availability'][day]
    return (state == 'available' or (state == 'no_morning' and start >= 26)
            or (state == 'no_afternoon' and end <= 26))


def duration(s):
    return s['end'] - s['start'] - (s['rest_end'] - s['rest_start'])


def on(s, t):
    return s['start'] <= t < s['end'] and not s['rest_start'] <= t < s['rest_end']


def normalize(day, week):
    """Preserve unscaled inputs. Only old v0.2.0 callers need a global fallback."""
    d = day.copy()
    a = d.get('shift_open', week.get('open', 13))
    b = d.get('shift_close', week.get('close', 38))
    start, end = d.get('business_open', a), d.get('business_close', b)
    if not all(type(t) is int for t in (a, b, start, end)) or not 0 <= a <= start < end <= b <= 48:
        raise ValueError('请检查每日营业时间和排班窗口')
    if d['mode'] not in MODES or not 0 <= d['hours'] <= 1000 or not 0 <= d['cups'] <= 1000000:
        raise ValueError('请检查推荐工时、杯量与模式')
    staffing = d.get('staffing', 'auto')
    if staffing not in DAY_STAFFING:
        raise ValueError('单日排班方式须为 auto、solo 或 day_relay')
    raw_curve = d.get('recommended_curve')
    clean_curve = None
    curve_source = 'fallback'
    if raw_curve is not None:
        if not isinstance(raw_curve, list) or len(raw_curve) != 48:
            raise ValueError('推荐人数曲线须为 48 个半小时槽位')
        clean_curve = []
        for val in raw_curve:
            if isinstance(val, bool) or not isinstance(val, (int, float)) or not (0 <= val <= 24):
                raise ValueError('推荐人数曲线数值须在 0–24 之间')
            clean_curve.append(round(float(val), 2))
        if d['mode'] != 'closed' and any(clean_curve[t] > 0 for t in range(a, b)):
            curve_source = 'leap'
    d.update(
        shift_open=a, shift_close=b, business_open=start, business_close=end,
        raw_hours=d['hours'], staffing=staffing,
        recommended_curve=clean_curve, curve_source=curve_source,
    )
    if d['mode'] == 'closed':
        d.update(hours=0, cups=0)
    else:
        if d['mode'] == 'holiday' and not d.get('official'):
            factor = d.get('factor', .65)
            if not 0 < factor <= 1:
                raise ValueError('节假系数须大于 0 且不超过 1')
            d.update(hours=int(d['hours']*factor*100+.500000001)/100, cups=int(d['cups']*factor+.5))
        if d['hours'] <= 0:
            raise ValueError('营业日推荐工时须大于 0')
    return d


def deciticks(value):
    """Rolling balances are exact integer tenths; roster time stays half-hour ticks."""
    try:
        n = Decimal(str(value))*10
    except (InvalidOperation, ValueError):
        raise ValueError('结余须为0.1h精度')
    if not n.is_finite() or n != n.to_integral_value() or not -2000 <= n <= 2000:
        raise ValueError('结余须为 -200～+200h，最多一位小数')
    return int(n)


def nonneg_deciticks(value, label, max_hours=744):
    if isinstance(value, bool):
        raise ValueError(f'{label}须为数字')
    try:
        n = Decimal(str(value)) * 10
    except (InvalidOperation, ValueError):
        raise ValueError(f'{label}须为0.1h精度')
    if not n.is_finite() or n != n.to_integral_value() or not 0 <= n <= max_hours * 10:
        raise ValueError(f'{label}须为 0～{max_hours}h，最多一位小数')
    return int(n)


def _parse_week_months(data, w):
    raw_week = data.get('week') or w.get('start_date') or w.get('week')
    if raw_week is None or str(raw_week).strip() == '':
        return None, list(range(7)), []
    try:
        start = date.fromisoformat(str(raw_week).strip())
    except ValueError:
        raise ValueError('目标周日期格式须为 YYYY-MM-DD')
    day_dates = [(start + timedelta(days=i)).isoformat() for i in range(7)]
    first_month = day_dates[0][:7]
    same_month_days = [i for i in range(7) if day_dates[i][:7] == first_month]
    next_month_days = [i for i in range(7) if day_dates[i][:7] != first_month]
    return day_dates, same_month_days, next_month_days


def is_staggered(d):
    # The low/medium office profile uses the actual baseline labor efficiency.
    # Missing/zero forecast never guesses low demand.
    return d['mode']=='regular' and d['hours']>0 and 0<d['cups']<=15*d['hours']


def context(data):
    w = data['week_config']
    members = data['staff']
    legacy = not any('is_store_manager' in m for m in members)
    manager = next((m for m in members if m.get('is_store_manager')), None)
    if legacy:
        manager = next((m for m in members if m['priority_weight']==1 or m['name']=='店长'), None)
    staff = sorted([dict(m, is_store_manager=m is manager, trailing_work_days=m.get('trailing_work_days',0))
                    for m in members], key=lambda p: p['priority_weight'])
    if any(type(m['trailing_work_days']) is not int or not 0 <= m['trailing_work_days'] <= 6 for m in staff):
        raise ValueError('上周连班须为 0–6 天的整数')
    if not 1 <= len(staff) <= 24 or len({s['id'] for s in staff}) != len(staff):
        raise ValueError('请配置 1–24 名不同的伙伴')
    if any(len(s['availability']) != 7 or not s['name'].strip() or
           not 0 <= s['min_weekly_hours'] <= s['max_weekly_hours'] <= 168 or
           not isinstance(s['priority_weight'], int) or s['priority_weight'] < 1 for s in staff):
        raise ValueError('请检查姓名、权重、周目标、上限和供班矩阵')
    if len(w['days']) != 7:
        raise ValueError('请填写七天基线')
    w = dict({'low': 88, 'high': 92, 'monday_manager_launch': True,
              'coverageStrategy': 'curve_adaptive',
              'weekdayMaxSecondArrival': '08:00', 'weekdayMinOffTime': '16:00',
              'fulltimeBalancePolicy': 'balanced', 'weekendRelayPolicy': 'relay'}, **w)
    if w['coverageStrategy'] not in COVERAGE_STRATEGIES:
        raise ValueError('覆盖策略须为 curve_adaptive 或 manual_override')
    if w['weekdayMaxSecondArrival'] not in ARRIVALS:
        raise ValueError('工作日到位上限须为 07:30、08:00、08:30 或不限')
    if w['weekdayMinOffTime'] not in FLOORS or w['fulltimeBalancePolicy'] not in BALANCE_POLICIES or w['weekendRelayPolicy'] not in RELAY_POLICIES:
        raise ValueError('无效排班策略')
    w['days'] = [normalize(d, w) for d in w['days']]
    if not 0 < w['low'] <= w['high'] <= 200:
        raise ValueError('请检查目标区间')
    theory = w.setdefault('theory_hours', 8*sum(d['mode'] != 'closed' for d in w['days'][:5]))
    if not 0 <= theory <= 168 or theory*2 % 1:
        raise ValueError('理论工时须为半小时倍数')
    day_dates, same_month_days, next_month_days = _parse_week_months(data, w)
    w['day_dates'] = day_dates
    w['same_month_days'] = same_month_days
    w['next_month_days'] = next_month_days
    w['same_month_set'] = set(same_month_days)
    for m in staff:
        m['is_student'] = bool(m.get('is_student', False))
        m['full_time'] = m['is_store_manager'] or m.get('is_deputy', False)
        if m['is_student'] and m['full_time']:
            raise ValueError('学生兼职不能同时设为店长或副店长')
        default_monthly = STUDENT_MONTHLY_MAX_HOURS if m['is_student'] else DEFAULT_MONTHLY_MAX_HOURS
        raw_max = m.get('monthlyMaxHours')
        m['monthly_max10'] = nonneg_deciticks(default_monthly if raw_max is None else raw_max, '月工时上限', 744)
        m['monthlyMaxHours'] = m['monthly_max10'] / 10
        raw_mtd = m.get('mtdScheduledHours')
        m['mtd10'] = nonneg_deciticks(0 if raw_mtd is None else raw_mtd, '当月已排工时', 744)
        m['mtdScheduledHours'] = m['mtd10'] / 10
        rem_same10 = m['monthly_max10'] - m['mtd10']
        m['same_month_cap_ticks'] = max(0, rem_same10 // 5)
        m['next_month_cap_ticks'] = m['monthly_max10'] // 5
        month_week_cap = (m['same_month_cap_ticks'] + (m['next_month_cap_ticks'] if next_month_days else 0)) / 2
        m['raw_min_weekly_hours'] = m['min_weekly_hours']
        m['raw_max_weekly_hours'] = m['max_weekly_hours']
        m['min_weekly_hours'] = min(m['min_weekly_hours'], m['max_weekly_hours'], month_week_cap)
        if not m['full_time']:
            continue
        m['balance10'] = deciticks(m.get('balance',0))
        balance = m['balance'] = m['balance10']/10
        cap = max(0, min(m['max_weekly_hours'], (int(theory*10)+400-m['balance10'])/10))
        m['max_weekly_hours'] = cap
        policy = w['fulltimeBalancePolicy']
        min_target = max(0, theory-4) if policy == 'share_parttime' else theory
        m['anchor'] = max(0, min(cap, policy_anchor(policy, theory, balance), month_week_cap))
        if balance > 25:
            min_target = min(min_target, m['anchor'])  # allow positive-balance correction
        m['min_weekly_hours'] = min(m['min_weekly_hours'], min_target, cap, month_week_cap)
    return w, staff


def closing_role(m, mode):
    return m['is_store_manager'] if mode == 'monthly' else m['full_time']


def count_conflict(w, staff):
    for i, d in enumerate(w['days']):
        mode = d['mode']
        if mode in COUNTS and not any(closing_role(m, mode) and m['availability'][i]
                                      not in ('off', 'no_afternoon') for m in staff):
            return '周'+'一二三四五六日'[i]+('月盘须店长' if mode=='monthly' else '周盘须全职')+'闭店，请调整不可供班或盘点日'
    return ''


def relay_conflict(w, staff):
    for i, d in enumerate(w['days']):
        if d['mode'] == 'closed':
            continue
        label = '周' + '一二三四五六日'[i]
        a, b = d['shift_open'], d['shift_close']
        if d['staffing'] == 'solo':
            if d['mode'] in COUNTS:
                return label + ' 为盘点双闭日，不能设为「单人全天」'
            if b - a > 25:
                return label + ' 营业跨度超过 12.5h，不能设为「单人全天」'
        elif d['staffing'] == 'day_relay':
            if b - a < 8:
                return label + ' 营业跨度不足 4h，不适合设为「单日双人接力」'
            usable = [m for m in staff if m['availability'][i] != 'off'
                      and not (i == 0 and m['trailing_work_days'] == 6)]
            if len(usable) < 2:
                return label + ' 已设为「单日双人接力」，但可供班人员不足 2 人，请调整供班或改回自动'
            openers = [m for m in usable if m['has_green_lead'] and m['availability'][i] != 'no_morning']
            closers = [m for m in usable if m['has_green_lead'] and m['availability'][i] != 'no_afternoon'
                       and (d['mode'] not in COUNTS or closing_role(m, d['mode']))]
            if not openers or not closers or (len(openers) == 1 and len(closers) == 1 and openers[0]['id'] == closers[0]['id']):
                return label + ' 已设为「单日双人接力」，但缺少满足早晚绿值要求的 2 名不同伙伴，请调整供班或改回自动'
    return ''


def launch_conflict(w, staff):
    if not w['monday_manager_launch'] or w['days'][0]['mode'] == 'closed':
        return ''
    manager = next((m for m in staff if m['is_store_manager']), None)
    if not manager:
        return 'R8 周一上新须指定一名店长，请选择店长或关闭本周上新要求'
    if manager['trailing_work_days'] == 6:
        reason = '店长上周已连班 6 天，本周一受 R7 约束强制必休'
    elif manager['availability'][0] in ('off','no_morning'):
        reason = '店长周一为休或早禁'
    elif not manager['has_green_lead']:
        reason = '店长缺少开早绿值资格'
    else:
        return ''
    return reason+'，与 R8 周一上新开档冲突；请关闭本周上新要求或核对上周连班、供班与绿值'


def _member_day_cap_hours(m, i, d):
    if d['mode'] == 'closed':
        return 0.0
    if i == 0 and m['trailing_work_days'] == 6:
        return 0.0
    state = m['availability'][i]
    if state == 'off':
        return 0.0
    a, b = d['shift_open'], d['shift_close']
    if state == 'no_morning':
        a = max(a, 26)
    if state == 'no_afternoon':
        b = min(b, 26)
    return min(25, b - a) / 2 if b > a else 0.0


def monthly_cap_conflict(w, staff):
    same_days = w['same_month_days']
    same_set = w['same_month_set']
    if 0 in same_set and w['monday_manager_launch'] and w['days'][0]['mode'] != 'closed':
        manager = next((m for m in staff if m['is_store_manager']), None)
        if manager and manager['same_month_cap_ticks'] < 4:
            rem = max(0.0, (manager['monthly_max10'] - manager['mtd10']) / 10)
            return (
                f"R9 月工时上限冲突：{manager['name']}本月剩余额度仅 {rem:.1f}h"
                f"（上限 {manager['monthlyMaxHours']:.1f}h），不足以承接周一上新开档，"
                f"请关闭本周上新或调整排班"
            )
    for i in same_days:
        d = w['days'][i]
        mode = d['mode']
        if mode in COUNTS:
            candidates_role = [
                m for m in staff
                if closing_role(m, mode) and m['availability'][i] not in ('off', 'no_afternoon')
                and not (i == 0 and m['trailing_work_days'] == 6)
            ]
            if candidates_role and not any(m['same_month_cap_ticks'] >= 4 for m in candidates_role):
                detail = '；'.join(
                    f"{m['name']}本月剩余额度仅 {max(0.0, (m['monthly_max10']-m['mtd10'])/10):.1f}h"
                    f"（上限 {m['monthlyMaxHours']:.1f}h）"
                    for m in candidates_role
                )
                return (
                    f"R9 月工时上限冲突：周{'一二三四五六日'[i]}"
                    f"{'月盘须店长' if mode == 'monthly' else '周盘须全职'}闭店，但 {detail}"
                )
    open_same = [i for i in same_days if w['days'][i]['mode'] != 'closed']
    if not open_same:
        return ''
    min_store_same = sum(
        ((w['days'][i]['shift_close'] - w['days'][i]['shift_open']) / 2)
        + (2.0 if w['days'][i]['mode'] in COUNTS else 0.0)
        for i in open_same
    )
    eff_total = 0.0
    constrained = []
    for m in staff:
        avail_same = min(
            m['max_weekly_hours'],
            sum(_member_day_cap_hours(m, i, w['days'][i]) for i in open_same),
        )
        rem_same = m['same_month_cap_ticks'] / 2
        eff_total += min(avail_same, rem_same)
        if rem_same < avail_same:
            constrained.append((rem_same, avail_same, m))
    if eff_total + 1e-9 < min_store_same and constrained:
        constrained.sort(key=lambda item: item[0])
        shortfall = round(min_store_same - eff_total, 1)
        details = '；'.join(
            f"{m['name']}本月剩余额度不足（余 {max(0.0, (m['monthly_max10']-m['mtd10'])/10):.1f}h"
            f" / 上限 {m['monthlyMaxHours']:.1f}h，少 {round(avail - rem, 1):.1f}h）"
            for rem, avail, m in constrained
        )
        return (
            f"R9 月工时上限导致当月剩余总可用额度 {eff_total:.1f}h 不足营业底线 "
            f"{min_store_same:.1f}h（缺口 {shortfall:.1f}h）：{details}。"
            f"请增配伙伴、核对当月已排工时或调整营业安排"
        )
    return ''


def ledger(w, staff):
    active = [(i, d) for i, d in enumerate(w['days']) if d['mode'] != 'closed']
    report = dict(open_days=len(active), closed_days=7-len(active),
                  deducted_hours=round(sum(d['raw_hours'] for d in w['days'] if d['mode'] == 'closed'), 2),
                  full_time_reference=w['theory_hours'])
    notes = []
    has_cross = bool(w['next_month_days'])
    for m in staff:
        possible = []
        for i, d in active:
            state = m['availability'][i]
            if state == 'off':
                continue
            a, b = d['shift_open'], d['shift_close']
            if state == 'no_morning':
                a = max(a, 26)
            if state == 'no_afternoon':
                b = min(b, 26)
            if b > a:
                possible.append(min(25, b-a)/2)
        cap = min(sum(possible), m['max_weekly_hours'])
        if cap < m['min_weekly_hours']:
            notes.append('%s 可供 %d 天，最多 %.1fh，低于目标 %.1fh，请核对休假与闭店安排' %
                         (m['name'], len(possible), cap, m['min_weekly_hours']))
        month_cap_h = (m['same_month_cap_ticks'] + (m['next_month_cap_ticks'] if has_cross else 0)) / 2
        if month_cap_h < m['raw_min_weekly_hours'] or (not has_cross and m['same_month_cap_ticks'] / 2 < m['raw_min_weekly_hours']):
            rem_h = max(0.0, (m['monthly_max10'] - m['mtd10']) / 10)
            notes.append('%s 本月剩余额度 %.1fh（上限 %.1fh），已按月上限收紧排班' %
                         (m['name'], rem_h, m['monthlyMaxHours']))
    return report, notes


def check_day(w, roster, day, shifts):
    d = w['days'][day]
    a, b, mode = d['shift_open'], d['shift_close'], d['mode']
    problems = [''] * RULE_COUNT
    if mode == 'closed':
        return [], problems
    label = '周' + '一二三四五六日'[day]
    multi = len(shifts) >= 2
    curve_mode = uses_curve(w, day)
    staffing = d.get('staffing', 'auto')
    guarded = multi and staffing == 'auto' and not curve_mode and weekday_window(w, day)
    seen = set()
    for s in shifts:
        m = roster[s['id']]
        x, y, u, v = (s[k] for k in ('start', 'end', 'rest_start', 'rest_end'))
        if (m['id'] in seen or not all(type(t) is int for t in (x, y, u, v))
                or not a <= x < y <= b or not (u == v == 0 or x < u < v < y)):
            raise ValueError('班次须在营业时间内，中休须在班内，每人每天限一班')
        seen.add(m['id'])
        longest = max(u-x, y-v) if v else y-x
        if multi and longest > MAX_CONTINUOUS:
            problems[2] += '%s %s 连续工作 %.1fh 超过 6.5h，请调整中休 ' % (label, m['name'], longest/2)
        min_seg = 4 if curve_mode else 5
        if v - u > 5:
            problems[2] += '%s 中休 %.1fh 超过 2.5h ' % (m['name'], (v-u)/2)
        elif v-u >= 3 and min(u-x, y-v) < min_seg:
            problems[2] += '%s 中休前后连续工作段均须≥%.1fh ' % (m['name'], min_seg / 2)
        elif 0 < v-u < 3:
            problems[2] += '%s 中休不足 1.5h ' % m['name']
        if y-x > 25:
            problems[2] += '%s 单班跨度超过 12.5h ' % m['name']
        if not available(m, day, x, y):
            problems[4] += m['name'] + ' 与不可供班冲突 '
    for i, t in enumerate((a, b-1)):
        if not any(on(s, t) and roster[s['id']]['has_green_lead'] for s in shifts):
            problems[i] = clock(a if i == 0 else b) + (' 开档缺绿值' if i == 0 else ' 闭档缺绿值')
    if mode in COUNTS and not any(on(s,b-1) and closing_role(roster[s['id']],mode) for s in shifts):
        problems[1] += ' 月盘须店长闭店' if mode == 'monthly' else ' 周盘须全职闭店'
    heat = [sum(on(s, t) for s in shifts) for t in range(a, b)]
    if staffing == 'day_relay' and len(shifts) != 2:
        problems[3] = (problems[3] + ' ' if problems[3] else '') + label + ' 单日双人接力须由 2 人分担'
    elif staffing == 'solo' and len(shifts) != 1:
        problems[3] = (problems[3] + ' ' if problems[3] else '') + label + ' 单人全天须由 1 人值守'
    second = sorted(s['start'] for s in shifts)[1] if guarded else a
    for t, n in enumerate(heat, a):
        if n == 0:
            problems[3] = clock(t) + ' 无人在岗'
            break
        if staffing == 'auto' and not curve_mode:
            # The old relative morning check must not silently override a later
            # configured arrival. Once staffed, keep the original busy-day peak.
            peak = max(second,a+3) <= t < a+7 or (b-8 <= t < b-4 and not 30 <= t < 34)
            if mode not in LIGHT and not is_staggered(d) and peak and t < b-4 and n < 2:
                problems[3] = problems[3] or clock(t) + ' 高峰不足两人'
        if t >= b-4:
            if mode in COUNTS and n < 2:
                problems[3] = problems[3] or clock(t) + ' 盘点须双闭'
            if mode == 'regular' and staffing == 'auto' and not curve_mode and not is_staggered(d) and n > 1:
                problems[3] = problems[3] or clock(t) + ' 常规尾段多人空转'
    if guarded:
        limit = ARRIVALS[w['weekdayMaxSecondArrival']]
        details = []
        if limit is not None and second > limit:
            details.append(f'第二人 {clock(second)} 到岗，晚于 {clock(limit)} 上限')
        if any(0 < s['rest_start'] < PEAK_END for s in shifts):
            details.append('早峰中休不得早于 09:30')
        # With a later cutoff, protect the peak as soon as the second worker
        # arrives. "none" removes the deadline, not the no-break guard.
        start = min(second, limit) if limit is not None else second
        gap = next((t for t in range(max(a, start), min(b, PEAK_END)) if heat[t-a] < 2), None)
        if gap is not None:
            details.append(clock(gap)+' 早峰不足两人')
        floor = weekday_floor(w, day)
        if any(s['end'] < min(b, floor) for s in shifts):
            details.append('工作日首位离岗须≥'+clock(floor))
        if details:
            problems[3] = label+' '+'；'.join(details + ([problems[3]] if problems[3] else []))
    return heat, problems


def evaluate(data):
    w, staff = context(data)
    roster = {m['id']: m for m in staff}
    rows, totals, counts = [], dict.fromkeys(roster, 0), dict.fromkeys(roster, 0)
    same_totals10, next_totals10 = dict.fromkeys(roster, 0), dict.fromkeys(roster, 0)
    same_set = w['same_month_set']
    if len(data['schedule']) != 7:
        raise ValueError('需要完整七天班表')
    schedule = [[] if w['days'][i]['mode'] == 'closed' else row for i, row in enumerate(data['schedule'])]
    report, notes = ledger(w, staff)
    streak = {m['id']:m['trailing_work_days'] for m in staff}
    highest = streak.copy()
    for day, shifts in enumerate(schedule):
        heat, issues = check_day(w, roster, day, shifts)
        attending = {s['id'] for s in shifts}
        for key, m in roster.items():
            streak[key] = streak[key]+1 if key in attending else 0
            highest[key] = max(highest[key], streak[key])
            if streak[key] > MAX_CONSECUTIVE_WORK_DAYS:
                issues[6] += '%s 连班 %d 天，满 6 天必须休息 ' % (m['name'], streak[key])
        if day == 0 and w['monday_manager_launch'] and w['days'][0]['mode'] != 'closed':
            issues[7] = launch_conflict(w,staff)
            opening = w['days'][0]['shift_open']
            if not issues[7] and not any(roster[s['id']]['is_store_manager'] and
                                         s['start']==opening for s in shifts):
                issues[7] = '周一上新，店长须从 '+clock(opening)+' 开档'
        in_same = day in same_set
        for s in shifts:
            d_ticks = duration(s)
            totals[s['id']] += d_ticks/2
            counts[s['id']] += 1
            if in_same:
                same_totals10[s['id']] += d_ticks * 5
            else:
                next_totals10[s['id']] += d_ticks * 5
        d_cfg = w['days'][day]
        if (d_cfg['mode'] != 'closed'
                and d_cfg.get('curve_source') == 'leap'
                and isinstance(d_cfg.get('recommended_curve'), list)
                and len(d_cfg['recommended_curve']) == 48):
            redundant_slots = sum(
                1 for idx_t, n in enumerate(heat)
                if n > round(d_cfg['recommended_curve'][d_cfg['shift_open'] + idx_t])
            )
        else:
            redundant_slots = 0
        rows.append(dict(heat=heat, issues=issues, hours=sum(heat)/2, exempt=w['days'][day]['mode']=='closed',
                         shift_open=w['days'][day]['shift_open'], shift_close=w['days'][day]['shift_close'],
                         recommended=w['days'][day]['hours'], cups=w['days'][day]['cups'],
                         curve_source=w['days'][day].get('curve_source', 'fallback'),
                         redundant_slots=redundant_slots,
                         staffing=w['days'][day].get('staffing', 'auto')))
    hours = sum(totals.values())
    base = sum(d['hours'] for d in w['days'])
    cups = sum(d['cups'] for d in w['days'])
    ratio = hours / base * 100 if base else 0
    limits = []
    monthly_limits = []
    if not w['low'] <= ratio <= w['high']:
        limits.append('周占比 %.1f%% 超出目标区间' % ratio)
    summary, manager_warning = [], ''
    has_cross = bool(w['next_month_days'])
    for i, m in enumerate(staff):
        key = m['id']
        h = totals[key]
        if h > m['max_weekly_hours']:
            limits.append(m['name'] + ' 超周上限')
        elif h < m['min_weekly_hours']:
            limits.append(m['name'] + ' 未达周目标')
        same10 = same_totals10[key]
        next10 = next_totals10[key]
        mtd10 = m['mtd10']
        max10 = m['monthly_max10']
        proj_same10 = mtd10 + same10
        rem_same10 = max10 - proj_same10
        next_over10 = next10 - max10
        monthly_level = (
            'red' if (proj_same10 > max10 or next10 > max10)
            else 'amber' if (rem_same10 <= 100 or (has_cross and (max10 - next10) <= 100))
            else 'ok'
        )
        if proj_same10 > max10:
            monthly_limits.append(
                '%s 本月累计 %.1fh 超过上限 %.1fh（超 %.1fh）' % (m['name'], proj_same10/10, max10/10, (proj_same10-max10)/10)
            )
        if next10 > max10:
            monthly_limits.append(
                '%s 次月已排 %.1fh 超过上限 %.1fh（超 %.1fh）' % (m['name'], next10/10, max10/10, next_over10/10)
            )
        balance_info = {}
        if m['full_time']:
            delta10 = int(h*10) - int(w['theory_hours']*10)
            end10 = m['balance10'] + delta10
            delta, end = delta10/10, end10/10
            level = 'red' if end10 < -370 or end10 > 400 else 'amber' if end10 <= -300 or end10 >= 320 else 'ok'
            if level == 'red':
                limits.append(m['name'] + ' 期末结余超出 -37～+40h')
            balance_info = dict(theory_hours=w['theory_hours'], balance=m['balance'], week_delta=delta,
                                ending_balance=end, balance_level=level, effective_cap=m['max_weekly_hours'])
        if m['is_store_manager'] and streak[key] >= 6:
            manager_warning = SUNDAY_WARNING
        summary.append(dict(
            id=key, hours=h, days=counts[key], ending_consecutive_days=streak[key],
            max_consecutive_in_window=highest[key],
            monthly_max_hours=max10/10, mtd_scheduled_hours=mtd10/10,
            same_month_hours=same10/10, next_month_hours=next10/10,
            projected_month_hours=proj_same10/10, remaining_month_hours=rem_same10/10,
            monthly_level=monthly_level,
            **balance_info,
        ))
    for row in rows:
        if not row['exempt'] or (not base and any(r.get('balance_level')=='red' for r in summary)):
            row['issues'][5] = '、'.join(limits)
        if not row['exempt'] or (not base and monthly_limits):
            row['issues'][8] = '；'.join(monthly_limits)
    rules = [sum(not r['issues'][k] for r in rows) for k in range(RULE_COUNT)]
    scenarios = []
    for sales in (85, 90, 97, 100):
        projected = cups*sales/100
        scenarios.append(dict(sales=sales, efficiency=round(projected/hours, 2) if hours else None,
                              achievement=round(base*sales/hours, 1) if hours and cups else None))
    center = (w['low'] + w['high']) / 2
    score = 100 - 4*(35-sum(rules[:5])) - 6*len(limits) - abs(center-ratio)*0.65
    score -= sum(abs(m['anchor']-totals[m['id']])*.25 for m in staff if m['full_time'])
    score -= 15*(21-sum(rules[6:]))
    return dict(schedule=schedule, holiday_summary=report, capacity_notes=notes, title=data.get('title', '手动调整'), score=round(max(0, score), 1) if base else 100,
                hours=hours, ratio=round(ratio, 2), base=round(base, 2), rules=rules,
                passed=rules.count(7), days=rows, summary=summary, scenarios=scenarios, manager_warning=manager_warning,
                remaining=[round(base*q/100-hours, 2) for q in (w['low'], w['high'])])


def patterns(a, b, mode, staggered=False):
    """All boundaries relative to today's window. Odd half-hours round up at handoff."""
    span = b-a
    mid = (a+b+1)//2
    if mode in LIGHT:
        if span <= 25:
            yield [(a, b, 0, 0)]
        if 8 <= span <= 2*MAX_CONTINUOUS:
            yield [(a, mid, 0, 0), (mid, b, 0, 0)]
        elif span > 2*MAX_CONTINUOUS:
            count = (span+MAX_CONTINUOUS-1)//MAX_CONTINUOUS
            yield [(a+i*span//count, a+(i+1)*span//count, 0, 0) for i in range(count)]
        return
    inventory = mode in COUNTS
    if staggered and mode == 'regular' and 20 <= span <= 25:
        # Two workers can share the window and alternate real contiguous meal breaks.
        # Candidate screening checks every half-hour for coverage and legal tail.
        for second in (a+2,a+1,a+3,a+4,a):
            for r1,r2 in ((5,5),(4,5),(5,4),(4,4)):
                for u in (a+6,a+7,a+5):
                    v=u+r1
                    for r2start in (v+1,v,v+2):
                        for close1 in (b,b-1,b-2):
                            yield [(a,close1,u,v),(second,b,r2start,r2start+r2)]
        # Lower-hour alternative: continuous handoff with optional overlap.
        for split in range(a+9,b-8):
            for overlap in (0,2,4):
                yield [(a,split+overlap,0,0),(split,b,0,0)]
            for support_start in (a+2,a+4):
                for support_len in (8,10,12,13):
                    if support_start+support_len <= b:
                        yield [(a,split,0,0),(split,b,0,0),(support_start,support_start+support_len,0,0)]
    tail = b if inventory else b-4
    if span > 25:
        # Long trading window: two early workers take turns resting, then
        # a short closer takes over. E.g. 06:30–22:30 closes with 16:00–22:30.
        for second in (a+2, a+3, a+1, a):
            handoff = max(b-MAX_CONTINUOUS, a+19)
            pause = max(PEAK_END, a+7)
            for rest in (4, 5):
                yield [(a, handoff, pause, pause+rest),
                       (second, tail, pause+rest, pause+2*rest),
                       (handoff, b, 0, 0)]
        # Two leads hand over, while a third covers both peaks. For very long
        # windows use separate morning and evening support, with no split shift.
        leads = [(a, mid, 0, 0), (mid, b, 0, 0)]
        for offset in (3, 2, 0):
            if tail-a-offset <= 25:
                for rest in (5, 4):
                    yield leads + [(a+offset, tail, mid-rest, mid)]
        yield leads + [(a+3, a+9, 0, 0), (b-10, tail, 0, 0)]
        return
    if span <= 4:
        yield [(a, b, 0, 0)] * (2 if inventory else 1)
        return
    if span < 8 and not inventory:
        yield [(a, b, 0, 0), (a, tail, 0, 0)]
        return
    if span >= 20 and not inventory and a <= 15 and b >= 35:
        # Concentrate overlap before 14:00. A continuous support shift covers
        # the lead's break, or hands the floor to a late green lead.
        start = min(a+3,15)
        yield [(a,b,28,31),(start,31,0,0)]
        yield [(a,mid,0,0),(mid,b,0,0),(start,28,0,0)]
    if span >= 20:
        for length in (5, 4):
            for second in (a, a+2, a+3):
                for rest2 in (5,4):
                    # Shift the old second break earlier so the post-break tail is >2h.
                    yield [(a, b, a+7, a+7+length), (second, tail, b-9-rest2, b-9)]
        if inventory:
            yield [(a, b, mid-5, mid), (a+2, mid, 0, 0), (mid, b, 0, 0)]
        else:
            for start in (a+3, a+2):
                for rest in (5, 4):
                    yield [(a, tail, mid-rest, mid), (start, mid, 0, 0), (mid, b, 0, 0)]
            for split in ((a+b)//2, mid):
                yield [(a, b, a+7, min(a+12, b-8)), (a+3, split, 0, 0), (split, tail, 0, 0)]
    if span < 25:
        yield [(a, b, 0, 0), (a, tail, 0, 0)]
        if span >= 12:
            yield [(a, mid, 0, 0), (mid, b, 0, 0), (a, tail, 0, 0)]


def candidates(w, staff, day):
    d = w['days'][day]
    if d['mode'] == 'closed':
        return [((), [], 0, 0)]
    a, b = d['shift_open'], d['shift_close']
    pool = {}
    staffing = d.get('staffing', 'auto')
    curve_mode = uses_curve(w, day)
    staggered = is_staggered(d) if not curve_mode and staffing == 'auto' else False
    floor = weekday_floor(w, day) if (not curve_mode and staffing == 'auto') else 0
    if staffing == 'solo':
        shapes = [[(a, b, 0, 0)]]
    elif staffing == 'day_relay':
        shapes = []
        lo = max(a + 4, b - MAX_CONTINUOUS)
        hi = min(b - 4, a + MAX_CONTINUOUS)
        for split in range(lo, hi + 1):
            shapes.append([(a, split, 0, 0), (split, b, 0, 0)])
        if d['mode'] in COUNTS and b - a >= 8:
            # Allow minimal 2h double-close overlap on inventory/monthly days
            for end1 in range(max(a + 4, b - 4), b + 1):
                for start2 in range(max(a, b - MAX_CONTINUOUS), min(b - 4, end1) + 1):
                    if end1 - a <= MAX_CONTINUOUS and b - start2 <= MAX_CONTINUOUS:
                        shapes.append([(a, end1, 0, 0), (start2, b, 0, 0)])
    elif curve_mode:
        shapes = _curve_shapes(a, b, d['mode'], d['recommended_curve'])
        # A short launch shift frees month-end quota for the mandatory close.
        # Handoff at the exact end of the opener; the middle shift covers lunch.
        if day == 0 and d['mode'] == 'regular' and w['monday_manager_launch']:
            manager = next((p for p in staff if p['is_store_manager']), None)
            if manager and manager['same_month_cap_ticks'] < 2 * (b-a):
                second = a + 2
                first_pause = max(second+4, PEAK_END)
                for split in range(a+4, a+min(MAX_CONTINUOUS, manager['same_month_cap_ticks'])+1):
                    pause = max(first_pause+5, split+4)
                    for tail in (b-4, b-5):
                        if pause+5 <= tail and tail-first_pause-5 >= 4:
                            shapes.append([(a,split,0,0), (second,tail,first_pause,first_pause+5),
                                           (split,b,pause,pause+5)])
    else:
        shapes = list(patterns(a, b, d['mode'], staggered))
        if d['mode'] == 'regular' and 20 <= b-a <= 25:
            # One green lead can open and close. Let a non-lead cover their
            # mid-shift break, including when only one lead is available.
            for start in range(a, min(a+5, b)):
                for end in range(max(a+14, floor), b-3):
                    for rest in (3, 4, 5):
                        pause = max(start+5, a+7, PEAK_END)
                        handoff = pause+rest
                        if end-handoff >= 5 and handoff-a <= MAX_CONTINUOUS:
                            for meal in (4, 5):
                                shapes.append([(a,b,handoff,handoff+meal),(start,end,pause,handoff)])
            # A third worker can cover both lunch breaks on busy days.
            if not staggered:
                for pause in (a+8,a+7):
                    for rest in (4,5):
                        end = max(floor, pause+rest+5)
                        shapes.append([(a,end,pause,pause+rest),(a+2,b,pause+rest,pause+rest+5),
                                       (pause,end,0,0)])
        if d['mode'] not in LIGHT and a < 32 < b and b-a <= 25:
            # Keep staggered 16:00 pairs even if the departure floor is relaxed.
            # 06:30–16:00 + 08:00–19:00 with 4/5 and 5 ticks off = 16/15.5 h.
            for start in range(a, a+5):
                for end in sorted({floor or 32, 32, min(b,(floor or 32)+1), min(b,(floor or 32)+2), b}):
                    for u in range(max(a+5, PEAK_END) if weekday_window(w,day) else a+5, a+10):
                        for rest in (3,4,5):
                            v=u+rest
                            if end-v<5: continue
                            for u2 in (v,v+1):
                                for rest2 in (3,4,5):
                                    if u2-start>=5 and b-u2-rest2>=5:
                                        shapes.append([(a,end,u,v),(start,b,u2,u2+rest2)])
    seen_shapes = set()
    avail_count = sum(1 for m in staff if m['availability'][day] != 'off'
                      and not (day == 0 and m['trailing_work_days'] == 6))
    for shape in shapes:
        if floor and len(shape) >= 2:
            # Extending nonclosing work preserves coverage; checker rejects any
            # resulting role, peak, short-segment or tail conflict.
            shape = [(x,max(y,min(floor,b)) if y<b else y,u,v) for x,y,u,v in shape]
        key_shape = tuple(shape)
        if key_shape in seen_shapes:
            continue
        seen_shapes.add(key_shape)
        if any(not (a <= x < y <= b and (u == v == 0 or x < u < v < y)) for x, y, u, v in shape):
            continue
        if len(shape) > avail_count:
            continue
        # Coverage depends on time alone, so reject invalid shapes before enumerating people.
        skeleton = [dict(id=i, start=x, end=y, rest_start=u, rest_end=v)
                    for i, (x, y, u, v) in enumerate(shape)]
        dummy = {i: dict(id=i, name='', full_time=True, is_store_manager=True, has_green_lead=True, availability=['available']*7)
                 for i in range(len(shape))}
        heat, issues = check_day(w, dummy, day, skeleton)
        if any(issues):
            continue
        if curve_mode:
            curve = d['recommended_curve']
            coverage_cost = sum(
                (3.0 if n < tgt else 4.5) * abs(n - tgt)
                for t, n in enumerate(heat, a)
                for tgt in (max(1, min(avail_count, round(curve[t]))),)
            )
        elif staffing == 'day_relay':
            # Prefer balanced split near midpoint and zero redundant overlap
            coverage_cost = sum(max(0, n - 1) * 4 for n in heat) + abs((shape[0][1] - shape[0][0]) - (shape[1][1] - shape[1][0])) * 0.2
        else:
            coverage_cost = (sum(max(0,n-2)*3 for n in heat) if staggered else
                             sum(-2 if 15 <= t < 21 or 23 <= t < 28 else 1 if 30 <= t < 34 else 0
                                 for t,n in enumerate(heat,a) if n>=2))
        lengths = [duration(s) for s in skeleton]
        is_same = day in w['same_month_set']
        valid = [{i for i, p in enumerate(staff)
                  if available(p, day, x, y)
                  and duration(sk) <= (p['same_month_cap_ticks'] if is_same else p['next_month_cap_ticks'])
                  and duration(sk) <= int(p['max_weekly_hours'] * 2)}
                 for sk, (x, y, _, _) in zip(skeleton, shape)]
        if day == 0:
            for allowed in valid:
                allowed.difference_update(i for i,m in enumerate(staff) if m['trailing_work_days']==6)
        for team in product(*valid):
            if len(set(team)) != len(team):
                continue
            if d['mode'] in COUNTS and any(staff[i]['availability'][day] == 'no_afternoon'
                                               and on(s,b-1) for i,s in zip(team,skeleton)):
                continue
            if day == 0 and w['monday_manager_launch'] and not any(
                    staff[i]['is_store_manager'] and staff[i]['has_green_lead'] and s['start']==a
                    for i,s in zip(team,skeleton)):
                continue
            if not all(any(staff[i]['has_green_lead'] and on(s, t) for i, s in zip(team, skeleton))
                       for t in (a, b-1)):
                continue
            if d['mode'] in COUNTS and not any(on(s,b-1) and closing_role(staff[i],d['mode'])
                                                for i,s in zip(team,skeleton)):
                continue
            delta = tuple(sorted(zip(team, lengths)))
            shifts = [dict(s, id=staff[i]['id']) for s, i in zip(skeleton, team)]
            # Penalize long unbroken work and weekend overstaffing.
            cost = sum(max(0, length-16) for length, s in zip(lengths, skeleton) if not s['rest_end'])
            if staffing == 'day_relay':
                cost = 0
            elif d['mode'] in LIGHT and staffing == 'auto':
                policy = w['weekendRelayPolicy']
                cost = (0 if len(team)==1 else 18) if policy=='full_day' else (0 if len(team)==1 else 2) if policy=='relay' else 0
            elif d['mode'] in COUNTS and not curve_mode:
                target = 2*(b-a)-10
                cost += max(0, target-sum(lengths), sum(lengths)-target-1)*5
            if staggered:
                cost += sum(3 for length,s in zip(lengths,skeleton)
                            if 16<=length<=20 and s['rest_end']-s['rest_start'] not in (4,5))
                if sum(lengths)>=32 and not (len(skeleton)==2 and all(s['rest_end']-s['rest_start'] in (4,5) for s in skeleton)):
                    cost += 4
            cost += coverage_cost
            if delta not in pool or cost < pool[delta][3]:
                pool[delta] = (delta, shifts, sum(lengths), cost)
    if staffing == 'day_relay' and not pool:
        raise ValueError('周' + '一二三四五六日'[day] + '「单日双人接力」无可行班表，请核对当日供班、绿值资格与 ≤6.5h 连续工作上限')
    return list(pool.values())


def search(w, staff, options, strategy, previous, reserve=False):
    # Beam search over weekly totals. Allocate scarce days first, then compensate
    # across the remaining days. All internal durations are exact integer ticks.
    order = sorted(range(7), key=lambda d: (len(options[d]), d))
    has_staggered = any(is_staggered(d) for d in w['days'])
    caps = [int(m['max_weekly_hours'] * 2) for m in staff]
    same_caps = [m['same_month_cap_ticks'] for m in staff]
    next_caps = [m['next_month_cap_ticks'] for m in staff]
    same_set = w['same_month_set']
    has_cross = bool(w['next_month_days'])
    if reserve:
        # The number of shift variants is misleading on the only day a
        # part-timer can help. Allocate mandatory roles and rare relief first.
        eligible = [{i for delta, *_ in opts for i, _ in delta} for opts in options]
        windows = [sum(i in team for team in eligible) for i in range(len(staff))]
        def scarcity(k):
            mandatory = (k == 0 and w['monday_manager_launch']) or w['days'][k]['mode'] in COUNTS
            rare = min((windows[i] for i in eligible[k]), default=0)
            return (0 if len(options[k]) <= 8 else 1 if mandatory else 2,
                    0 if mandatory else rare, len(options[k]), k)
        order.sort(key=scarcity)
    mins = [m['min_weekly_hours'] * 2 for m in staff]
    base = sum(d['hours'] for d in w['days'])*2 or 1
    low, high = (base*w[k]/100 for k in ('low', 'high'))
    target = low + (high-low)*(.5,.25,.75)[strategy] if has_staggered else (low+high)/2
    # Bits 0..6 represent Mon..Sun. When a week begins with t worked days
    # carried in, the first 7-t days cannot all be worked. Every other possible
    # seven-day run inside this window also contains that prefix.
    forbidden = [(1 << (7-m['trailing_work_days']))-1 for m in staff]
    manager = next((i for i,m in enumerate(staff) if m['is_store_manager']),None)
    balance_policy = w['fulltimeBalancePolicy']
    weekend_policy = w['weekendRelayPolicy']
    states = [([0]*len(staff), [None]*7, 0, 0, [0]*len(staff), [0]*len(staff), [0]*len(staff))]
    for pos, day in enumerate(order):
        d = w['days'][day]
        in_same = day in same_set
        future = [options[k] for k in order[pos+1:]]
        floor = sum(min((s[2] for s in opts), default=0) for opts in future)
        ceiling = sum(max((s[2] for s in opts), default=0) for opts in future)
        room = {i: sum(max((dict(s[0]).get(i,0) for s in opts),default=0) for opts in future)
                for i,m in enumerate(staff) if m['full_time'] or has_staggered}
        next_states = {}
        choices = options[day]
        if len(choices) > 140:
            # Retain alternatives without P1 for the days after they reach their cap.
            # Round-robin across distinct teams before keeping more shift variants.
            groups = {}
            for option in choices:
                team = tuple(i for i, _ in option[0])
                groups.setdefault(team, []).append(option)
            def quality(c):
                return c[3] + abs(c[2]-d['hours']*(low+high)/base) - dict(c[0]).get(0, 0)*.08
            for group in groups.values():
                group.sort(key=quality)
            core = [c for c in choices if c[0][-1][0] < 4]
            choices = nsmallest(140, ((k, c) for team, g in groups.items() if team[-1]>=4 for k, c in enumerate(g)),
                                key=lambda x: (x[0], sum(i for i, _ in x[1][0])*.25+quality(x[1])))
            choices = core + [c for _, c in choices]
        for used, path, total, penalty, masks, used_same, used_next in states:
            for delta, shifts, ticks, cost in choices + [((), [], 0, 100000)]:
                if any(
                    used[i] + h > caps[i]
                    or (used_same[i] + h > same_caps[i] if in_same else used_next[i] + h > next_caps[i])
                    or (masks[i] | (1 << day)) & forbidden[i] == forbidden[i]
                    for i, h in delta
                ):
                    continue
                new = used.copy()
                new_same = used_same.copy()
                new_next = used_next.copy()
                worked = masks.copy()
                for i, h in delta:
                    new[i] += h
                    if in_same:
                        new_same[i] += h
                    else:
                        new_next[i] += h
                    worked[i] |= 1<<day
                amount = total + ticks
                daily = abs(ticks-d['hours']*(low+high)/base)
                fatigue = sum(max(0, h-16) for _, h in delta) if d['mode'] not in LIGHT else 0
                local = penalty + cost + daily*(.3, .14, .18)[strategy] + fatigue*(.15, .08, .9)[strategy]
                # Keep the fatigue strategy independent on busy weeks. A
                # shared relief shift can be needed by all three distinct plans.
                if strategy != 2 or has_staggered:
                    local += sum(2 for old in previous if old[day] == shifts)
                if day >= 5 and weekend_policy != 'auto':
                    for i,h in delta:
                        # The earlier assigned weekend day may be Sat or Sun.
                        if worked[i]&0b1100000 == 0b1100000 and masks[i]&0b1100000 != 0b1100000:
                            if reserve and weekend_policy == 'relay':
                                other = next(duration(s) for s in path[11-day] if s['id'] == staff[i]['id'])
                                local += 12 * abs(h - other)
                            local += (70 if balance_policy=='balanced' else 45) if i==manager else 18
                        if weekend_policy=='relay' and balance_policy=='balanced' and staff[i]['full_time']:
                            local += h*.18
                if strategy == 2 and len(shifts) == 3:
                    local -= 2
                if (w['monday_manager_launch'] and manager is not None and
                        worked[manager] == 0b1111110 and masks[manager] != worked[manager]):
                    local += 10000
                key = (tuple(new), tuple(new_same), tuple(worked)) if has_cross else (tuple(new), tuple(worked))
                if key in next_states and next_states[key][1][3] <= local:
                    continue
                overflow = max(0, amount+floor-high, low-amount-ceiling)
                miss = max(0, amount+floor-target, target-amount-ceiling)
                short = sum(max(0, m-h) for m, h in zip(mins, new))
                priority = sum(h/(staff[i]['priority_weight']+1) for i, h in enumerate(new))
                balance_cost = 0
                for i, remaining in room.items():
                    m = staff[i]
                    if not m['full_time']:
                        continue
                    month_bound = same_caps[i] + (next_caps[i] if has_cross else 0)
                    attainable = min(caps[i], month_bound, new[i]+remaining)
                    deficit = max(0, 2*m['anchor'] - attainable)
                    excess = max(0, new[i] - 2*m['anchor'])
                    severe = m['balance'] < -20 or m['balance'] > 25
                    if balance_policy=='catchup_first':
                        weight, surplus = (36 if m['balance']<0 else 6), 1.8
                    elif balance_policy=='share_parttime':
                        weight, surplus = (16 if severe else 2), 8.0
                    else:
                        weight, surplus = (22 if severe else 8), 8.0
                    balance_cost += deficit*weight + excess**2*surplus*(1.5 if balance_policy=='share_parttime' and m['balance']<0 else 1)
                    # A short opening relay can use the last half-hours before
                    # month end without taking time away from mandatory closing.
                    if (reserve and m['balance'] < 0 and 0 in order[:pos+1]
                            and same_caps[i] < min(caps[i], 2*m['anchor'])):
                        balance_cost += max(0, same_caps[i] - new_same[i]) * 16
                    balance_cost += max(0, (int(w['theory_hours']*10)-370-m['balance10'])/5 - attainable)*2000
                if balance_policy=='share_parttime':
                    balance_cost += sum(max(0,mins[i]-min(caps[i],new[i]+remaining))*24 for i,remaining in room.items() if not staff[i]['full_time'])
                    if not future:
                        balance_cost += sum(max(0,mins[i]-new[i])*32 for i,m in enumerate(staff) if not m['full_time'])
                unreachable = sum(max(0, mins[i]-min(caps[i],new[i]+remaining)) for i,remaining in room.items()) if has_staggered else 0
                # Retain alternatives that meet individual targets even after
                # discarding unsafe long shifts in the fatigue-aware search.
                short_weight = 1.3 if strategy == 2 and not has_staggered else .55
                rank = (local + overflow*(750 if has_staggered else 60) + miss*(1, 10, .7)[strategy]
                        + balance_cost + unreachable*800 + short*((800 if has_staggered else 16) if not future else short_weight)
                        - priority*(.25 if balance_policy!='catchup_first' else .65))
                branch = path.copy()
                branch[day] = shifts
                next_states[key] = (rank, (new, branch, amount, local, worked, new_same, new_next))
        if has_staggered:
            # Preserve distinct weekly allocations instead of filling beam with
            # equivalent day-mask permutations of the same incomplete totals.
            states, counts = [], {}
            for _, entry in sorted(next_states.values(), key=lambda v:v[0]):
                totals_key=(tuple(entry[0]), tuple(entry[5])) if has_cross else tuple(entry[0])
                if counts.get(totals_key,0)>=4:
                    continue
                counts[totals_key]=counts.get(totals_key,0)+1
                states.append(entry)
                if len(states)>=480:
                    break
        else:
            states = [s for _, s in nsmallest(72, next_states.values(), key=lambda v: v[0])]
    paths = [s[1] for s in states]
    if not has_staggered and any(d['mode'] in COUNTS for d in w['days']):
        # Prefer at least one compensating regular day (two people minus staggered
        # breaks and a solo closing stretch), without weakening coverage checks.
        def lacks_offset(path):
            return not any(day and d['mode'] == 'regular' and
                           sum(map(duration, day)) <= 2*(d['shift_close']-d['shift_open'])-14
                           for day, d in zip(path, w['days']))
        paths.sort(key=lacks_offset)
    return paths


def solve(data):
    w, staff = context(data)
    conflict = (
        launch_conflict(w, staff)
        or count_conflict(w, staff)
        or relay_conflict(w, staff)
        or monthly_cap_conflict(w, staff)
    )
    if conflict:
        raise ValueError(conflict)
    if any(m['full_time'] and m['balance10'] - int(w['theory_hours']*10) > 400 for m in staff):
        raise ValueError('全职即使本周不排班仍超 +40h，请核对期初结余与理论工时')
    options = [candidates(w, staff, d) for d in range(7)]
    preferred, pools = [], []
    reserve = bool(w['next_month_days']) and any(
        m['same_month_cap_ticks'] < m['max_weekly_hours']*2 for m in staff)
    def covered(path):
        return all(row or d['mode']=='closed' for row,d in zip(path,w['days']))
    for i in range(3):
        paths = search(w, staff, options, i, preferred, reserve)
        if not any(map(covered, paths)) and all(options):
            paths.extend(search(w, staff, options, i, preferred, not reserve))
        paths.sort(key=lambda path: not covered(path))
        pools.append(paths)
        preferred.append(paths[0])
    def policy_path_cost(path):
        totals = {m['id']: 0 for m in staff}
        weekend_counts = dict(totals)
        for day,shifts in enumerate(path):
            for s in shifts:
                totals[s['id']] += duration(s)/2
                if day>=5: weekend_counts[s['id']] += 1
        cost = 0
        # Penalize overstaffed (yellow redundant) half-hour slots in curve_adaptive mode.
        for day, (shifts, d) in enumerate(zip(path, w['days'])):
            if uses_curve(w, day):
                curve = d['recommended_curve']
                cost += 12.0 * sum(
                    1 for t in range(d['shift_open'], d['shift_close'])
                    if sum(on(s, t) for s in shifts) > round(curve[t])
                )
        # Prefer lunch relief on busy weekdays when the weekly budget permits.
        if any(len(row) >= 3 and d['mode']=='regular' and not is_staggered(d)
               and all(sum(on(s,t) for s in row)>=2 for t in (*range(15,21), *range(23,28)))
               for row,d in zip(path,w['days'])):
            cost -= 6
        mode = w['fulltimeBalancePolicy']
        for m in staff:
            h = totals[m['id']]
            if m['full_time']:
                # Prioritize a genuinely policy-shaped compliant allocation.
                cost += abs(h-m['anchor'])*(2 if mode=='share_parttime' else 3)
                if mode=='balanced' and -20<=m['balance']<=25:
                    cost += 18*max(0,h-w['theory_hours']-4)
                    cost += 8*max(0,w['theory_hours']-h)
                if mode=='share_parttime':
                    cost += (16 if m['balance']<0 else 8)*max(0,h-m['anchor'])
                if mode=='catchup_first' and m['balance']<0:
                    cost += 12*max(0,m['anchor']-h)
            elif mode=='share_parttime':
                cost += 14*max(0,m['min_weekly_hours']-h)
            if w['weekendRelayPolicy']!='auto' and weekend_counts[m['id']]==2:
                cost += 100 if m['is_store_manager'] else 20
        if w['weekendRelayPolicy']=='full_day':
            cost += 20*sum(len(path[i])>1 for i in (5,6) if w['days'][i]['mode'] in LIGHT and w['days'][i].get('staffing','auto')=='auto')
        return cost

    # Each strategy retains its own ranked pool while promoting policy-fit
    # before display deduplication; coverage and validation still decide acceptance.
    for paths in pools:
        paths.sort(key=policy_path_cost)

    def preference(plan):
        covered = all(all(row['heat']) for row in plan['days'])
        protected = not (w['monday_manager_launch'] and plan['manager_warning'])
        return covered, protected, plan['passed'], plan['score']

    # Ignore row order and equivalent permutations of part-time workers.
    def signature(path):
        full = tuple(sum(duration(s) for day in path for s in day if s['id']==m['id'])
                     for m in staff if m['full_time'])
        structure = tuple(tuple(sorted((s['start'], s['end'],s['rest_start'],s['rest_end']) for s in day))
                          for day in path)
        return full, structure

    def display_signature(plan):
        manager = next((m for m in staff if m['is_store_manager']), staff[0])
        h = next((r['hours'] for r in plan['summary'] if r['id']==manager['id']),0)
        return plan['score'], plan['hours'], h
    selected = []
    seen = set()
    seen_display = set()
    for i, name in enumerate(TITLES):
        # Favor a fully compliant alternative over a red result from any one strategy.
        fallback = None
        # Compare all three search pools: a strategy must not select an
        # excessive allocation merely because its local beam found it first.
        paths = sorted(((j,path) for j,pool in enumerate(pools) for path in pool),
                       key=lambda item:(policy_path_cost(item[1]) + (0 if item[0]==i else 1)))
        for _, path in paths:
            if signature(path) in seen:
                continue
            plan = evaluate(dict(data, title=name, schedule=path))
            if display_signature(plan) in seen_display:
                continue
            if fallback is None or preference(plan) > preference(fallback):
                fallback = plan
            if plan['passed'] == RULE_COUNT and not plan['manager_warning']:
                break
        if fallback:
            selected.append(fallback)
            seen.add(signature(fallback['schedule']))
            seen_display.add(display_signature(fallback))
    # A diagnostic result is still useful to callers when the roster is
    # impossible. Never mix it into a list of workable alternatives.
    complete = [p for p in selected if all(all(row['heat']) for row in p['days'])]
    safe = [p for p in complete if not any(r.get('balance_level')=='red' or r.get('monthly_level')=='red' for r in p['summary'])]
    if safe:
        complete = safe
    if not complete:
        has_cross = bool(w['next_month_days'])
        constrained = []
        for m in staff:
            rem_h = max(0.0, (m['monthly_max10'] - m['mtd10']) / 10)
            same_short = m['same_month_cap_ticks'] < int(m['max_weekly_hours'] * 2)
            next_short = has_cross and m['next_month_cap_ticks'] < int(m['max_weekly_hours'] * 2)
            if same_short or next_short:
                parts = []
                if same_short:
                    parts.append(f"本月剩余额度 {rem_h:.1f}h / 上限 {m['monthlyMaxHours']:.1f}h")
                if next_short:
                    next_h = round(m['next_month_cap_ticks'] / 2, 1)
                    parts.append(f"次月可用额度 {next_h:.1f}h / 上限 {m['monthlyMaxHours']:.1f}h")
                constrained.append(f"{m['name']}（{'，'.join(parts)}）")
        if constrained:
            gaps = ['周' + '一二三四五六日'[i] for i, row in enumerate(selected[0]['days']) if 0 in row['heat']] if selected else []
            gap_text = '、'.join(gaps) if gaps else '本周'
            raise ValueError(
                f"R9 月工时上限冲突：{gap_text} 有空岗，无法完成排班（{'；'.join(constrained)}）。请核对可供班、开闭档资格、当月已排工时或调整营业安排（月额度按自然月分别计算）"
            )
    if w['monday_manager_launch']:
        protected = [p for p in complete if not p['manager_warning']]
        if protected:
            return protected
    return complete or selected[:1]


if __name__ == '__main__':
    try:
        payload = json.load(sys.stdin)
        plans = [evaluate(payload)] if '--validate' in sys.argv else solve(payload)
        if '--validate' not in sys.argv:
            gaps = ['周'+'一二三四五六日'[i] for i, row in enumerate(plans[0]['days']) if 0 in row['heat']]
            if gaps:
                raise ValueError('、'.join(gaps)+' 无法连续覆盖，请核对绿值、供班、周上限与 R7 连班限制')
        print(json.dumps({'plans': plans}, allow_nan=False))
    except (ValueError, TypeError, KeyError, AttributeError, IndexError, OverflowError) as exc:
        print(json.dumps({'error': str(exc) if isinstance(exc, ValueError) else '请检查排班输入格式'}))
