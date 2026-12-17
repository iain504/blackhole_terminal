// v2.12.67 — ICT (Inner Circle Trader) zone detection for the CHART overlay.
// Pure, client-safe geometry over OHLC bars — no store, no fetch, no clock
// side effects (the ET wall clock only enters through `etMinutesOfDay` on bar
// timestamps for the Silver Bullet window bands).
//
// Zone kinds (all drawn on the PRICE pane by ChartPanel):
//   fvg  — Fair Value Gap: 3-candle displacement imbalance (the retrace magnet
//          the Silver Bullet enters on). Bull = demand imbalance up, bear =
//          supply down. Status honest: open / mitigated / filled.
//   ob   — Order Block: the last opposing candle before a displacement leg
//          that breaks the short-term high/low (institutional footprint).
//   liq  — Liquidity pools: BSL (buy-side, resting stops ABOVE price at
//          equal highs / swing highs) and SSL (sell-side, BELOW at equal
//          lows / swing lows) — the targets ICT raids.
//   pd   — Premium / Discount: the dealing range split at equilibrium (50%).
//          Premium (above EQ) = sell zone, discount (below EQ) = buy zone.
//   ote  — Optimal Trade Entry: the 62–79% retracement band of the latest
//          significant swing leg (Fibonacci 0.62–0.79 ICT pocket).
//   sb   — Silver Bullet time windows in ET (New York clock):
//          London Open 03:00–04:00 · AM 10:00–11:00 · PM 14:00–15:00.
//          Rendered as vertical time bands, not price bands.
import type { Bar } from './market-types'
import { etMinutesOfDay } from './sessions'

export type IctZoneKind = 'fvg' | 'ob' | 'liq' | 'pd' | 'ote' | 'sb'
export type IctSide = 'bull' | 'bear' | 'neutral'

export interface IctZone {
  kind: IctZoneKind
  side: IctSide
  /** price band top/bottom — 0/0 for `sb` (a TIME band rendered full-height) */
  top: number
  bottom: number
  /** UTC seconds the zone anchors at (zone paints from here → right edge) */
  startTime: number
  /** null → extend to the chart's right edge (open zone) */
  endTime: number | null
  /** short chip label, e.g. "FVG ▲" / "BSL ×2" / "EQ 50%" / "SB AM" */
  label: string
  /** longer hover/explanation text used for accessibility + tooltips */
  tip: string
  status?: 'open' | 'mitigated' | 'filled'
}

export interface IctZoneOpts {
  /** how many trailing bars the FVG/OB scanners walk (default 240) */
  lookback?: number
  /** max zones kept per kind (default 4; OB 2 per side) */
  maxPerKind?: number
  /** dealing-range window for premium/discount (default 120) */
  pdLookback?: number
}

export const ICT_ZONE_LABELS: Record<IctZoneKind, string> = {
  fvg: 'FVG — Fair Value Gap',
  ob: 'OB — Order Block',
  liq: 'BSL/SSL — Liquidity pools',
  pd: 'Premium / Discount (EQ)',
  ote: 'OTE — Optimal Trade Entry 62–79%',
  sb: 'Silver Bullet windows (ET)',
}

/** One dot color per kind — used by the toolbar popover switches. */
export const ICT_ZONE_DOT: Record<IctZoneKind, string> = {
  fvg: '#10b981',
  ob: '#34d399',
  liq: '#f43f5e',
  pd: '#fbbf24',
  ote: '#a78bfa',
  sb: '#a1a1aa',
}

/** Canvas-ready colors per kind × side (dark-chart tuned).
 *  fill = zone wash · border = outline/dashes · text = label ink. */
