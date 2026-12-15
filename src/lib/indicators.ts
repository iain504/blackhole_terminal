// Technical indicators for the chart — pure functions, no dependencies.
//
// All functions take an array of bars (chronological) and return arrays
// ALIGNED with the input (null during the warm-up window), so points map
// 1:1 onto chart series data ({ time, value }).
//
// v2.12.64 — SuperTrend (ATR trailing-stop trend filter) + Volume Profit
// (VPT 量利線， cumulative volume×price-change money-flow line) join the
// indicator list — and the same math feeds the AI auto-trade core snapshot
// (ai-trade.ts) so the M.E.T. engine and the adjudicator see them too.

export interface BarInput {
  time: number
  open: number
  high: number
  low: number
  close: number
  volume: number
}

export interface LinePoint {
  time: number
  value: number
}

export interface IndicatorSettings {
  vwap: { enabled: boolean }
  sma: { enabled: boolean; period: number }
  ema: { enabled: boolean; period: number }
  bb: { enabled: boolean; period: number; mult: number }
  rsi: { enabled: boolean; period: number }
  macd: { enabled: boolean; fast: number; slow: number; signal: number }
  // v2.12.64 — SuperTrend: ATR(period)×mult trailing stop flipped by the
  // close crossing the band; the single most popular trend-follow filter.
  supertrend: { enabled: boolean; period: number; mult: number }
  // v2.12.65 — Volume Profile (成交量分佈): horizontal volume-at-price
  // histogram drawn ON the price pane (StockCharts Volume-by-Price / TradingView
  // Volume Profile style — NEVER a sub-window). rows = price bins, widthPct =
  // the widest row as % of the price-pane width; POC + 70% Value Area ride on top.
  vp: { enabled: boolean; rows: number; widthPct: number }
}

// VWAP defaults ON — the day-trading community's #1 intraday tool (trend
// filter: long above / short below; dynamic support/resistance).
// SuperTrend + Volume Profile default OFF (opt-in — an existing layout never
// changes shape just because a new indicator shipped).
export const DEFAULT_INDICATORS: IndicatorSettings = {
  vwap: { enabled: true },
  sma: { enabled: true, period: 20 },
  ema: { enabled: true, period: 50 },
  bb: { enabled: false, period: 20, mult: 2 },
  rsi: { enabled: false, period: 14 },
  macd: { enabled: false, fast: 12, slow: 26, signal: 9 },
  supertrend: { enabled: false, period: 10, mult: 3 },
  vp: { enabled: false, rows: 24, widthPct: 30 },
}

const clampInt = (v: number, min: number, max: number) =>
  Math.min(max, Math.max(min, Math.round(Number.isFinite(v) ? v : min)))

/** Validate + clamp a (possibly corrupt / stale localStorage) settings object. */
export function normalizeIndicators(raw: unknown): IndicatorSettings {
  const d = DEFAULT_INDICATORS
  const o = (raw ?? {}) as Partial<IndicatorSettings>
  return {
    vwap: {
      enabled: Boolean(o.vwap?.enabled ?? d.vwap.enabled),
    },
    sma: {
      enabled: Boolean(o.sma?.enabled ?? d.sma.enabled),
      period: clampInt(o.sma?.period ?? d.sma.period, 2, 500),
    },
    ema: {
      enabled: Boolean(o.ema?.enabled ?? d.ema.enabled),
      period: clampInt(o.ema?.period ?? d.ema.period, 2, 500),
    },
    bb: {
      enabled: Boolean(o.bb?.enabled ?? d.bb.enabled),
      period: clampInt(o.bb?.period ?? d.bb.period, 2, 500),
      mult: Math.min(10, Math.max(0.5, Number(o.bb?.mult ?? d.bb.mult) || d.bb.mult)),
    },
    rsi: {
      enabled: Boolean(o.rsi?.enabled ?? d.rsi.enabled),
      period: clampInt(o.rsi?.period ?? d.rsi.period, 2, 200),
    },
    macd: {
      enabled: Boolean(o.macd?.enabled ?? d.macd.enabled),
      fast: clampInt(o.macd?.fast ?? d.macd.fast, 1, 200),
      slow: clampInt(o.macd?.slow ?? d.macd.slow, 2, 400),
      signal: clampInt(o.macd?.signal ?? d.macd.signal, 1, 200),
    },
    supertrend: {
      enabled: Boolean(o.supertrend?.enabled ?? d.supertrend.enabled),
      period: clampInt(o.supertrend?.period ?? d.supertrend.period, 2, 100),
      mult: Math.min(10, Math.max(0.5, Number(o.supertrend?.mult ?? d.supertrend.mult) || d.supertrend.mult)),
    },
    // v2.12.65 — Volume Profile (the stored v2.12.64 `vpt` key is intentionally
    // dropped: that sub-window strip was the WRONG shape and is gone)
    vp: {
      enabled: Boolean(o.vp?.enabled ?? d.vp.enabled),
      rows: clampInt(o.vp?.rows ?? d.vp.rows, 6, 60),
      widthPct: Math.min(50, Math.max(10, Number(o.vp?.widthPct ?? d.vp.widthPct) || d.vp.widthPct)),
    },
  }
}

