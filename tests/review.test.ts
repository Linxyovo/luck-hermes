import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  clampPercent,
  computeComboChart,
  computeSparkline,
  filterTrendItems,
  formatDelta,
  formatSnapshotMmDd,
  parseReviewSnapshot,
  type ReviewSnapshot,
  type TrendItem,
} from '../shared/review'
import { MAX_REVIEW_SNAPSHOT_BYTES, readReviewSnapshot } from '../electron/review'

function makeValidSnapshot(): ReviewSnapshot {
  return {
    meta: {
      schema_version: '1.0',
      generated_at: '2026-12-27T08:00:00+08:00',
      snapshot_date: '2026-12-27',
      exclude_weekends: true,
      bakery_daily_target: 30,
      bakery_fridge_cap: 90,
      counts: {
        urgent_restock: 2,
        lock_zero: 1,
        short_shipped: 1,
        trend_total: 4,
        trend_up: 2,
        trend_down: 1,
        stagnant: 1,
        high_waste: 1,
        all_core_count: 4,
      },
    },
    action_center: {
      urgent_restock: [
        {
          name: '物料甲',
          category: '包材',
          stock_display: '420个',
          in_transit_display: '0',
          daily_rate_display: '173个/天',
          days_left: 2.4,
          reason: '卡T+2',
        },
        {
          name: '物料乙',
          category: '辅料',
          stock_display: '2袋',
          in_transit_display: '0',
          daily_rate_display: '1袋/天',
          days_left: 2.0,
          reason: '待补货',
        },
      ],
      lock_zero: [
        {
          name: '物料丙',
          tags: ['压仓'],
          stock_display: '11.8盒',
          days_left: 34,
          reason: '改单清零',
        },
      ],
      short_shipped: [
        {
          delivery_date: '2026-12-25',
          name: '物料丁',
          ordered_qty: 10,
          arrived_qty: 8,
        },
      ],
    },
    bakery_summary: {
      total_stock: 64,
      chilled_stock: 46,
      frozen_stock: 18,
      in_transit_total: 18,
      daily_target: 30,
      fridge_cap: 90,
      load_pct: 71.1,
      status: 'ok',
      items: [{ name: '轻食品A', stock_display: '30个', chilled_stock: 20, frozen_stock: 10 }],
    },
    trend_items: [
      {
        pool_id: 'pool-a',
        gs_codes: ['GS-DEMO-01'],
        name: '基础原料A',
        category: '乳品',
        is_core_category: true,
        cadence: 'daily',
        unit: '箱',
        stock_display: '现6箱7盒',
        in_transit_display: '周一在途 +2箱',
        daily_rate: 2.4,
        daily_rate_display: '2.4箱/天',
        baseline_rate: 1.9,
        baseline_rate_display: '1.9箱',
        delta_pct: 28,
        trend_dir: 'up',
        trend_eligible: true,
        days_left: 3.1,
        recent_waste: 0.2,
        flags: [],
        series: [
          { label: '一', value: 1.8, waste: 0 },
          { label: '二', value: 2.0, waste: 0 },
          { label: '三', value: 2.3, waste: 0 },
          { label: '四', value: 2.5, waste: 0 },
          { label: '五', value: 2.8, waste: 0.2 },
        ],
      },
      {
        pool_id: 'pool-b',
        gs_codes: ['GS-DEMO-02'],
        name: '包材盖B',
        category: '包材',
        is_core_category: true,
        cadence: 'daily',
        unit: '个',
        stock_display: '现420个',
        in_transit_display: '',
        daily_rate: 173,
        daily_rate_display: '173个/天',
        baseline_rate: 12,
        baseline_rate_display: '12个',
        delta_pct: 1250,
        trend_dir: 'up',
        trend_eligible: true,
        days_left: 2.4,
        recent_waste: 0,
        flags: ['takeover'],
        series: [
          { label: '一', value: 10, waste: 0 },
          { label: '二', value: 14, waste: 0 },
          { label: '三', value: 18, waste: 0 },
          { label: '四', value: 42, waste: 0 },
          { label: '五', value: 173, waste: 0 },
        ],
      },
      {
        pool_id: 'pool-c',
        gs_codes: ['GS-DEMO-03'],
        name: '浓浆原料C',
        category: '果浆',
        is_core_category: true,
        cadence: 'daily',
        unit: '盒',
        stock_display: '现11.8盒',
        in_transit_display: '',
        daily_rate: 0.23,
        daily_rate_display: '0.23盒/天',
        baseline_rate: 0.43,
        baseline_rate_display: '0.43盒',
        delta_pct: -46,
        trend_dir: 'down',
        trend_eligible: true,
        days_left: 34,
        recent_waste: 1.5,
        flags: ['high_waste', 'stagnant'],
        series: [
          { label: '一', value: 0.4, waste: 0 },
          { label: '二', value: 0.35, waste: 0.5 },
          { label: '三', value: 0.3, waste: 0 },
          { label: '四', value: 0.2, waste: 0.5 },
          { label: '五', value: 0.15, waste: 0.5 },
        ],
      },
      {
        pool_id: 'pool-w',
        gs_codes: ['GS-DEMO-04'],
        name: '周盘原料D',
        category: '茶基',
        is_core_category: false,
        cadence: 'weekly',
        unit: '袋',
        stock_display: '现5袋',
        in_transit_display: '',
        daily_rate: 0.5,
        daily_rate_display: '0.5袋/天',
        baseline_rate: 0.5,
        baseline_rate_display: '0.5袋',
        delta_pct: 0,
        trend_dir: 'flat',
        trend_eligible: false,
        days_left: 10,
        recent_waste: 0,
        flags: [],
        series: [
          { label: 'W1', value: 0.5, waste: 0 },
          { label: 'W2', value: 0.5, waste: 0 },
          { label: 'W3', value: 0.5, waste: 0 },
          { label: 'W4', value: 0.5, waste: 0 },
        ],
      },
    ],
  }
}