export interface IctZoneColor {
  fill: string
  border: string
  text: string
}
export const ICT_ZONE_COLORS: Record<IctZoneKind, Record<IctSide, IctZoneColor>> = {
  fvg: {
    bull: { fill: 'rgba(16,185,129,0.13)', border: 'rgba(16,185,129,0.45)', text: '#6ee7b7' },
    bear: { fill: 'rgba(244,63,94,0.13)', border: 'rgba(244,63,94,0.45)', text: '#fda4af' },
    neutral: { fill: 'rgba(16,185,129,0.13)', border: 'rgba(16,185,129,0.45)', text: '#6ee7b7' },
  },
  ob: {
    bull: { fill: 'rgba(52,211,153,0.10)', border: 'rgba(52,211,153,0.55)', text: '#6ee7b7' },
    bear: { fill: 'rgba(251,113,133,0.10)', border: 'rgba(251,113,133,0.55)', text: '#fda4af' },
    neutral: { fill: 'rgba(52,211,153,0.10)', border: 'rgba(52,211,153,0.55)', text: '#6ee7b7' },
  },
  liq: {
    bull: { fill: 'rgba(16,185,129,0.10)', border: 'rgba(16,185,129,0.6)', text: '#6ee7b7' },
    bear: { fill: 'rgba(244,63,94,0.10)', border: 'rgba(244,63,94,0.6)', text: '#fda4af' },
    neutral: { fill: 'rgba(244,63,94,0.10)', border: 'rgba(244,63,94,0.6)', text: '#fda4af' },
  },
  pd: {
    bull: { fill: 'rgba(16,185,129,0.05)', border: 'rgba(16,185,129,0.25)', text: '#6ee7b7' },
    bear: { fill: 'rgba(244,63,94,0.05)', border: 'rgba(244,63,94,0.25)', text: '#fda4af' },
    neutral: { fill: 'rgba(0,0,0,0)', border: 'rgba(251,191,36,0.6)', text: '#fbbf24' },
  },
  ote: {
    bull: { fill: 'rgba(167,139,250,0.14)', border: 'rgba(167,139,250,0.5)', text: '#c4b5fd' },
    bear: { fill: 'rgba(167,139,250,0.14)', border: 'rgba(167,139,250,0.5)', text: '#c4b5fd' },
    neutral: { fill: 'rgba(167,139,250,0.14)', border: 'rgba(167,139,250,0.5)', text: '#c4b5fd' },
  },
  sb: {
    bull: { fill: 'rgba(113,113,122,0.08)', border: 'rgba(113,113,122,0.3)', text: '#d4d4d8' },
    bear: { fill: 'rgba(113,113,122,0.08)', border: 'rgba(113,113,122,0.3)', text: '#d4d4d8' },
    neutral: { fill: 'rgba(113,113,122,0.08)', border: 'rgba(113,113,122,0.3)', text: '#d4d4d8' },
  },
}

/** The three one-hour Silver Bullet windows, ET minutes-of-day — ICT's own
 *  New York clock: london-open 03:00–04:00 · am 10:00–11:00 · pm 14:00–15:00. */
const SB_WINDOWS: { kind: 'london-open' | 'am' | 'pm'; start: number; end: number; tag: string }[] = [
  { kind: 'london-open', start: 3 * 60, end: 4 * 60, tag: 'SB LDN' },
  { kind: 'am', start: 10 * 60, end: 11 * 60, tag: 'SB AM' },
  { kind: 'pm', start: 14 * 60, end: 15 * 60, tag: 'SB PM' },
]

const trueRange = (b: Bar, prevClose: number): number =>
  prevClose > 0 ? Math.max(b.high - b.low, Math.abs(b.high - prevClose), Math.abs(b.low - prevClose)) : b.high - b.low

function avgTrueRangeOf(bars: Bar[], from: number): number {
  let sum = 0
  let n = 0
  for (let i = Math.max(1, from); i < bars.length; i++) {
    const b = bars[i]
    if (![b.high, b.low, b.close].every(Number.isFinite)) continue
    sum += trueRange(b, bars[i - 1].close)
    n++
  }
  return n > 0 ? sum / n : 0
}

/** Fractal swing points (k bars of confirmation each side). Returns indices. */
function swingIndices(bars: Bar[], k = 2): { highs: number[]; lows: number[] } {
  const highs: number[] = []
  const lows: number[] = []
  const n = bars.length
  for (let i = k; i < n - k; i++) {
    let isHigh = true
    let isLow = true
    for (let j = i - k; j <= i + k; j++) {
      if (j === i) continue
      if (!Number.isFinite(bars[j].high) || !Number.isFinite(bars[j].low) || !Number.isFinite(bars[i].high) || !Number.isFinite(bars[i].low)) {
        isHigh = false
        isLow = false
        break
      }
      if (bars[j].high >= bars[i].high) isHigh = false
      if (bars[j].low <= bars[i].low) isLow = false
      if (!isHigh && !isLow) break
    }
    if (isHigh) highs.push(i)
    if (isLow) lows.push(i)
  }
  return { highs, lows }
}

// ---- Fair Value Gaps --------------------------------------------------------