const LS_KEY = 'tt.indicators.v1'

export function loadIndicators(): IndicatorSettings {
  if (typeof window === 'undefined') return DEFAULT_INDICATORS
  try {
    const raw = window.localStorage.getItem(LS_KEY)
    if (!raw) return DEFAULT_INDICATORS
    return normalizeIndicators(JSON.parse(raw))
  } catch {
    return DEFAULT_INDICATORS
  }
}

export function saveIndicators(s: IndicatorSettings) {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(LS_KEY, JSON.stringify(s))
  } catch { /* private mode etc. */ }
}

// ------------------------------- core math ---------------------------------

/** Simple moving average. */
export function sma(values: number[], period: number): (number | null)[] {
  const out: (number | null)[] = new Array(values.length).fill(null)
  if (period < 1) return out
  let sum = 0
  for (let i = 0; i < values.length; i++) {
    sum += values[i]
    if (i >= period) sum -= values[i - period]
    if (i >= period - 1) out[i] = sum / period
  }
  return out
}

/** Exponential moving average, seeded with the SMA of the first `period` values. */
export function ema(values: number[], period: number): (number | null)[] {
  const out: (number | null)[] = new Array(values.length).fill(null)
  if (period < 1 || values.length < period) return out
  const k = 2 / (period + 1)
  let prev = 0
  for (let i = 0; i < period; i++) prev += values[i]
  prev /= period
  out[period - 1] = prev
  for (let i = period; i < values.length; i++) {
    prev = values[i] * k + prev * (1 - k)
    out[i] = prev
  }
  return out
}

/**
 * Bollinger bands: SMA(mid) ± mult × population standard deviation of the
 * same window (TradingView's default "stdev" basis).
 */
export function bollinger(
  values: number[],
  period: number,
  mult: number,
): { upper: (number | null)[]; mid: (number | null)[]; lower: (number | null)[] } {
  const mid = sma(values, period)
  const upper: (number | null)[] = new Array(values.length).fill(null)
  const lower: (number | null)[] = new Array(values.length).fill(null)
  for (let i = period - 1; i < values.length; i++) {
    const m = mid[i]
    if (m == null) continue
    let acc = 0
    for (let j = i - period + 1; j <= i; j++) {
      const d = values[j] - m
      acc += d * d
    }
    const sd = Math.sqrt(acc / period)
    upper[i] = m + mult * sd
    lower[i] = m - mult * sd
  }
  return { upper, mid, lower }
}

/**
 * Relative Strength Index with Wilder's smoothing.
 * First value at index `period` (needs `period` deltas).
 */
export function rsi(closes: number[], period: number): (number | null)[] {
  const out: (number | null)[] = new Array(closes.length).fill(null)
  if (period < 1 || closes.length <= period) return out
  let avgGain = 0
  let avgLoss = 0
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1]
    if (d >= 0) avgGain += d
    else avgLoss -= d
  }
  avgGain /= period
  avgLoss /= period
  const write = (i: number) => {
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss)
  }
  write(period)
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1]
    const g = d > 0 ? d : 0
    const l = d < 0 ? -d : 0
    avgGain = (avgGain * (period - 1) + g) / period
    avgLoss = (avgLoss * (period - 1) + l) / period
    write(i)
  }
  return out
}

export interface MacdResult {
  macd: (number | null)[]
  signal: (number | null)[]
  hist: (number | null)[]
}