test('parseReviewSnapshot accepts valid v1.0 snapshot and rejects malformed inputs', () => {
  const valid = makeValidSnapshot()
  assert.equal(parseReviewSnapshot(valid).ok, true)

  assert.equal(parseReviewSnapshot(null).ok, false)
  assert.equal(parseReviewSnapshot([]).ok, false)

  const missingTop = { ...valid } as Record<string, unknown>
  delete missingTop.bakery_summary
  const r1 = parseReviewSnapshot(missingTop)
  assert.equal(r1.ok, false)
  if (!r1.ok) assert.match(r1.reason, /bakery_summary/)

  const wrongVer = structuredClone(valid) as unknown as { meta: { schema_version: string } }
  wrongVer.meta.schema_version = '2.0'
  const r2 = parseReviewSnapshot(wrongVer)
  assert.equal(r2.ok, false)
  if (!r2.ok) assert.match(r2.reason, /schema_version/)

  const badStatus = structuredClone(valid) as unknown as { bakery_summary: { status: string } }
  badStatus.bakery_summary.status = 'unknown_state'
  assert.equal(parseReviewSnapshot(badStatus).ok, false)

  const badDir = structuredClone(valid) as unknown as { trend_items: { trend_dir: string }[] }
  badDir.trend_items[0].trend_dir = 'sideways'
  assert.equal(parseReviewSnapshot(badDir).ok, false)

  const badNum = structuredClone(valid) as unknown as {
    trend_items: { series: { value: unknown }[] }[]
  }
  badNum.trend_items[0].series[0].value = '1.2'
  assert.equal(parseReviewSnapshot(badNum).ok, false)
})