/**
 * Newest-first FVG scan (displacement-qualified, mirroring the ai-trade
 * single-gap detector but returning MULTIPLE zones so the chart can show the
 * recent imbalance ladder):
 *   bull FVG = bar[i].low > bar[i-2].high → gap [high[i-2], low[i]]
 *   bear FVG = bar[i].high < bar[i-2].low → gap [high[i], low[i-2]]
 * Qualification (ICT: an FVG is the footprint of one-sided order flow):
 * the MIDDLE candle's TR ≥ 1.2× avgTR and the gap itself ≥ 0.15× avgTR.
 * Status: fully traded through = filled (dead), entered = mitigated,
 * untouched = open (the magnet). Open/mitigated kept freshest-first; if every
 * recent gap is rebalanced, the newest filled one ≤10 bars old is reported.
 */
function detectFvgs(bars: Bar[], opts: Required<IctZoneOpts>): IctZone[] {
  const n = bars.length
  if (n < 8) return []
  const from = Math.max(2, n - opts.lookback)
  const avgTr = avgTrueRangeOf(bars, Math.max(1, n - opts.lookback))
  if (avgTr <= 0) return []
  const zones: IctZone[] = []
  let newestFilled: IctZone | null = null
  for (let i = n - 1; i >= from; i--) {
    const c1 = bars[i - 2]
    const c2 = bars[i - 1]
    const c3 = bars[i]
    if (![c1?.high, c1?.low, c2?.high, c2?.low, c3?.high, c3?.low].every(Number.isFinite)) continue
    const tr2 = trueRange(c2, bars[i - 3]?.close ?? c1.close)
    if (tr2 < avgTr * 1.2) continue // no displacement → no ICT-grade FVG
    let side: 'bull' | 'bear' | null = null
    let top = 0
    let bottom = 0
    if (c3.low > c1.high) {
      side = 'bull'
      top = c3.low
      bottom = c1.high
    } else if (c3.high < c1.low) {
      side = 'bear'
      top = c1.low
      bottom = c3.high
    }
    if (side == null || top - bottom < avgTr * 0.15) continue
    // status walk (index loop — slice() per candidate would be O(n²) on every
    // overlay pass): fully traded through = filled, entered = mitigated
    let wentThrough = false
    let entered = false
    for (let j = i + 1; j < n; j++) {
      const b = bars[j]
      if (!Number.isFinite(b.low) || !Number.isFinite(b.high)) continue
      if (side === 'bull') {
        if (b.low <= bottom) {
          wentThrough = true
          break
        }
        if (b.low < top) entered = true
      } else {
        if (b.high >= top) {
          wentThrough = true
          break
        }
        if (b.high > bottom) entered = true
      }
    }
    const status: IctZone['status'] = wentThrough ? 'filled' : entered ? 'mitigated' : 'open'
    const pTxt = status === 'open' ? '' : status === 'mitigated' ? ' ·mit' : ' ·fill'
    const z: IctZone = {
      kind: 'fvg',
      side,
      top,
      bottom,
      startTime: c3.time,
      endTime: null,
      label: `FVG ${side === 'bull' ? '▲' : '▼'}${pTxt}`,
      tip: `Fair Value Gap (${side === 'bull' ? 'demand' : 'supply'} imbalance) ${fmtBand(bottom, top)} — ${status}; CE ${fmtPrice((top + bottom) / 2)}`,
      status,
    }
    if (status !== 'filled') zones.push(z)
    else if (newestFilled == null && z.startTime !== 0 && n - 1 - i <= 10) newestFilled = z
    if (zones.length >= opts.maxPerKind) break
  }
  if (zones.length === 0 && newestFilled) zones.push(newestFilled)
  return zones
}

// ---- Order Blocks -----------------------------------------------------------

/**
 * Order Block scan (newest first): a displacement candle (TR ≥ 1.2× avgTR,
 * body ≥ 55% of TR) that BREAKS the prior bar's short-term extreme marks the
 * institutional leg; the OB is the last opposite-color candle immediately
 * before it — zone = that candle's full range. Status mirrors FVG honesty:
 * trade through the far side = filled, entered = mitigated, else open.
 */
