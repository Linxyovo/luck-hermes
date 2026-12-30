import { useEffect, useRef, useState } from 'react'
import {
  CROWN_INK,
  CROWN_RED,
  CROWN_TICKS,
  CROWN_WIRES,
  TAU,
  clamp,
  computeHoverDamping,
  computeKeyPulse,
  computeRippleAlpha,
  computeRippleBounce,
  computeRippleRadius,
  computeUnlockProgress,
  crownDimensions,
  nextIdleMode,
  resolveTargetFps,
  type CrownIdleMode,
  type CrownVariant,
} from './crownMath'
import './crown-pulse.css'

export type CrownPulseState = 'normal' | 'active' | 'alert'
export type CrownPulsePhase = 'idle' | 'waiting' | 'entering' | 'unlocking'

type Props = {
  variant?: CrownVariant
  progress?: number | null
  state?: CrownPulseState
  size?: 'md' | 'lg'
  phase?: CrownPulsePhase
  spinning?: boolean
  keyPulseSeq?: number
  onDoubleTrigger?: () => void
  className?: string
}

function polar(a: number, r: number): [number, number] {
  return [r * Math.cos(a), r * Math.sin(a)]
}

function lineArc(
  c: CanvasRenderingContext2D,
  r: number,
  start: number,
  length: number,
  col: string,
  w: number,
  opacity = 1,
) {
  c.globalAlpha = opacity
  c.strokeStyle = col
  c.lineWidth = w
  c.beginPath()
  c.arc(0, 0, r, start, start + length)
  c.stroke()
  c.globalAlpha = 1
}

function dot(
  c: CanvasRenderingContext2D,
  x: number,
  y: number,
  r: number,
  color: string | CanvasGradient,
  a = 1,
) {
  c.globalAlpha = a
  c.beginPath()
  c.arc(x, y, r, 0, TAU)
  c.fillStyle = color
  c.fill()
  c.globalAlpha = 1
}

function aura(
  c: CanvasRenderingContext2D,
  x: number,
  y: number,
  r: number,
  col: string,
  opacity: number,
) {
  const grad = c.createRadialGradient(x, y, 0, x, y, r)
  grad.addColorStop(0, col)
  grad.addColorStop(1, col + '00')
  dot(c, x, y, r, grad, opacity)
}

function trail(
  c: CanvasRenderingContext2D,
  r: number,
  a: number,
  len: number,
  col: string,
  width: number,
  opacity: number,
) {
  for (let n = 0; n < 36; n++) {
    const u = (n + 1) / 36
    lineArc(c, r, a - len + (n * len) / 36, len / 36 + 0.001, col, width * (0.3 + 0.7 * u), opacity * u * u)
  }
}

function spark(
  c: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  belly: number,
  fill: string,
) {
  c.save()
  c.translate(x, y)
  c.fillStyle = fill
  c.beginPath()
  c.moveTo(-w, 0)
  c.bezierCurveTo(-belly, -1, -1, -belly, 0, -h)
  c.bezierCurveTo(1, -belly, belly, -1, w, 0)
  c.bezierCurveTo(belly, 1, 1, belly, 0, h)
  c.bezierCurveTo(-1, belly, -1, 1, -w, 0)
  c.closePath()
  c.fill()
  c.restore()
}

function scaleCanvas(
  el: HTMLCanvasElement,
  px: number,
  units: number,
): CanvasRenderingContext2D | null {
  const dpr = Math.min(window.devicePixelRatio || 1, 2)
  const targetPx = Math.round(px * dpr)
  if (el.width !== targetPx || el.height !== targetPx) {
    el.width = targetPx
    el.height = targetPx
  }
  const ctx = el.getContext('2d')
  if (!ctx) return null
  const scale = el.width / units
  ctx.setTransform(scale, 0, 0, scale, el.width / 2, el.height / 2)
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  return ctx
}

type PaintInput = {
  t: number
  orbit: number
  harmonic: number
  x: number
  y: number
  ripple: number
  spin: number
  spinTime: number
  key: number
  verifying: boolean
  verifyTime: number
  success: number
  entering: number
  rest: boolean
  alert: boolean
}

