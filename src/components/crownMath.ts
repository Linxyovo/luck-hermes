export const TAU = Math.PI * 2
export const CROWN_INK = '#111315'
export const CROWN_RED = '#E11D48'
export const CROWN_GRAY = '#64748B'

export type CrownVariant = 'dashboard' | 'lock' | 'onboarding'
export type CrownIdleMode = 'tidal' | 'orbit' | 'harmonic'

export type CrownWirePoint = { x: number; y: number; z: number; a: number }
export type CrownWire = { layer: number; u: number; xy: CrownWirePoint[]; rim: boolean }
export type CrownTick = { angle: number; len: number; stroke: string; width: number; opacity: number }

export function clamp(v: number, a = 0, b = 1): number {
  return Math.min(b, Math.max(a, v))
}

// Control nets for each mirrored half (exact Crown.js geometry: 2 * (23 + 18) = 82 Bezier ribbons)
const NETS: readonly [readonly number[], readonly number[]][] = [
  [
    [0, -161, 14, -119, 45, -96, 82, -126, 163, -194, 133, -69, 211, -86, 270, -97, 254, -59, 229, -6, 202, 52, 137, 124, 0, 126],
    [0, -85, 46, -85, 80, -111, 114, -89, 146, -70, 179, -74, 197, -39, 213, -9, 208, 36, 183, 65, 158, 94, 87, 161, 0, 161],
  ],
  [
    [-217, -86, -274, -89, -236, 47, -136, 93, -35, 139, 153, 217, 204, 70, 238, -28, 171, -87, 74, -104],
    [-195, -36, -234, -5, -177, 87, -110, 131, -48, 172, 84, 72, 165, 55, 241, 39, 283, -112, 212, -83],
  ],
]

export const CROWN_WIRES: readonly CrownWire[] = (() => {
  const wires: CrownWire[] = []
  for (let layer = 0; layer < 2; layer++) {
    const [p, q] = NETS[layer]
    const n = layer ? 18 : 23
    for (const sign of [1, -1]) {
      for (let l = 0; l < n; l++) {
        const u = l / (n - 1)
        const xy: CrownWirePoint[] = []
        for (let j = 0; j < p.length; j += 2) {
          const x = sign * (p[j] + u * (q[j] - p[j])) * 0.592
          const y = (p[j + 1] + u * (q[j + 1] - p[j + 1])) * 0.639
          const a = Math.atan2(y, x)
          const z = (layer ? 23 : -14) + 18 * Math.sin(a + u * 1.25) + 10 * (u - 0.5)
          xy.push({ x, y, z, a })
        }
        wires.push({ layer, u, xy, rim: l === 0 || l === n - 1 })
      }
    }
  }
  return wires
})()

export const CROWN_TICKS: readonly CrownTick[] = Array.from({ length: 120 }, (_, j) => {
  const major = j % 10 === 0
  const mid = j % 5 === 0
  return {
    angle: j * 3,
    len: major ? 9 : mid ? 6 : 3.2,
    stroke: major ? CROWN_INK : CROWN_GRAY,
    width: major ? 1.3 : 0.85,
    opacity: major ? 0.69 : mid ? 0.55 : 0.34,
  }
})

export function crownDimensions(variant: CrownVariant): { body: number; outer: number } {
  if (variant === 'dashboard') return { body: 320, outer: 420 }
  return { body: 260, outer: 341.25 }
}

/**
 * Progress arc percentage: completed / (total - ignored).
 * Returns 0 (empty arc) when active denominator is 0.
 */
export function computeTaskProgressPct(done: number, total: number, ignored: number): number {
  const activeDenom = Math.max(0, total - ignored)
  if (activeDenom <= 0) return 0
  return clamp((done / activeDenom) * 100, 0, 100)
}

/**
 * First-order exponential hover tilt damping (time constant = 95ms, dt capped at 64ms).
 */
export function computeHoverDamping(current: number, target: number, dtMs: number): number {
  const k = 1 - Math.exp(-Math.min(Math.max(dtMs, 0), 64) / 95)
  return current + (target - current) * k
}

export function computeRippleRadius(q: number): number {
  const a = clamp(q)
  return 18 + 182 * (1 - Math.pow(1 - a, 3))
}

export function computeRippleAlpha(q: number): number {
  const a = clamp(q)
  return Math.pow(1 - a, 1.55)
}

export function computeRippleBounce(q: number): number {
  if (q < 0) return 0
  return Math.exp(-5 * q) * Math.sin(q * TAU * 1.65)
}

/**
 * Lock-screen keystroke half-sine pulse over 160ms.
 */
export function computeKeyPulse(elapsedMs: number): number {
  if (elapsedMs < 0 || elapsedMs >= 160) return 0
  return Math.sin((elapsedMs / 160) * Math.PI)
}

/**
 * Unlock success curve (420ms total):
 * - expand: cubic ease-out 0 -> 1 over 420ms (drives +4% crown expansion)
 * - opacity: holds 1.0 for first 90ms, then fades out quadratically over remaining 330ms
 */
export function computeUnlockProgress(elapsedMs: number): { expand: number; opacity: number } {
  const t = Math.max(0, elapsedMs)
  const p = clamp(t / 420)
  const expand = 1 - Math.pow(1 - p, 3)
  if (t <= 90) return { expand, opacity: 1 }
  const fadeU = clamp((t - 90) / 330)
  return { expand, opacity: Math.max(0, 1 - fadeU * fadeU) }
}

export function nextIdleMode(mode: CrownIdleMode): CrownIdleMode {
  return mode === 'tidal' ? 'orbit' : mode === 'orbit' ? 'harmonic' : 'tidal'
}

export function resolveTargetFps(flags: {
  interactive: boolean
  orbitWeight: number
}): number {
  if (flags.interactive) return 60
  if (flags.orbitWeight > 0.05) return 30
  return 24
}