function detectOrderBlocks(bars: Bar[], opts: Required<IctZoneOpts>): IctZone[] {
  const n = bars.length
  if (n < 10) return []
  const from = Math.max(3, n - opts.lookback)
  const avgTr = avgTrueRangeOf(bars, Math.max(1, n - opts.lookback))
  if (avgTr <= 0) return []
  const zones: IctZone[] = []
  for (let i = n - 1; i >= from && zones.length < opts.maxPerKind; i--) {
    const c = bars[i]
    const pc = bars[i - 1].close
    if (![c.high, c.low, c.open, c.close].every(Number.isFinite) || pc <= 0) continue
    const tr = trueRange(c, pc)
    if (tr < avgTr * 1.2) continue
    const body = Math.abs(c.close - c.open)
    if (body < tr * 0.55) continue // wick-only expansion ≠ clean displacement
    const bullLeg = c.close > c.open
    // break check: the leg must take out the PRIOR bar's extreme
    if (bullLeg && !(c.close > bars[i - 1].high)) continue
    if (!bullLeg && !(c.close < bars[i - 1].low)) continue
    // the OB = last OPPOSITE candle before the leg (scan back ≤5 bars)
    let obIdx = -1
    for (let j = i - 1; j >= Math.max(0, i - 5); j--) {
      const b = bars[j]
      if (![b.open, b.close].every(Number.isFinite)) continue
      if (bullLeg ? b.close < b.open : b.close > b.open) {
        obIdx = j
        break
      }
    }
    if (obIdx < 0) continue
    const ob = bars[obIdx]
    const top = Math.max(ob.open, ob.close, ob.high)
    const bottom = Math.min(ob.open, ob.close, ob.low)
    if (!(top > bottom)) continue
    let wentThrough = false
    let entered = false
    for (let j = i; j < n; j++) {
      const b = bars[j]
      if (!Number.isFinite(b.low) || !Number.isFinite(b.high)) continue
      if (bullLeg) {
        if (b.low <= bottom) {
          wentThrough = true
          break
        }
        if (b.low < top) entered = true
      } else {
        if (b.high >= top) {
          wentThrough = true
          break
        }
        if (b.high > bottom) entered = true
      }
    }
    const status: IctZone['status'] = wentThrough ? 'filled' : entered ? 'mitigated' : 'open'
    if (status === 'filled') continue // dead block — not worth the ink
    zones.push({
      kind: 'ob',
      side: bullLeg ? 'bull' : 'bear',
      top,
      bottom,
      startTime: ob.time,
      endTime: null,
      label: `OB ${bullLeg ? '▲' : '▼'}${status === 'mitigated' ? ' ·mit' : ''}`,
      tip: `${bullLeg ? 'Bullish' : 'Bearish'} Order Block (${fmtBand(bottom, top)}) — last ${bullLeg ? 'down' : 'up'} candle before the displacement leg; ${status}`,
      status,
    })
    i -= 3 // skip past the consumed leg so one move doesn't stack blocks
  }
  return zones
}

// ---- Liquidity pools (BSL above / SSL below) --------------------------------

const fmtPrice = (v: number): string => (Math.abs(v) >= 1000 ? v.toFixed(2) : Math.abs(v) >= 10 ? v.toFixed(2) : v.toFixed(4))
const fmtBand = (lo: number, hi: number): string => `${fmtPrice(lo)}–${fmtPrice(hi)}`

/**
 * Liquidity pools: cluster fractal swing highs/lows whose prices sit within
 * 0.15× avgTR of each other (equal highs / equal lows = engineered liquidity)
 * plus the single most recent significant unclustered swing per side. Pools
 * ABOVE the last close are buy-side (BSL — stops of shorts + breakout buys),
 * BELOW are sell-side (SSL). Raided pools (price already traded beyond and
 * came back) are dropped; only resting liquidity renders.
 */