test('readReviewSnapshot enforces priority, fallback, fail-closed, BOM, size cap, and symlink guards', () => {
  const base = mkdtempSync(join(tmpdir(), 'hermes-review-'))
  try {
    const dataDir = join(base, 'data')
    const scriptDir = join(base, 'script')
    const outsideDir = join(base, 'outside')
    mkdirSync(join(dataDir, 'output'), { recursive: true })
    mkdirSync(join(scriptDir, 'output'), { recursive: true })
    mkdirSync(outsideDir, { recursive: true })

    // unconfigured
    const unconf = readReviewSnapshot({ dataWorkDir: '', scriptDir: '' })
    assert.equal(unconf.ok, false)
    if (!unconf.ok) assert.equal(unconf.code, 'unconfigured')

    // missing
    const miss = readReviewSnapshot({ dataWorkDir: dataDir, scriptDir })
    assert.equal(miss.ok, false)
    if (!miss.ok) assert.equal(miss.code, 'missing')

    // fallback to scriptDir when absent in dataWorkDir
    const snapScript = makeValidSnapshot()
    snapScript.meta.snapshot_date = '2026-12-26'
    writeFileSync(
      join(scriptDir, 'output', 'hermes_review_snapshot.json'),
      '\uFEFF' + JSON.stringify(snapScript),
      'utf8',
    )
    const fb = readReviewSnapshot({ dataWorkDir: dataDir, scriptDir })
    assert.equal(fb.ok, true)
    if (fb.ok) {
      assert.equal(fb.source, 'scriptDir')
      assert.equal(fb.snapshot.meta.snapshot_date, '2026-12-26')
    }

    // dataWorkDir takes precedence over scriptDir
    const snapData = makeValidSnapshot()
    snapData.meta.snapshot_date = '2026-12-27'
    writeFileSync(
      join(dataDir, 'output', 'hermes_review_snapshot.json'),
      JSON.stringify(snapData),
      'utf8',
    )
    const pri = readReviewSnapshot({ dataWorkDir: dataDir, scriptDir })
    assert.equal(pri.ok, true)
    if (pri.ok) {
      assert.equal(pri.source, 'dataWorkDir')
      assert.equal(pri.snapshot.meta.snapshot_date, '2026-12-27')
    }

    // corrupt file in dataWorkDir fails closed (does NOT fall back to scriptDir)
    writeFileSync(join(dataDir, 'output', 'hermes_review_snapshot.json'), '{broken json', 'utf8')
    const corrupt = readReviewSnapshot({ dataWorkDir: dataDir, scriptDir })
    assert.equal(corrupt.ok, false)
    if (!corrupt.ok) {
      assert.equal(corrupt.code, 'invalid')
      assert.equal(corrupt.message.includes(dataDir), false)
    }

    // oversized file fails closed
    writeFileSync(
      join(dataDir, 'output', 'hermes_review_snapshot.json'),
      Buffer.alloc(MAX_REVIEW_SNAPSHOT_BYTES + 1, 0x20),
    )
    const big = readReviewSnapshot({ dataWorkDir: dataDir, scriptDir: '' })
    assert.equal(big.ok, false)
    if (!big.ok) assert.equal(big.code, 'invalid')

    // symlink/junction escape guard
    const escapedDir = join(base, 'escaped')
    mkdirSync(escapedDir, { recursive: true })
    writeFileSync(
      join(outsideDir, 'hermes_review_snapshot.json'),
      JSON.stringify(snapData),
      'utf8',
    )
    try {
      symlinkSync(outsideDir, join(escapedDir, 'output'), 'junction')
      const symRes = readReviewSnapshot({ dataWorkDir: escapedDir, scriptDir: '' })
      assert.equal(symRes.ok, false)
      if (!symRes.ok) assert.equal(symRes.code, 'invalid')
    } catch {
      // Skip only if OS forbids symlink/junction creation in test sandbox.
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('clampPercent, formatDelta, formatSnapshotMmDd handle boundaries', () => {
  assert.equal(clampPercent(-5), 0)
  assert.equal(clampPercent(0), 0)
  assert.equal(clampPercent(64.5), 64.5)
  assert.equal(clampPercent(135), 100)
  assert.equal(clampPercent(Number.NaN), 0)

  assert.deepEqual(formatDelta(1250, 'up'), { text: '>999%', arrow: 'up', tone: 'up' })
  assert.deepEqual(formatDelta(28.4, 'up'), { text: '+28%', arrow: 'up', tone: 'up' })
  assert.deepEqual(formatDelta(-46.2, 'down'), { text: '-46%', arrow: 'down', tone: 'down' })
  assert.deepEqual(formatDelta(0, 'flat'), { text: '持平', arrow: null, tone: 'flat' })
  assert.deepEqual(formatDelta(null, 'none'), { text: '—', arrow: null, tone: 'none' })

  assert.equal(formatSnapshotMmDd('2026-12-27'), '12-27')
  assert.equal(formatSnapshotMmDd('invalid'), '—')
})

test('filterTrendItems handles tabs, cadence, category, and GS-code search', () => {
  const items: TrendItem[] = makeValidSnapshot().trend_items

  const anomaly = filterTrendItems(items, { tab: 'anomaly', cadence: 'daily', query: '' })
  assert.deepEqual(
    anomaly.map((i) => i.pool_id),
    ['pool-b', 'pool-a', 'pool-c'],
  )

  const up = filterTrendItems(items, { tab: 'up', cadence: 'daily', query: '' })
  assert.deepEqual(
    up.map((i) => i.pool_id),
    ['pool-b', 'pool-a'],
  )

  const down = filterTrendItems(items, { tab: 'down', cadence: 'daily', query: '' })
  assert.deepEqual(
    down.map((i) => i.pool_id),
    ['pool-c'],
  )

  const stagnant = filterTrendItems(items, { tab: 'stagnant', cadence: 'daily', query: '' })
  assert.deepEqual(
    stagnant.map((i) => i.pool_id),
    ['pool-c'],
  )

  const waste = filterTrendItems(items, { tab: 'waste', cadence: 'daily', query: '' })
  assert.deepEqual(
    waste.map((i) => i.pool_id),
    ['pool-c'],
  )

  const allDaily = filterTrendItems(items, { tab: 'all', cadence: 'daily', query: '' })
  assert.equal(allDaily.length, 3)

  const allWeekly = filterTrendItems(items, { tab: 'all', cadence: 'weekly', query: '' })
  assert.equal(allWeekly.length, 4)

  const byCat = filterTrendItems(items, {
    tab: 'all',
    cadence: 'weekly',
    query: '',
    category: '茶基',
  })
  assert.deepEqual(
    byCat.map((i) => i.pool_id),
    ['pool-w'],
  )

  const byCode = filterTrendItems(items, { tab: 'all', cadence: 'weekly', query: 'gs-demo-04' })
  assert.deepEqual(
    byCode.map((i) => i.pool_id),
    ['pool-w'],
  )
})

test('computeSparkline locks minimum Y-span for flat series and computeComboChart flags waste', () => {
  const flat = computeSparkline(
    [
      { label: '一', value: 1.0, waste: 0 },
      { label: '二', value: 1.01, waste: 0 },
      { label: '三', value: 0.99, waste: 0 },
    ],
    1.0,
    180,
    44,
    6,
  )
  const ys = flat.points.map((p) => p.y)
  const ySpread = Math.max(...ys) - Math.min(...ys)
  assert.ok(ySpread < 4, `Expected calm flat line, got spread ${ySpread}`)

  const chart = computeComboChart(makeValidSnapshot().trend_items[0].series, {
    left: 40,
    right: 320,
    top: 28,
    bottom: 205,
  })
  assert.equal(chart.ticks.length, 4)
  assert.equal(chart.bars.length, 5)
  assert.equal(chart.bars[4].isLast, true)
  assert.equal(chart.bars[4].wasteLabel, '损0.2')
  assert.equal(chart.bars[0].wasteLabel, '')
})

test('parseReviewSnapshot allows null baseline_rate and sparkline avoids coercing null to zero', () => {
  const snap = makeValidSnapshot()
  snap.trend_items.push({
    pool_id: 'pool-null-base',
    gs_codes: ['GS-DEMO-05'],
    name: '无基线原料E',
    category: '辅料',
    is_core_category: true,
    cadence: 'daily',
    unit: '盒',
    stock_display: '现3盒',
    in_transit_display: '',
    daily_rate: 11,
    daily_rate_display: '11盒/天',
    baseline_rate: null,
    baseline_rate_display: '—',
    delta_pct: null,
    trend_dir: 'none',
    trend_eligible: false,
    days_left: 12,
    recent_waste: 0,
    flags: [],
    series: [
      { label: '一', value: 10, waste: 0 },
      { label: '二', value: 11, waste: 0 },
      { label: '三', value: 12, waste: 0 },
    ],
  })

  const parsed = parseReviewSnapshot(snap)
  assert.equal(parsed.ok, true)

  const anomalyIds = filterTrendItems(snap.trend_items, {
    tab: 'anomaly',
    cadence: 'daily',
    query: '',
  }).map((i) => i.pool_id)
  assert.equal(anomalyIds.includes('pool-null-base'), false)

  const allIds = filterTrendItems(snap.trend_items, {
    tab: 'all',
    cadence: 'daily',
    query: 'GS-DEMO-05',
  }).map((i) => i.pool_id)
  assert.deepEqual(allIds, ['pool-null-base'])

  const sp = computeSparkline(
    [
      { label: '一', value: 10, waste: 0 },
      { label: '二', value: 11, waste: 0 },
      { label: '三', value: 12, waste: 0 },
    ],
    null,
    180,
    44,
    6,
  )
  assert.equal(sp.baselineY, null)
  assert.ok(sp.yMin > 8, `Expected sparkline yMin to stay near data instead of 0, got ${sp.yMin}`)
  assert.ok(sp.points.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y)))
})

test('parseReviewSnapshot returns precise field-level diagnostics without leaking raw values', () => {
  const missingPoolId = makeValidSnapshot() as unknown as {
    trend_items: Record<string, unknown>[]
  }
  delete missingPoolId.trend_items[0].pool_id
  const r1 = parseReviewSnapshot(missingPoolId)
  assert.equal(r1.ok, false)
  if (!r1.ok) {
    assert.match(r1.reason, /trend_items\[0\]\.pool_id/)
    assert.match(r1.reason, /缺失/)
  }

  const badBase = makeValidSnapshot() as unknown as {
    trend_items: { baseline_rate: unknown }[]
  }
  badBase.trend_items[0].baseline_rate = 'secret_raw_val'
  const r2 = parseReviewSnapshot(badBase)
  assert.equal(r2.ok, false)
  if (!r2.ok) {
    assert.match(r2.reason, /trend_items\[0\]\.baseline_rate/)
    assert.match(r2.reason, /number\|null/)
    assert.match(r2.reason, /string/)
    assert.equal(r2.reason.includes('secret_raw_val'), false)
  }

  const badSeries = makeValidSnapshot() as unknown as {
    trend_items: { series: { value: unknown }[] }[]
  }
  badSeries.trend_items[0].series[0].value = '1.2'
  const r3 = parseReviewSnapshot(badSeries)
  assert.equal(r3.ok, false)
  if (!r3.ok) {
    assert.match(r3.reason, /trend_items\[0\]\.series\[0\]\.value/)
    assert.match(r3.reason, /number/)
    assert.match(r3.reason, /string/)
  }

  const badEnum = makeValidSnapshot() as unknown as {
    bakery_summary: { status: string }
  }
  badEnum.bakery_summary.status = 'invalid_secret'
  const r4 = parseReviewSnapshot(badEnum)
  assert.equal(r4.ok, false)
  if (!r4.ok) {
    assert.match(r4.reason, /bakery_summary\.status/)
    assert.equal(r4.reason.includes('invalid_secret'), false)
  }

  const missingCount = makeValidSnapshot() as unknown as {
    meta: { counts: Record<string, unknown> }
  }
  delete missingCount.meta.counts.urgent_restock
  const r5 = parseReviewSnapshot(missingCount)
  assert.equal(r5.ok, false)
  if (!r5.ok) {
    assert.match(r5.reason, /meta\.counts\.urgent_restock/)
    assert.match(r5.reason, /缺失/)
  }
})

test('readReviewSnapshot 清晰区分 unconfigured 与 missing 来源', () => {
  const unconf = readReviewSnapshot({ dataWorkDir: '', scriptDir: '' })
  assert.equal(unconf.ok, false)
  if (!unconf.ok) {
    assert.equal(unconf.code, 'unconfigured')
    assert.match(unconf.message, /尚未配置/)
  }
  const emptyDir = mkdtempSync(join(tmpdir(), 'hermes-rv-miss-'))
  try {
    const miss = readReviewSnapshot({ dataWorkDir: emptyDir, scriptDir: '' })
    assert.equal(miss.ok, false)
    if (!miss.ok) {
      assert.equal(miss.code, 'missing')
      assert.match(miss.message, /外部趋势刷新/)
    }
  } finally {
    rmSync(emptyDir, { recursive: true, force: true })
  }
})