/** MACD line (EMA fast − EMA slow), signal line (EMA of MACD), histogram. */
export function macd(closes: number[], fast: number, slow: number, signal: number): MacdResult {
  const n = closes.length
  const macdLine: (number | null)[] = new Array(n).fill(null)
  const sig: (number | null)[] = new Array(n).fill(null)
  const hist: (number | null)[] = new Array(n).fill(null)
  if (fast < 1 || slow <= fast || signal < 1 || n < slow + signal - 1) return { macd: macdLine, signal: sig, hist }
  const ef = ema(closes, fast)
  const es = ema(closes, slow)
  // compacted MACD values (start where both EMAs exist = index slow-1)
  const start = slow - 1
  const compacted: number[] = []
  for (let i = start; i < n; i++) {
    const f = ef[i]
    const s = es[i]
    if (f != null && s != null) {
      macdLine[i] = f - s
      compacted.push(f - s)
    }
  }
  const sigE = ema(compacted, signal)
  for (let j = 0; j < sigE.length; j++) {
    const v = sigE[j]
    if (v != null) {
      const idx = start + j
      sig[idx] = v
      const m = macdLine[idx]
      if (m != null) hist[idx] = m - v
    }
  }
  return { macd: macdLine, signal: sig, hist }
}

/**
 * Wilder ATR series (v1.96.0) — aligned with the input (null during warm-up),
 * same seeding convention as dayplan.atrWilder: seed = simple mean of the
 * first `period` true ranges, then Wilder smoothing ATR = (prev×(p−1)+TR)/p.
 * True Range = max(high−low, |high−prevClose|, |low−prevClose|).
 */
export function atrSeries(bars: BarInput[], period = 14): (number | null)[] {
  const out: (number | null)[] = new Array(bars.length).fill(null)
  if (period < 1 || bars.length <= period) return out
  let atr = 0
  let prevClose = bars[0].close
  for (let i = 1; i <= period; i++) {
    const b = bars[i]
    const tr = Math.max(b.high - b.low, Math.abs(b.high - prevClose), Math.abs(b.low - prevClose))
    atr += tr
    prevClose = b.close
  }
  atr /= period
  out[period] = Number.isFinite(atr) && atr > 0 ? atr : null
  for (let i = period + 1; i < bars.length; i++) {
    const b = bars[i]
    const tr = Math.max(b.high - b.low, Math.abs(b.high - prevClose), Math.abs(b.low - prevClose))
    atr = (atr * (period - 1) + tr) / period
    prevClose = b.close
    out[i] = Number.isFinite(atr) && atr > 0 ? atr : null
  }
  return out
}

/** Latest Wilder ATR value over `bars` (null when the series has no warm-up). */
export function computeAtr(bars: BarInput[], period = 14): number | null {
  const s = atrSeries(bars, period)
  for (let i = s.length - 1; i >= 0; i--) {
    const v = s[i]
    if (v != null) return v
  }
  return null
}

// --------------------------- v2.12.64 SuperTrend ----------------------------

export interface SupertrendPoint {
  /** 1 = uptrend (line rides BELOW price, acts as trailing support) ·
   *  -1 = downtrend (line rides ABOVE price, acts as trailing resistance) */
  dir: 1 | -1
  value: number
}

export interface SupertrendSeries {
  /** per-bar SuperTrend state — null during the warm-up window */
  points: (SupertrendPoint | null)[]
  /** bars since the LAST direction flip (0 = flipped this bar); null when
   *  the series never flipped inside the loaded history */
  flipBars: number | null
}

/**
 * Classic SuperTrend (Pascal's / Olivier Seban's): bands at hl2 ± mult×ATR
 * with trailing ratchets — the upper band only moves DOWN while the trend is
 * down, the lower band only moves UP while the trend is up, and the close
 * crossing the final band flips the direction. Wilder ATR (same seeding as
 * atrSeries). First value at index `period` (needs `period` true ranges).
 */
export function supertrendSeries(bars: BarInput[], period = 10, mult = 3): SupertrendSeries {
  const n = bars.length
  const points: (SupertrendPoint | null)[] = new Array(n).fill(null)
  if (period < 1 || n <= period) return { points, flipBars: null }
  const atrs = atrSeries(bars, period)
  let dir: 1 | -1 = 1
  let finalUpper = 0
  let finalLower = 0
  let flipAt = -1
  for (let i = period; i < n; i++) {
    const atr = atrs[i]
    if (atr == null) continue
    const b = bars[i]
    const hl2 = (b.high + b.low) / 2
    const upper = hl2 + mult * atr
    const lower = hl2 - mult * atr
    if (finalUpper === 0) {
      // seed: ratchets start wide open, direction from the close's side
      finalUpper = upper
      finalLower = lower
      dir = b.close >= lower ? 1 : -1
    } else {
      finalUpper = dir === -1 ? Math.min(upper, finalUpper) : upper
      finalLower = dir === 1 ? Math.max(lower, finalLower) : lower
      const prevDir = dir
      if (dir === 1 && b.close < finalLower) {
        dir = -1
        finalUpper = upper
      } else if (dir === -1 && b.close > finalUpper) {
        dir = 1
        finalLower = lower
      }
      if (dir !== prevDir) flipAt = i
    }
    points[i] = { dir, value: dir === 1 ? finalLower : finalUpper }
  }
  return { points, flipBars: flipAt >= 0 ? n - 1 - flipAt : null }
}