function detectLiquidity(bars: Bar[], opts: Required<IctZoneOpts>): IctZone[] {
  const n = bars.length
  if (n < 12) return []
  const avgTr = avgTrueRangeOf(bars, Math.max(1, n - opts.lookback))
  if (avgTr <= 0) return []
  const { highs, lows } = swingIndices(bars, 2)
  const last = bars[n - 1]
  const ref = Number.isFinite(last.close) ? last.close : last.high
  const tol = avgTr * 0.15
  const pad = avgTr * 0.2
  const zones: IctZone[] = []
  const cluster = (idxs: number[], pick: (b: Bar) => number, side: 'bsl' | 'ssl'): void => {
    // newest-first walk; group touches within tol
    const used = new Set<number>()
    for (let a = idxs.length - 1; a >= 0 && zones.length < opts.maxPerKind; a--) {
      if (used.has(a)) continue
      const group = [a]
      const pa = pick(bars[idxs[a]])
      for (let b = a - 1; b >= 0; b--) {
        if (used.has(b)) continue
        if (Math.abs(pick(bars[idxs[b]]) - pa) <= tol) {
          group.push(b)
          used.add(b)
        }
      }
      const lv = side === 'bsl' ? Math.max(...group.map((g) => pick(bars[idxs[g]]))) : Math.min(...group.map((g) => pick(bars[idxs[g]])))
      // resting liquidity only: BSL above price, SSL below price
      if (side === 'bsl' && lv <= ref) continue
      if (side === 'ssl' && lv >= ref) continue
      const oldestIdx = Math.min(...group.map((g) => idxs[g]))
      zones.push({
        kind: 'liq',
        side: side === 'bsl' ? 'bear' : 'bull',
        top: lv + pad,
        bottom: lv - pad,
        startTime: bars[oldestIdx].time,
        endTime: null,
        label: `${side === 'bsl' ? 'BSL' : 'SSL'}${group.length > 1 ? ` ×${group.length}` : ''}`,
        tip: `${side === 'bsl' ? 'Buy-side' : 'Sell-side'} liquidity at ${fmtPrice(lv)} (${group.length} swing ${side === 'bsl' ? 'high' : 'low'}${group.length > 1 ? 's' : ''}) — resting stops ICT raids`,
        status: 'open',
      })
    }
  }
  cluster(highs, (b) => b.high, 'bsl')
  cluster(lows, (b) => b.low, 'ssl')
  return zones
}

// ---- Premium / Discount (dealing range + EQ) --------------------------------

/**
 * Dealing range over `pdLookback` bars → premium band [EQ, rangeHigh] (sell
 * zone) + discount band [rangeLow, EQ] (buy zone) + the EQ 50% level itself.
 * The range origin anchors at the extreme bar FURTHEST back so the bands
 * span the whole dealt range on the time axis.
 */
function detectPremiumDiscount(bars: Bar[], opts: Required<IctZoneOpts>): IctZone[] {
  const n = bars.length
  if (n < 20) return []
  const from = Math.max(0, n - opts.pdLookback)
  const win = bars.slice(from)
  let hi = -Infinity
  let lo = Infinity
  let hiT = 0
  let loT = 0
  for (const b of win) {
    if (!Number.isFinite(b.high) || !Number.isFinite(b.low)) continue
    if (b.high > hi) {
      hi = b.high
      hiT = b.time
    }
    if (b.low < lo) {
      lo = b.low
      loT = b.time
    }
  }
  if (!(hi > lo)) return []
  const eq = (hi + lo) / 2
  const start = Math.min(hiT, loT)
  return [
    {
      kind: 'pd',
      side: 'bear',
      top: hi,
      bottom: eq,
      startTime: start,
      endTime: null,
      label: 'PREMIUM',
      tip: `Premium zone ${fmtBand(eq, hi)} — sell zone above equilibrium of the ${fmtBand(lo, hi)} dealing range`,
    },
    {
      kind: 'pd',
      side: 'bull',
      top: eq,
      bottom: lo,
      startTime: start,
      endTime: null,
      label: 'DISCOUNT',
      tip: `Discount zone ${fmtBand(lo, eq)} — buy zone below equilibrium of the ${fmtBand(lo, hi)} dealing range`,
    },
    {
      kind: 'pd',
      side: 'neutral',
      top: eq,
      bottom: eq,
      startTime: start,
      endTime: null,
      label: 'EQ 50%',
      tip: `Equilibrium ${fmtPrice(eq)} — 50% of the dealing range; ICT buys discount, sells premium`,
    },
  ]
}

// ---- OTE (Optimal Trade Entry) ----------------------------------------------

/**
 * The 62–79% retracement pocket of the latest SIGNIFICANT swing leg
 * (leg range ≥ 2× avgTR, fractal-2 swings). Newest extreme decides the leg:
 *   newest = swing LOW  → down-leg done, longs retrace UP into
 *            [low + 21%..38% of range] (the 62–79% retrace measured up).
 *   newest = swing HIGH → up-leg done, shorts retrace DOWN into
 *            [high − 38%..21% of range].
 */
