import type { DeliveryCycle } from './types'

export const DEFAULT_DELIVERY_DAYS = [1, 3, 5] as const
export const DEFAULT_LEAD_DAYS = 2
export const WEEKDAY_LABELS = ['一', '二', '三', '四', '五', '六', '日'] as const

/**
 * Strictly normalize arrival weekdays (1=Mon .. 7=Sun).
 * Fail-Closed: rejects non-arrays, empty selections, non-integers, or out-of-range values.
 */
export function normalizeDeliveryDays(input: unknown): number[] {
  if (!Array.isArray(input) || input.length === 0) {
    throw Error('每周到货日至少选择 1 天（1–7 对应周一至周日）')
  }
  const seen = new Set<number>()
  for (const item of input) {
    if (typeof item !== 'number' || !Number.isInteger(item) || item < 1 || item > 7) {
      throw Error('到货日仅支持 1–7 的整数（周一至周日）')
    }
    seen.add(item)
  }
  return [...seen].sort((a, b) => a - b)
}

export function normalizeLeadDays(input: unknown): number {
  if (input === undefined || input === null) return DEFAULT_LEAD_DAYS
  if (typeof input !== 'number' || !Number.isInteger(input) || input < 1 || input > 7) {
    throw Error('订货提前期须为 1–7 天的整数')
  }
  return input
}

export function deliveryDaysFromLegacyCycle(cycle?: DeliveryCycle): number[] {
  if (cycle === 'two_per_week') return [2, 5]
  if (cycle === 'daily') return [1, 2, 3, 4, 5, 6, 7]
  return [1, 3, 5]
}

export function legacyCycleFromDeliveryDays(days: readonly number[]): DeliveryCycle {
  const clean = normalizeDeliveryDays([...days])
  if (clean.length === 7) return 'daily'
  if (clean.length <= 2) return 'two_per_week'
  return 'three_per_week'
}

export function resolveDeliveryDays(input?: {
  deliveryDays?: readonly number[]
  deliveryCycle?: DeliveryCycle
}): number[] {
  if (input?.deliveryDays && input.deliveryDays.length > 0) {
    return normalizeDeliveryDays([...input.deliveryDays])
  }
  return deliveryDaysFromLegacyCycle(input?.deliveryCycle)
}

export function formatDeliverySummary(daysInput: readonly number[]): string {
  const days = normalizeDeliveryDays([...daysInput])
  const count = days.length
  if (count === 7) return '每日配送 · 周一至周日到货'
  const contiguous =
    count >= 3 && days.every((d, i) => i === 0 || d === days[i - 1] + 1)
  if (contiguous) {
    const start = WEEKDAY_LABELS[days[0] - 1]
    const end = WEEKDAY_LABELS[days[count - 1] - 1]
    return `每周 ${count} 配 · 周${start}至周${end}到货`
  }
  const joined = days.map((d) => WEEKDAY_LABELS[d - 1]).join('/')
  return `每周 ${count} 配 · 周${joined}到货`
}

/**
 * Compute natural coverage days from each arrival weekday until the next arrival weekday.
 * Example: [1,2,3,4,5,6] -> {1:1, 2:1, 3:1, 4:1, 5:1, 6:2}; [1,3,5] -> {1:2, 3:2, 5:3}.
 */
export function computeCoverageDays(daysInput: readonly number[]): Record<number, number> {
  const days = normalizeDeliveryDays([...daysInput])
  const out: Record<number, number> = {}
  for (let i = 0; i < days.length; i++) {
    const cur = days[i]
    const next = days[(i + 1) % days.length]
    const gap = (next - cur + 7) % 7
    out[cur] = gap === 0 ? 7 : gap
  }
  return out
}

/**
 * Compute corresponding order weekday (1..7) for each arrival weekday given leadDays (default T+2).
 * Example: arrival Monday (1) with leadDays=2 -> order Saturday (6).
 */
export function computeOrderDays(
  daysInput: readonly number[],
  leadDays = DEFAULT_LEAD_DAYS,
): Record<number, number> {
  const days = normalizeDeliveryDays([...daysInput])
  const lead = normalizeLeadDays(leadDays)
  const out: Record<number, number> = {}
  for (const arrival of days) {
    const orderDay = ((((arrival - lead - 1) % 7) + 7) % 7) + 1
    out[arrival] = orderDay
  }
  return out
}