/**
 * Declarative React + Canvas 2D + SVG port of Crown.js & Crown-Motion.md.
 * Zero innerHTML, zero third-party animation libraries, exact 82-wire dual-net geometry,
 * 120-tick SVG bezel, 3 cycling idle modes, 3 dashboard interactions, lock-screen cues,
 * reduced-motion static repaint, and 0 fps background-tab pause.
 */
export function CrownPulseCore({
  variant = 'dashboard',
  progress = null,
  state = 'normal',
  size,
  phase = 'idle',
  spinning = false,
  keyPulseSeq = 0,
  onDoubleTrigger,
  className = '',
}: Props) {
  const effectiveVariant: CrownVariant = variant ?? (size === 'lg' ? 'lock' : 'dashboard')
  const { body: bodyPx, outer: outerPx } = crownDimensions(effectiveVariant)
  const isLockPlate = effectiveVariant !== 'dashboard'
  const safeProgress =
    effectiveVariant === 'dashboard' && typeof progress === 'number' && Number.isFinite(progress)
      ? clamp(progress, 0, 100)
      : null

  const hostRef = useRef<HTMLDivElement>(null)
  const wireRef = useRef<HTMLCanvasElement>(null)
  const fxRef = useRef<HTMLCanvasElement>(null)
  const [idleLabel, setIdleLabel] = useState<CrownIdleMode>('tidal')

  // Mutable animation engine state (zero React re-renders per frame)
  const engineRef = useRef({
    visibleTime: 0,
    idleMode: 'tidal' as CrownIdleMode,
    idleSwitchAt: 0,
    orbitW: 0,
    harmonicW: 0,
    targetX: 0,
    targetY: 0,
    curX: 0,
    curY: 0,
    rippleStart: -1,
    spinW: 0,
    spinActive: spinning,
    spinTime: 0,
    keyPulseStart: -1,
    phase: phase as CrownPulsePhase,
    phaseSince: 0,
    alert: state === 'alert',
    reduced: false,
    repaintStatic: null as (() => void) | null,
  })

  useEffect(() => {
    const st = engineRef.current
    st.alert = state === 'alert'
    if (st.reduced) st.repaintStatic?.()
  }, [state])

  useEffect(() => {
    const st = engineRef.current
    if (st.phase !== phase) {
      st.phase = phase
      st.phaseSince = st.visibleTime
      if (st.reduced) st.repaintStatic?.()
    }
  }, [phase])

  useEffect(() => {
    const st = engineRef.current
    st.spinActive = spinning
    if (st.reduced) st.repaintStatic?.()
  }, [spinning])

  useEffect(() => {
    if (keyPulseSeq <= 0) return
    const st = engineRef.current
    // Fast typing restarts the single 160ms half-sine pulse without stacking
    st.keyPulseStart = st.visibleTime
    if (st.reduced) st.repaintStatic?.()
  }, [keyPulseSeq])

  useEffect(() => {
    const wireCanvas = wireRef.current
    const fxCanvas = fxRef.current
    if (!wireCanvas || !fxCanvas) return

    const buf = new Float32Array(26)
    let wireCtx = scaleCanvas(wireCanvas, bodyPx, 320)
    let fxCtx = scaleCanvas(fxCanvas, outerPx, 420)
    if (!wireCtx || !fxCtx) return

    const makeInk = (ctx: CanvasRenderingContext2D, isAlert: boolean) => {
      const g = ctx.createLinearGradient(-150, -60, 145, 70)
      if (isAlert) {
        g.addColorStop(0, '#7F1D1D')
        g.addColorStop(0.25, '#9F1239')
        g.addColorStop(0.5, '#BE123C')
        g.addColorStop(0.75, '#9F1239')
        g.addColorStop(1, '#7F1D1D')
      } else {
        g.addColorStop(0, '#404857')
        g.addColorStop(0.23, CROWN_INK)
        g.addColorStop(0.48, '#47515E')
        g.addColorStop(0.72, CROWN_INK)
        g.addColorStop(1, '#364050')
      }
      return g
    }

    let inkNormal = makeInk(wireCtx, false)
    let inkAlert = makeInk(wireCtx, true)
    let lastDpr = Math.min(window.devicePixelRatio || 1, 2)

    const ensureScale = () => {
      const curDpr = Math.min(window.devicePixelRatio || 1, 2)
      if (curDpr !== lastDpr) {
        lastDpr = curDpr
        wireCtx = scaleCanvas(wireCanvas, bodyPx, 320)
        fxCtx = scaleCanvas(fxCanvas, outerPx, 420)
        if (wireCtx) {
          inkNormal = makeInk(wireCtx, false)
          inkAlert = makeInk(wireCtx, true)
        }
      }
    }

    const paint = (o: PaintInput) => {
      if (!wireCtx || !fxCtx) return
      ensureScale()
      const c = wireCtx
      const e = fxCtx
      const h = Math.min(1, Math.hypot(o.x, o.y))
      const ang = Math.atan2(o.y, o.x)
      const phi = (o.t * TAU) / 5600
      const breath = o.rest ? 0 : Math.sin(phi)
      const wave = (o.t * TAU) / 8400
      const expand = computeRippleBounce(o.ripple)
      const pulse = o.verifying ? 0.5 - 0.5 * Math.cos((o.verifyTime * TAU) / 1000) : 0
      const enterFactor = clamp(o.entering)
      const focus =
        0.92 +
        0.08 * breath +
        0.18 * h +
        0.1 * o.key +
        0.12 * pulse +
        0.2 * expand +
        0.14 * o.spin +
        0.15 * o.success +
        0.17 * enterFactor
      const zoom =
        1 +
        0.016 * breath +
        0.042 * expand +
        0.012 * o.key -
        0.065 * o.spin +
        0.015 * pulse +
        Math.min(0.04, 0.04 * o.success) -
        0.12 * enterFactor
      const pitch = -o.y * 0.10472
      const yaw = o.x * 0.13963
      const sy = Math.sin(yaw)
      const cy = Math.cos(yaw)
      const sp = Math.sin(pitch)
      const cp = Math.cos(pitch)

      c.clearRect(-161, -161, 322, 322)
      e.clearRect(-211, -211, 422, 422)

      c.save()
      c.rotate(0.016 * breath - 0.052 * o.x)
      c.scale(
        zoom * (1 - 0.043 * h - 0.041 * o.harmonic - 0.042 * Math.max(0, expand)),
        zoom,
      )
      c.translate(o.x * 2, 5 + o.y * 3)
      c.strokeStyle = o.alert ? inkAlert : inkNormal

      let apexX = 0
      let apexY = 0
      for (const wire of CROWN_WIRES) {
        const { layer, u, xy, rim } = wire
        c.lineWidth = rim ? 0.94 : layer ? 0.57 : 0.61
        c.globalAlpha = (layer ? 0.47 : 0.69) * (0.8 + 0.2 * Math.cos(u * TAU))
        let j = 0
        for (const p of xy) {
          const a = p.a
          const X =
            p.x +
            o.harmonic * 8 * Math.sin(3 * a + wave + u * TAU) +
            1.9 * breath * (2 * u - 1) * Math.cos(a)
          const Y =
            p.y +
            o.harmonic * 12 * Math.sin(4 * a - wave + u * TAU) +
            2.8 * breath * (2 * u - 1) * Math.sin(a)
          const xx = X * cy + p.z * sy
          const zz = -X * sy + p.z * cy
          const yy = Y * cp - zz * sp
          const z = Y * sp + zz * cp
          const f = 1 / (1 - (z * h) / 580)
          buf[j++] = xx * f
          buf[j++] = yy * f
        }
        if (!layer && u === 0) {
          apexX = buf[0]
          apexY = buf[1]
        }
        c.beginPath()
        c.moveTo(buf[0], buf[1])
        for (let k = 2; k < xy.length * 2; k += 6) {
          c.bezierCurveTo(buf[k], buf[k + 1], buf[k + 2], buf[k + 3], buf[k + 4], buf[k + 5])
        }
        c.stroke()
      }

      c.globalAlpha = 1
      c.save()
      c.translate(apexX, apexY)
      c.beginPath()
      c.moveTo(0, 0)
      c.quadraticCurveTo(2, -10, 10, -13)
      c.quadraticCurveTo(2, -15, 0, -26)
      c.quadraticCurveTo(-2, -15, -10, -13)
      c.quadraticCurveTo(-2, -10, 0, 0)
      c.strokeStyle = o.alert ? CROWN_RED : CROWN_INK
      c.lineWidth = 1.05
      c.stroke()
      c.restore()
      c.restore()

      // Center starflare + single radial gradient aura (no blur filter)
      c.save()
      c.translate(o.x * 10, o.y * 8)
      aura(c, 0, 0, 58 * focus, CROWN_RED, 0.088 + 0.06 * h + 0.04 * o.key + 0.04 * pulse)
      c.globalAlpha = 0.94 + 0.06 * breath
      spark(c, 0, 0, 79 * focus, 46 * focus, 4.6, CROWN_RED)
      spark(c, 0, 0, 22 * focus, 14 * focus, 1.35, '#FFFFFF')
      if (o.harmonic > 0.01) {
        for (let k = 0; k < 4; k++) {
          const twinkle = o.rest ? 0.78 : 0.64 + 0.34 * Math.sin(4 * wave + (k * Math.PI) / 2)
          c.globalAlpha = o.harmonic * twinkle
          spark(c, (k % 2 ? 1 : -1) * 47, (k < 2 ? -1 : 1) * 23, 5.8, 5.8, 1.15, CROWN_RED)
        }
      }
      c.restore()

      // Outer FX layer: orbital sweep, hover guide arc, click ripple, sync spin
      if (o.orbit > 0.001) {
        const baseA = (o.t * TAU) / 12000 - 0.6
        for (const [a, col] of [
          [baseA, CROWN_INK] as const,
          [baseA + Math.PI, CROWN_RED] as const,
        ]) {
          if (!o.rest) {
            trail(e, 193, a, 1.04, col, 2.4, o.orbit * 0.72)
          }
          const [px, py] = polar(a, 193)
          aura(e, px, py, 13, col, o.orbit * 0.16)
          dot(e, px, py, 3.7, col, o.orbit)
        }
      }

      if (h > 0.01) {
        lineArc(e, 203, ang - 0.38, 0.76, CROWN_RED, 1.45, h)
        const [gx, gy] = polar(ang, 203)
        dot(e, gx, gy, 4, '#FFFFFF', h)
        dot(e, gx, gy, 2.55, CROWN_RED, h)
      }

      if (o.ripple >= 0) {
        const a = clamp(o.ripple)
        const r = computeRippleRadius(a)
        const m = clamp(a / 0.65)
        const col = `rgb(${Math.round(225 - 208 * m)},${Math.round(29 - 10 * m)},${Math.round(72 - 51 * m)})`
        lineArc(e, r, 0, TAU, col, 1.7 - a, computeRippleAlpha(a))
      }

      if (o.spin > 0.001) {
        const a = (o.spinTime * TAU) / 880
        for (const [rr, off, len, col] of [
          [186 - 21 * o.spin, 0, 3.8, CROWN_INK] as const,
          [176 - 28 * o.spin, Math.PI, 2.6, CROWN_RED] as const,
        ]) {
          trail(e, rr, a + off, len, col, 2.4, o.spin)
          const [sx, sy] = polar(a + off, rr)
          dot(e, sx, sy, 2.4, col, o.spin)
        }
      }
    }

    const reducedQuery = window.matchMedia?.('(prefers-reduced-motion: reduce)')
    const st = engineRef.current
    st.reduced = Boolean(reducedQuery?.matches)

    const paintStatic = () => {
      paint({
        t: 0,
        orbit: st.idleMode === 'orbit' ? 1 : 0,
        harmonic: st.idleMode === 'harmonic' ? 1 : 0,
        x: 0,
        y: 0,
        ripple: -1,
        spin: 0,
        spinTime: 0,
        key: 0,
        verifying: false,
        verifyTime: 0,
        success: 0,
        entering: 0,
        rest: true,
        alert: st.alert,
      })
    }
    st.repaintStatic = paintStatic

    let rafId = 0
    let lastRafTs = 0
    let frameAcc = 0

    const stopLoop = () => {
      if (rafId) {
        cancelAnimationFrame(rafId)
        rafId = 0
      }
      lastRafTs = 0
      frameAcc = 0
    }

    const tick = (now: number) => {
      if (document.visibilityState === 'hidden' || st.reduced) {
        stopLoop()
        return
      }
      const rawDt = lastRafTs ? now - lastRafTs : 16
      lastRafTs = now
      const dt = Math.min(Math.max(rawDt, 0), 64)

      const rippleActive = st.rippleStart >= 0 && st.visibleTime - st.rippleStart < 680
      const keyActive = st.keyPulseStart >= 0 && st.visibleTime - st.keyPulseStart < 160
      const hoverMoving =
        Math.hypot(st.curX - st.targetX, st.curY - st.targetY) > 0.004 ||
        Math.hypot(st.targetX, st.targetY) > 0.004
      const interactive =
        hoverMoving ||
        rippleActive ||
        keyActive ||
        st.spinActive ||
        st.spinW > 0.005 ||
        st.phase !== 'idle'

      const fps = resolveTargetFps({ interactive, orbitWeight: st.orbitW })
      const interval = 1000 / fps
      frameAcc += dt
      if (frameAcc + 0.5 < interval) {
        rafId = requestAnimationFrame(tick)
        return
      }
      const stepDt = frameAcc
      frameAcc = frameAcc % interval
      st.visibleTime += stepDt

      // Auto-cycle idle mode every 18s when idle
      if (effectiveVariant !== 'onboarding' && st.visibleTime - st.idleSwitchAt >= 18000 && !st.spinActive) {
        st.idleMode = nextIdleMode(st.idleMode)
        st.idleSwitchAt = st.visibleTime
        setIdleLabel(st.idleMode)
      }

      // Smooth 420ms blend toward active idle mode weights
      const blendRate = clamp(stepDt / 420)
      const targetOrbit = st.idleMode === 'orbit' ? 1 : 0
      const targetHarm = st.idleMode === 'harmonic' ? 1 : 0
      st.orbitW += (targetOrbit - st.orbitW) * blendRate
      st.harmonicW += (targetHarm - st.harmonicW) * blendRate

      // Hover tilt 95ms exponential damping
      st.curX = computeHoverDamping(st.curX, st.targetX, stepDt)
      st.curY = computeHoverDamping(st.curY, st.targetY, stepDt)

      // Spin 180ms gather / 220ms release
      if (st.spinActive) {
        st.spinW = Math.min(1, st.spinW + stepDt / 180)
        st.spinTime += stepDt
      } else if (st.spinW > 0) {
        st.spinW = Math.max(0, st.spinW - stepDt / 220)
        st.spinTime += stepDt
      }

      let ripple = -1
      if (st.rippleStart >= 0) {
        const q = (st.visibleTime - st.rippleStart) / 680
        if (q >= 1) st.rippleStart = -1
        else ripple = q
      }

      let keyVal = 0
      if (st.keyPulseStart >= 0) {
        const elapsed = st.visibleTime - st.keyPulseStart
        if (elapsed >= 160) st.keyPulseStart = -1
        else keyVal = computeKeyPulse(elapsed)
      }

      const phaseElapsed = Math.max(0, st.visibleTime - st.phaseSince)
      const verifying = st.phase === 'waiting'
      const entering = st.phase === 'entering' ? 1 - Math.pow(1 - clamp(phaseElapsed / 260), 3) : 0
      const unlockState = st.phase === 'unlocking' ? computeUnlockProgress(phaseElapsed) : null

      if (hostRef.current) {
        hostRef.current.style.opacity = unlockState ? String(unlockState.opacity) : '1'
      }

      paint({
        t: st.visibleTime,
        orbit: st.orbitW,
        harmonic: st.harmonicW,
        x: st.curX,
        y: st.curY,
        ripple,
        spin: st.spinW,
        spinTime: st.spinTime,
        key: keyVal,
        verifying,
        verifyTime: phaseElapsed,
        success: unlockState ? unlockState.expand : 0,
        entering,
        rest: false,
        alert: st.alert,
      })

      rafId = requestAnimationFrame(tick)
    }

    const syncPlayback = () => {
      if (st.reduced) {
        stopLoop()
        paintStatic()
        return
      }
      if (document.visibilityState === 'hidden') {
        stopLoop()
        return
      }
      if (!rafId) {
        lastRafTs = 0
        rafId = requestAnimationFrame(tick)
      }
    }

    const onReducedChange = (ev: MediaQueryListEvent) => {
      st.reduced = ev.matches
      syncPlayback()
    }

    document.addEventListener('visibilitychange', syncPlayback)
    reducedQuery?.addEventListener?.('change', onReducedChange)
    syncPlayback()

    return () => {
      stopLoop()
      st.repaintStatic = null
      document.removeEventListener('visibilitychange', syncPlayback)
      reducedQuery?.removeEventListener?.('change', onReducedChange)
    }
  }, [bodyPx, outerPx, effectiveVariant])

  function handlePointerMove(e: React.PointerEvent<HTMLDivElement>) {
    if (effectiveVariant !== 'dashboard') return
    const st = engineRef.current
    if (st.reduced) return
    const rect = e.currentTarget.getBoundingClientRect()
    const cx = rect.left + rect.width / 2
    const cy = rect.top + rect.height / 2
    const radius = Math.max(1, rect.width / 2)
    let nx = (e.clientX - cx) / radius
    let ny = (e.clientY - cy) / radius
    const mag = Math.hypot(nx, ny)
    if (mag > 1) {
      nx /= mag
      ny /= mag
    }
    st.targetX = nx
    st.targetY = ny
  }

  function handlePointerLeave() {
    engineRef.current.targetX = 0
    engineRef.current.targetY = 0
  }

  function handleClick() {
    if (effectiveVariant !== 'dashboard') return
    const st = engineRef.current
    st.idleMode = nextIdleMode(st.idleMode)
    st.idleSwitchAt = st.visibleTime
    setIdleLabel(st.idleMode)
    if (st.reduced) {
      st.repaintStatic?.()
      return
    }
    st.rippleStart = st.visibleTime
  }

  function handleDoubleClick() {
    if (effectiveVariant !== 'dashboard') return
    onDoubleTrigger?.()
  }

  return (
    <div
      ref={hostRef}
      className={`crownPulseCore variant-${effectiveVariant} ${state} ${phase} ${className}`.trim()}
      style={{ '--crown-body': `${bodyPx}px`, '--crown-outer': `${outerPx}px` } as React.CSSProperties}
      data-variant={effectiveVariant}
      data-idle={idleLabel}
      data-state={state}
      data-phase={phase}
      onPointerMove={handlePointerMove}
      onPointerLeave={handlePointerLeave}
      onClick={handleClick}
      onDoubleClick={handleDoubleClick}
      aria-hidden={effectiveVariant !== 'dashboard'}
    >
      <svg aria-hidden="true" className="crownPlate" viewBox="-210 -210 420 420" fill="none">
        {isLockPlate ? (
          <circle
            r={193}
            stroke="#E6E8EC"
            strokeWidth={1.2}
            strokeDasharray="245 58.164"
            transform="rotate(8.6)"
          />
        ) : (
          <>
            <circle r={193} stroke="#E6E8EC" strokeWidth={3.5} />
            {safeProgress !== null && safeProgress > 0 && (
              <circle
                data-progress="true"
                r={193}
                pathLength={100}
                stroke={CROWN_INK}
                strokeWidth={4}
                strokeLinecap="round"
                strokeDasharray={`${safeProgress} 100`}
                transform="rotate(-90)"
              />
            )}
          </>
        )}
        <g opacity={isLockPlate ? 0.68 : 1}>
          {CROWN_TICKS.map((tk) => (
            <path
              key={tk.angle}
              d={`M0 -183v${tk.len}`}
              transform={`rotate(${tk.angle})`}
              stroke={tk.stroke}
              strokeWidth={tk.width}
              opacity={tk.opacity}
            />
          ))}
        </g>
      </svg>
      <canvas ref={wireRef} className="crownWire" />
      <canvas ref={fxRef} className="crownFx" />
    </div>
  )
}