function detectOte(bars: Bar[], opts: Required<IctZoneOpts>): IctZone | null {
  const n = bars.length
  if (n < 20) return null
  const avgTr = avgTrueRangeOf(bars, Math.max(1, n - opts.lookback))
  if (avgTr <= 0) return null
  const { highs, lows } = swingIndices(bars, 2)
  if (highs.length === 0 || lows.length === 0) return null
  const hiIdx = highs[highs.length - 1]
  const loIdx = lows[lows.length - 1]
  const hi = bars[hiIdx].high
  const lo = bars[loIdx].low
  if (![hi, lo].every(Number.isFinite) || hi <= lo) return null
  const range = hi - lo
  if (range < avgTr * 2) return null // not a significant leg
  const downLegDone = loIdx > hiIdx // most recent swing is the low
  const top = downLegDone ? lo + range * 0.38 : hi - range * 0.21
  const bottom = downLegDone ? lo + range * 0.21 : hi - range * 0.38
  const startT = Math.min(hiIdx, loIdx)
  return {
    kind: 'ote',
    side: downLegDone ? 'bull' : 'bear',
    top,
    bottom,
    startTime: bars[startT].time,
    endTime: null,
    label: 'OTE 62–79%',
    tip: `Optimal Trade Entry ${fmtBand(bottom, top)} — ${downLegDone ? 'long' : 'short'} retracement pocket (${downLegDone ? '62–79% retrace UP of the down-leg' : '62–79% retrace DOWN of the up-leg'})`,
  }
}

// ---- Silver Bullet time windows ----------------------------------------------

/**
 * Silver Bullet bands from the BAR TIMESTAMPS (each bar's ET minutes-of-day
 * decides its window — DST handled by the Intl formatter behind
 * etMinutesOfDay). Consecutive same-window bars merge into one band; the
 * newest 6 bands are kept so weeks of history never carpet the pane.
 */
function detectSilverBulletWindows(bars: Bar[], tfSec: number, opts: Required<IctZoneOpts>): IctZone[] {
  if (bars.length === 0) return []
  if (tfSec >= 24 * 3600) return [] // daily+ bars have no intraday window
  const bands: IctZone[] = []
  let cur: { kind: 'london-open' | 'am' | 'pm'; from: number; to: number } | null = null
  const flush = () => {
    if (!cur) return
    const w = SB_WINDOWS.find((x) => x.kind === cur!.kind)!
    bands.push({
      kind: 'sb',
      side: 'neutral',
      top: 0,
      bottom: 0,
      startTime: cur.from,
      endTime: cur.to + Math.max(tfSec, 60),
      label: w.tag,
      tip: `ICT Silver Bullet ${w.kind === 'london-open' ? 'London Open' : w.kind.toUpperCase()} window ${etLabel(w)} — liquidity sweep → FVG → retrace entry`,
    })
    cur = null
  }
  for (const b of bars) {
    const min = etMinutesOfDay(b.time)
    const w = SB_WINDOWS.find((x) => min >= x.start && min < x.end)
    if (!w) {
      flush()
      continue
    }
    if (cur && cur.kind === w.kind && b.time - cur.to <= tfSec * 1.5) {
      cur.to = b.time
    } else {
      flush()
      cur = { kind: w.kind, from: b.time - tfSec / 2, to: b.time }
    }
  }
  flush()
  return bands.slice(-Math.max(2, Math.min(6, opts.maxPerKind)))
}

const etLabel = (w: { start: number; end: number }): string =>
  `${String(Math.floor(w.start / 60)).padStart(2, '0')}:${String(w.start % 60).padStart(2, '0')}–${String(Math.floor(w.end / 60)).padStart(2, '0')}:${String(w.end % 60).padStart(2, '0')} ET`

// ---- entry point -------------------------------------------------------------

/**
 * Detect every enabled ICT zone kind from the loaded bars. `tfSec` is the
 * timeframe's bar seconds (Silver Bullet banding needs it). Returns zones in
 * paint order: PD bands (background) → OTE → FVG → OB → liquidity → SB bands.
 */
export function detectIctZones(bars: Bar[], tfSec: number, enabled: Partial<Record<IctZoneKind, boolean>>, opts: IctZoneOpts = {}): IctZone[] {
  const full: Required<IctZoneOpts> = { lookback: opts.lookback ?? 240, maxPerKind: opts.maxPerKind ?? 4, pdLookback: opts.pdLookback ?? 120 }
  if (bars.length < 8) return []
  const out: IctZone[] = []
  if (enabled.pd) out.push(...detectPremiumDiscount(bars, full))
  if (enabled.ote) {
    const z = detectOte(bars, full)
    if (z) out.push(z)
  }
  if (enabled.fvg) out.push(...detectFvgs(bars, full))
  if (enabled.ob) out.push(...detectOrderBlocks(bars, full))
  if (enabled.liq) out.push(...detectLiquidity(bars, full))
  if (enabled.sb) out.push(...detectSilverBulletWindows(bars, tfSec, full))
  return out
}