export interface SupertrendPoints {
  up: LinePoint[] // uptrend segments (support line below price)
  down: LinePoint[] // downtrend segments (resistance line above price)
  dir: 1 | -1 | null
  line: number | null
  flipBars: number | null
}

/** Chart-facing SuperTrend: the line split into green (up) / red (down)
 *  segments — lightweight-charts LineSeries has no per-point color, so the
 *  two directions are two series with gaps where the other side runs. */
export function computeSupertrend(bars: BarInput[], period = 10, mult = 3): SupertrendPoints {
  const { points, flipBars } = supertrendSeries(bars, period, mult)
  const up: LinePoint[] = []
  const down: LinePoint[] = []
  for (let i = 0; i < bars.length; i++) {
    const p = points[i]
    if (p == null) continue
    const pt = { time: bars[i].time, value: p.value }
    if (p.dir === 1) up.push(pt)
    else down.push(pt)
  }
  const last = points.length > 0 ? points[points.length - 1] : null
  return { up, down, dir: last?.dir ?? null, line: last?.value ?? null, flipBars }
}

// ------------------------- v2.12.64 Volume Profit ---------------------------

/**
 * Volume Profit (VPT 量利線) — cumulative money-flow line:
 *   VPT[i] = VPT[i-1] + volume[i] × (close[i] − close[i-1]) / close[i-1]
 * Rising VPT while price rises = volume backs the move; a divergence (price
 * new extreme, VPT not confirming) = the move runs on fumes. Aligned with
 * the input (null at index 0 — no previous close to change from).
 */
export function vptSeries(bars: BarInput[]): (number | null)[] {
  const out: (number | null)[] = new Array(bars.length).fill(null)
  let acc = 0
  for (let i = 1; i < bars.length; i++) {
    const prev = bars[i - 1].close
    if (!(prev > 0) || !Number.isFinite(prev)) { out[i] = out[i - 1] ?? 0; continue }
    const v = Number.isFinite(bars[i].volume) ? bars[i].volume : 0
    acc += v * ((bars[i].close - prev) / prev)
    out[i] = acc
  }
  return out
}

// v2.12.65 — Volume Profile (成交量分佈) — volume AT PRICE, drawn on the pane
// ----------------------------------------------------------------------------

export interface VolumeProfileRow {
  low: number
  high: number
  mid: number
  buyVol: number
  sellVol: number
  total: number
}

export interface VolumeProfile {
  rows: VolumeProfileRow[]
  /** price of the heaviest row (Point of Control) — null when no volume */
  poc: number | null
  /** 70% Value Area bounds (TradingView convention) */
  vah: number | null
  val: number | null
  /** widest row volume (the histogram scale denominator) */
  maxTotal: number
  totalVol: number
  rangeLow: number
  rangeHigh: number
  barCount: number
}

const EMPTY_VP = (rangeLow: number, rangeHigh: number): VolumeProfile => ({
  rows: [], poc: null, vah: null, val: null, maxTotal: 0, totalVol: 0,
  rangeLow, rangeHigh, barCount: 0,
})

/**
 * Volume Profile over the given bars (StockCharts Volume-by-Price math with
 * TradingView's POC / 70% Value Area on top):
 *   1. high→low range of the bars → `rows` equal price zones;
 *   2. each bar's volume spreads EVENLY across the zones its [low, high]
 *      range overlaps (range-weighted — closer to how trades actually print
 *      inside the bar than a close-only bucket);
 *   3. per-row volume splits by candle direction (close ≥ open = buy);
 *   4. POC = heaviest row; Value Area = expand outward from POC toward the
 *      heavier neighbor until ≥70% of total volume is enclosed.
 * Feed it the VISIBLE bar slice on the chart (the profile is a viewport
 * statistic — zooming recomputes it, exactly like StockCharts/TradingView).
 */
export function volumeProfileSeries(bars: BarInput[], rows = 24): VolumeProfile {
  const clean = bars.filter((b) =>
    Number.isFinite(b.high) && Number.isFinite(b.low) && Number.isFinite(b.close) &&
    Number.isFinite(b.volume) && b.volume >= 0 && b.high >= b.low,
  )
  if (clean.length === 0) return EMPTY_VP(0, 0)
  const rangeLow = Math.min(...clean.map((b) => b.low))
  const rangeHigh = Math.max(...clean.map((b) => b.high))
  if (!(rangeHigh > rangeLow)) return EMPTY_VP(rangeLow, rangeHigh)
  const n = Math.min(80, Math.max(4, Math.round(rows)))
  const binH = (rangeHigh - rangeLow) / n
  const out: VolumeProfileRow[] = Array.from({ length: n }, (_, i) => ({
    low: rangeLow + i * binH,
    high: rangeLow + (i + 1) * binH,
    mid: rangeLow + (i + 0.5) * binH,
    buyVol: 0,
    sellVol: 0,
    total: 0,
  }))
  for (const b of clean) {
    const span = b.high - b.low
    if (!(span > 0)) continue // doji with zero range — nothing to distribute
    const vol = b.volume
    const buy = b.close >= b.open
    const startZ = Math.max(0, Math.min(n - 1, Math.floor((b.low - rangeLow) / binH)))
    const endZ = Math.max(0, Math.min(n - 1, Math.floor((b.high - rangeLow - 1e-12) / binH)))
    for (let z = startZ; z <= endZ; z++) {
      const overlap = Math.min(b.high, out[z].high) - Math.max(b.low, out[z].low)
      if (overlap <= 0) continue
      const share = vol * (overlap / span)
      if (buy) out[z].buyVol += share
      else out[z].sellVol += share
      out[z].total += share
    }
  }
  const totalVol = out.reduce((a, r) => a + r.total, 0)
  const maxTotal = out.reduce((a, r) => Math.max(a, r.total), 0)
  if (!(totalVol > 0) || !(maxTotal > 0)) return { ...EMPTY_VP(rangeLow, rangeHigh), rows: out, barCount: clean.length }
  let pocIdx = 0
  for (let i = 1; i < n; i++) if (out[i].total > out[pocIdx].total) pocIdx = i
  // 70% Value Area: expand from POC outward, always absorbing the heavier
  // neighbor pair (TradingView's algorithm)
  let lo = pocIdx
  let hi = pocIdx
  let vaVol = out[pocIdx].total
  const target = totalVol * 0.7
  while (vaVol < target && (lo > 0 || hi < n - 1)) {
    const upVol = hi < n - 1 ? out[hi + 1].total : -1
    const dnVol = lo > 0 ? out[lo - 1].total : -1
    if (upVol < 0 && dnVol < 0) break
    if (upVol >= dnVol) { hi++; vaVol += upVol }
    else { lo--; vaVol += dnVol }
  }
  return {
    rows: out,
    poc: out[pocIdx].mid,
    vah: out[hi].high,
    val: out[lo].low,
    maxTotal,
    totalVol,
    rangeLow,
    rangeHigh,
    barCount: clean.length,
  }
}

// --------------------------- chart-facing helpers ---------------------------

const zip = (bars: BarInput[], vals: (number | null)[]): LinePoint[] => {
  const out: LinePoint[] = []
  for (let i = 0; i < bars.length; i++) {
    const v = vals[i]
    if (v != null && Number.isFinite(v)) out.push({ time: bars[i].time, value: v })
  }
  return out
}

export interface OverlaySeries {
  vwap?: LinePoint[]
  sma?: LinePoint[]
  ema?: LinePoint[]
  bbUpper?: LinePoint[]
  bbMid?: LinePoint[]
  bbLower?: LinePoint[]
  // v2.12.64 — SuperTrend split into direction-colored segments
  stUp?: LinePoint[]
  stDown?: LinePoint[]
}

/**
 * Session-anchored VWAP (volume-weighted average price): cumulative
 * Σ(typicalPrice×volume) / Σ(volume), RESET at each session boundary so it
 * matches the platform-standard "daily VWAP" day traders trade against.
 * Session = UTC calendar day of the bar time: stocks from Alpaca are regular
 * hours only (one RTH session per UTC date), crypto trades a UTC day.
 */
export function computeVwap(bars: BarInput[]): LinePoint[] {
  const out: LinePoint[] = []
  let day = ''
  let cumPV = 0
  let cumV = 0
  for (const b of bars) {
    const d = new Date(b.time * 1000).toISOString().slice(0, 10)
    if (d !== day) {
      day = d
      cumPV = 0
      cumV = 0
    }
    const v = b.volume > 0 ? b.volume : 0
    cumPV += ((b.high + b.low + b.close) / 3) * v
    cumV += v
    if (cumV > 0) out.push({ time: b.time, value: cumPV / cumV })
  }
  return out
}

/** Price-chart overlay indicators (SMA / EMA / Bollinger / SuperTrend). */
export function computeOverlays(bars: BarInput[], s: IndicatorSettings): OverlaySeries {
  const closes = bars.map((b) => b.close)
  const out: OverlaySeries = {}
  if (s.vwap.enabled) out.vwap = computeVwap(bars)
  if (s.sma.enabled) out.sma = zip(bars, sma(closes, s.sma.period))
  if (s.ema.enabled) out.ema = zip(bars, ema(closes, s.ema.period))
  if (s.bb.enabled) {
    const bb = bollinger(closes, s.bb.period, s.bb.mult)
    out.bbUpper = zip(bars, bb.upper)
    out.bbMid = zip(bars, bb.mid)
    out.bbLower = zip(bars, bb.lower)
  }
  if (s.supertrend.enabled) {
    const st = computeSupertrend(bars, s.supertrend.period, s.supertrend.mult)
    out.stUp = st.up
    out.stDown = st.down
  }
  return out
}

/** RSI oscillator points (0-100). */
export function computeRsi(bars: BarInput[], period: number): LinePoint[] {
  return zip(bars, rsi(bars.map((b) => b.close), period))
}

export interface MacdPoints {
  macd: LinePoint[]
  signal: LinePoint[]
  hist: { time: number; value: number; rising: boolean }[]
}

/** MACD oscillator points. `rising` colors the histogram bar. */
export function computeMacd(bars: BarInput[], fast: number, slow: number, signal: number): MacdPoints {
  const m = macd(bars.map((b) => b.close), fast, slow, signal)
  const hist: MacdPoints['hist'] = []
  for (let i = 0; i < bars.length; i++) {
    const v = m.hist[i]
    if (v == null || !Number.isFinite(v)) continue
    const prev = i > 0 ? m.hist[i - 1] : null
    hist.push({ time: bars[i].time, value: v, rising: prev != null ? v >= prev : v >= 0 })
  }
  return { macd: zip(bars, m.macd), signal: zip(bars, m.signal), hist }
}

/**
 * Bottom-strip layout for the oscillator panes (lightweight-charts v4 has no
 * real multi-pane support — oscillators are separate price scales squeezed
 * into stacked strips at the bottom of the pane). Stacked top→bottom:
 * price · volume · RSI · MACD (v2.12.65 dropped the VPT strip — Volume
 * Profile is drawn ON the price pane, not in a sub-window).
 */
export interface StripMargins {
  price: { top: number; bottom: number }
  vol: { top: number; bottom: number }
  rsi?: { top: number; bottom: number }
  macd?: { top: number; bottom: number }
}

const VOL_H = 0.18
const OSC_H = 0.2

export function stripMargins(hasRsi: boolean, hasMacd: boolean): StripMargins {
  let used = 0
  const out: StripMargins = { price: { top: 0.1, bottom: 0 }, vol: { top: 0, bottom: 0 } }
  if (hasMacd) {
    out.macd = { top: 1 - used - OSC_H, bottom: used }
    used += OSC_H
  }
  if (hasRsi) {
    out.rsi = { top: 1 - used - OSC_H, bottom: used }
    used += OSC_H
  }
  out.vol = { top: 1 - used - VOL_H, bottom: used }
  out.price = { top: 0.1, bottom: used + VOL_H }
  return out
}

/** How many tail bars each enabled indicator needs (for tick updates). */
export function indicatorsActive(s: IndicatorSettings): number {
  let n = 0
  if (s.vwap.enabled) n++
  if (s.sma.enabled) n++
  if (s.ema.enabled) n++
  if (s.bb.enabled) n++
  if (s.rsi.enabled) n++
  if (s.macd.enabled) n++
  if (s.supertrend.enabled) n++
  if (s.vp.enabled) n++
  return n
}
