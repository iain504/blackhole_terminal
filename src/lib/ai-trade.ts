// AI Trade — adviser shared types + chart snapshot math.
//
// v2.12.66 — ICT (Inner Circle Trader) Silver Bullet pack joins the snapshot:
// FVG (fair value gap) detection + ET clock / Silver Bullet window state + the
// BSL/SSL sweep flags — the prompt teaches the raid→MSS→FVG-retrace sequence,
// but the DATA must carry the actual gap/session numbers (grounded ICT, not
// vibes). Same rule as every pack here: pure math, honest degradation.
// v2.12.57 — the built-in EdgeZero model whitelist (edge0-8b/edge0-35b) is
// GONE. AI functions resolve through the user's own Settings → AI Agent API
// endpoint (endpoint + model + API key) or the operator env lane
// (AI_TRADE_BASE_URL + AI_TRADE_API_KEY + AI_TRADE_MODEL); with neither, the
// feature reports an honest 「AI 未設定」 error and every trade path fails
// closed. All upstream calls happen in the backend routes
// (src/app/api/ai-trade/*) — the browser only ever talks to those routes, so
// the API key stays server-side. This file is safe to import from client
// code: no env reads here.

import type { Bar } from '@/lib/market-types'
import { etMinutesOfDay } from '@/lib/sessions'
import { detectSrLevels } from '@/lib/sr'
// v2.12.64 — SuperTrend + Volume Profit join the auto-trade core: the same
// pure math the chart draws feeds the snapshot the M.E.T. engine + the
// adjudicator prompt consume (one implementation, two consumers).
// v2.12.65 — Volume Profile (成交量分佈) core read joins too: POC + 70%
// Value Area position — the auction-theory context for the M.E.T. engine.
import { supertrendSeries, vptSeries, volumeProfileSeries } from '@/lib/indicators'

// ---- chat wire types (browser ⇔ our route) --------------------------------

export interface AiChatMsg {
  role: 'user' | 'assistant'
  content: string
}

export interface AiChatResponse {
  ok: boolean
  content?: string
  model?: string
  usage?: { prompt: number; completion: number }
  error?: string
}

export interface AiHealthResponse {
  ok: boolean
  models?: { id: string; title?: string }[]
  error?: string
}

// ---- chart snapshot (browser-side math → text for the prompt) -------------
// The chart popover computes these numbers from the bars ALREADY loaded in the
// chart (barsRef) — no extra market fetches, works offline of the quote lane.

export interface ChartSnapshot {
  symbol: string
  timeframe: string
  livePrice: number | null
  barCount: number
  lastClose: number
  changePct: number // over the analysed window
  high: number
  low: number
  atrPct: number | null // ATR(14) as % of last close
  sma20: number | null
  sma50: number | null
  rsi14: number | null
  volRatio: number | null // last bar volume vs 20-bar average
  // v2.12.19 — the model complained the snapshot lacked MACD-class momentum
  // and volume distribution, and asked for higher-timeframe confirmation.
  macdLine: number | null // EMA12 − EMA26
  macdSignal: number | null // EMA9 of the MACD line
  macdHist: number | null // line − signal
  macdHistRising: boolean | null // histogram expanding (last > previous)
  upDownVolRatio: number | null // up-bar volume ÷ down-bar volume (last 20 bars)
  volTrendPct: number | null // (avg vol last 5 ÷ avg 20 − 1) × 100
  htf: HigherTfContext | null // synthetic 4× timeframe trend context
  // v2.12.32 — WIN-RATE CONTEXT PACK (structure + volatility state): where the
  // price sits inside the window range, the nearest tested S/R levels, and the
  // longer-horizon ATR — stops/targets anchored to STRUCTURE beat arbitrary
  // ATR multiples, and chop/expansion state separates trend trades from
  // mean-reversion coin flips.
  rangePosPct: number | null // 0 = at window low, 100 = at window high
  srSupport: number | null // nearest tested level BELOW the price
  srSupportPct: number | null // distance to it, % (positive = below)
  srSupportTouches: number | null // how many pivot rejections elected it
  srResistance: number | null // nearest tested level ABOVE the price
  srResistancePct: number | null // distance to it, % (positive = above)
  srResistanceTouches: number | null
  atrPct50: number | null // ATR(50) as % of price — compare with atrPct (14)
  // v2.12.57 — RECENT SWING STRUCTURE PACK (strategy-library pre-screening +
  // prompt grounding): the last 5 bars' extremes (pullback/breakout triggers)
  // and the 15 bars before them (the prior range a sweep/breakout must beat).
  recentHigh5: number | null // highest high of the last 5 bars
  recentLow5: number | null // lowest low of the last 5 bars
  priorHigh15: number | null // highest high of bars [6..20] back
  priorLow15: number | null // lowest low of bars [6..20] back
  // v2.12.63 — EP4 移動平均線 pack (J Law's MA course): the 10/20/50/200 SMA
  // ladder + EMA20 (the SMA20/EMA20 pair auto-draws the MA zone the course
  // keeps on screen) + each MA's 5-bar slope (slope = trend strength/direction
  // — Ch.21 summary point 3). sma200 is computed on the FULL loaded bars (750
  // on 1D), not the 120-bar analysis window; null when the data can't carry it
  // (honest degradation — fewer MAs, never invented ones).
  sma10: number | null
  sma200: number | null
  ema20: number | null
  sma10SlopePct: number | null // 5-bar slope, % of the MA value
  sma20SlopePct: number | null
  sma50SlopePct: number | null
  sma200SlopePct: number | null
  // last-two-bar volume/price texture (EP4 APP/CAR: 高量陽線後低量回調 =
  // 進場優勢 · 低量反彈入阻力 = 沽點) — the strategy/pullback detectors read
  // the thrust bar and the reaction bar separately
  prevVolRatio: number | null // bar[-2] volume vs 20-bar average
  prevBarChangePct: number | null // bar[-2] close vs bar[-3] close, %
  lastBarChangePct: number | null // last bar close vs prior close, %
  // v2.12.64 — SuperTrend + Volume Profit (VPT) core reads (computed on the
  // FULL loaded series, honest degradation when the data can't carry them):
  // SuperTrend = ATR trailing-stop trend filter (dir + the line + flip age);
  // VPT = cumulative money-flow line with 5-bar slope + 20-bar divergence —
  // the two indicators the terminal treats as CORE trend/flow confirmation
  // for the auto-trade engine (met-engine edges + strategy screening).
  supertrendDir: 1 | -1 | null // 1 = uptrend (line below price) · -1 = downtrend
  supertrendLine: number | null // the active trailing-stop line value
  supertrendFlipBars: number | null // bars since the last direction flip
  vpt: number | null // last VPT value (Σ vol×pctChange, anchor = first bar)
  vptSlopePct: number | null // 5-bar VPT change as % of |VPT| (±∞ clamped)
  vptDiverge: 'bull' | 'bear' | null // price-vs-flow divergence read (20 bars)
  // v2.12.65 — Volume Profile core read (成交量分佈 over the FULL loaded
  // series): POC + 70% Value Area boundaries + where price sits relative to
  // the value area — auction theory: above VA = buyers in control, below VA
  // = sellers in control, inside = balance (POC is the magnet).
  vpPoc: number | null // Point of Control price (heaviest volume row mid)
  vpVah: number | null // Value Area high
  vpVal: number | null // Value Area low
  vpPocDistPct: number | null // price → POC distance as % of price
  vpPos: 'above' | 'inside' | 'below' | null // price vs the value area
  // v2.12.66 — ICT (Inner Circle Trader) Silver Bullet pack, computed on the
  // FULL loaded bars (FVG) + the live ET clock (session windows):
  // · FVG = 3-candle displacement imbalance — the retrace magnet the ICT
  //   Silver Bullet enters on (CE = gap midpoint); status honest: an old gap
  //   the tape already rebalanced is reported filled so the model never
  //   resurrects a dead imbalance.
  // · SB window = the time-based half of the strategy — London Open 03:00–04:00,
  //   AM 10:00–11:00, PM 14:00–15:00 ET. The model cannot infer the wall clock
  //   from OHLCV — without this line the windows are unfalsifiable.
  fvgSide: 'bull' | 'bear' | null // bull = demand imbalance up, bear = supply down
  fvgTop: number | null // gap upper bound
  fvgBottom: number | null // gap lower bound
  fvgBarsAgo: number | null // bars since the gap completed (0 = last bar)
  fvgStatus: 'open' | 'mitigated' | 'filled' | null // untouched / partially traded into / fully rebalanced
  fvgPricePos: 'above' | 'inside' | 'below' | null // where price sits vs the gap NOW
  etWeekday: string | null // "Tue" — weekend tape makes SB windows moot
  etClock: string | null // "10:47" New York wall clock at snapshot time
  sbWindow: 'london-open' | 'am' | 'pm' | null // active Silver Bullet window
  sbMinsLeft: number | null // minutes remaining in the active window
  sbNextWindow: 'london-open' | 'am' | 'pm' | null
  sbNextMins: number | null
}

export interface HigherTfContext {
  label: string // e.g. "4×1h"
  barCount: number
  changePct: number
  sma20: number | null
  sma50: number | null
  rsi14: number | null
}

// ---- v2.12.66 — ICT Silver Bullet primitives (pure, client-safe)  -----------

export type SbWindowKind = 'london-open' | 'am' | 'pm'

/** The three one-hour Silver Bullet windows, ET minutes-of-day (New York
 *  time — ICT's own clock, not the user's timezone):
 *  london-open 03:00–04:00 · am 10:00–11:00 · pm 14:00–15:00. */
const SB_WINDOWS: { kind: SbWindowKind; start: number; end: number; zh: string }[] = [
  { kind: 'london-open', start: 3 * 60, end: 4 * 60, zh: '倫敦開盤' },
  { kind: 'am', start: 10 * 60, end: 11 * 60, zh: 'AM' },
  { kind: 'pm', start: 14 * 60, end: 15 * 60, zh: 'PM' },
]

let etWdFmt: Intl.DateTimeFormat | null = null
function etWeekdayOf(timeSec: number): string {
  if (!etWdFmt) {
    etWdFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short' })
  }
  try {
    return etWdFmt.format(new Date(timeSec * 1000))
  } catch {
    return 'Mon'
  }
}

/** ET wall clock + Silver Bullet window state at `timeSec`. Outside every
 *  window the NEXT window (and minutes to it) is reported — the prompt uses
 *  this to forbid out-of-window SB reasoning while still naming the clock. */
export function silverBulletContext(timeSec: number): {
  weekday: string
  clock: string
  inWindow: SbWindowKind | null
  minsLeft: number | null
  nextWindow: SbWindowKind | null
  nextMins: number | null
} {
  const min = etMinutesOfDay(timeSec)
  const weekday = etWeekdayOf(timeSec)
  const clock = `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`
  const active = SB_WINDOWS.find((w) => min >= w.start && min < w.end)
  if (active) {
    return { weekday, clock, inWindow: active.kind, minsLeft: active.end - min, nextWindow: null, nextMins: null }
  }
  const upcoming = SB_WINDOWS.find((w) => min < w.start)
  if (upcoming) {
    return { weekday, clock, inWindow: null, minsLeft: null, nextWindow: upcoming.kind, nextMins: upcoming.start - min }
  }
  // past the PM window → next is tomorrow's London Open
  return { weekday, clock, inWindow: null, minsLeft: null, nextWindow: 'london-open', nextMins: 24 * 60 - min + SB_WINDOWS[0].start }
}

export interface IctFvg {
  side: 'bull' | 'bear'
  top: number
  bottom: number
  barsAgo: number // 0 = completed by the last bar
  status: 'open' | 'mitigated' | 'filled'
}

/**
 * v2.12.66 — Fair Value Gap scan (newest-first, displacement-qualified):
 *   bull FVG = bar[i].low > bar[i-2].high → gap [high[i-2], low[i]]
 *   bear FVG = bar[i].high < bar[i-2].low → gap [high[i], low[i-2]]
 * Displacement filter (ICT: an FVG is the footprint of energetic one-sided
 * order flow): the MIDDLE candle's true range must be ≥ 1.2× the window's
 * average TR and the gap itself ≥ 0.15× avgTR — without it every choppy tape
 * sprays micro-gaps and the pack turns into noise.
 * Status: a later bar trading fully THROUGH the gap = filled (dead);
 * entering it = mitigated (CE still valid); untouched = open (the magnet).
 * Prefers the freshest usable gap; if every recent gap is already rebalanced
 * it reports the newest filled one (≤10 bars old) so the model sees the
 * rebalance instead of imagining none ever existed.
 */
function detectFvg(bars: Bar[], lookback = 40): IctFvg | null {
  const n = bars.length
  if (n < 8) return null
  const from = Math.max(2, n - lookback)
  // window average TR (displacement yardstick)
  let trSum = 0
  let trN = 0
  for (let i = Math.max(1, n - lookback); i < n; i++) {
    const b = bars[i]
    const pc = bars[i - 1].close
    if (![b.high, b.low, pc].every(Number.isFinite) || pc <= 0) continue
    trSum += Math.max(b.high - b.low, Math.abs(b.high - pc), Math.abs(b.low - pc))
    trN++
  }
  const avgTr = trN > 0 ? trSum / trN : 0
  if (avgTr <= 0) return null
  let newestFilled: IctFvg | null = null
  for (let i = n - 1; i >= from; i--) {
    const c1 = bars[i - 2]
    const c2 = bars[i - 1]
    const c3 = bars[i]
    if (![c1?.high, c1?.low, c2?.high, c2?.low, c3?.high, c3?.low].every(Number.isFinite)) continue
    const pc2 = bars[i - 3]?.close ?? c1.close
    const tr2 = pc2 > 0 ? Math.max(c2.high - c2.low, Math.abs(c2.high - pc2), Math.abs(c2.low - pc2)) : 0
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
    const after = bars.slice(i + 1)
    const wentThrough = side === 'bull' ? after.some((b) => Number.isFinite(b.low) && b.low <= bottom) : after.some((b) => Number.isFinite(b.high) && b.high >= top)
    const entered = side === 'bull' ? after.some((b) => Number.isFinite(b.low) && b.low < top) : after.some((b) => Number.isFinite(b.high) && b.high > bottom)
    const fvg: IctFvg = { side, top, bottom, barsAgo: n - 1 - i, status: wentThrough ? 'filled' : entered ? 'mitigated' : 'open' }
    if (fvg.status !== 'filled') return fvg // freshest usable gap wins
    if (newestFilled == null && fvg.barsAgo <= 10) newestFilled = fvg
  }
  return newestFilled // only fully-rebalanced recent gaps remain — say so
}

function ema(xs: number[], n: number): number | null {
  if (xs.length < n) return null
  const k = 2 / (n + 1)
  let e = xs.slice(0, n).reduce((a, b) => a + b, 0) / n // SMA seed
  for (let i = n; i < xs.length; i++) e = xs[i] * k + e * (1 - k)
  return e
}

/** MACD(12,26,9): returns [line, signal, histogram, histogramRising] on closes. */
function macd(closes: number[]): { line: number | null; signal: number | null; hist: number | null; histRising: boolean | null } {
  const out = { line: null as number | null, signal: null as number | null, hist: null as number | null, histRising: null as boolean | null }
  if (closes.length < 35) return out // 26 + 9 signal history — don't hand-wave it
  const k12 = 2 / 13
  const k26 = 2 / 27
  let e12 = closes.slice(0, 12).reduce((a, b) => a + b, 0) / 12
  let e26 = closes.slice(0, 26).reduce((a, b) => a + b, 0) / 26
  const macdSeries: number[] = []
  macdSeries.push(e12 - e26)
  for (let i = 26; i < closes.length; i++) {
    e12 = closes[i] * k12 + e12 * (1 - k12)
    e26 = closes[i] * k26 + e26 * (1 - k26)
    macdSeries.push(e12 - e26)
  }
  const sig = ema(macdSeries, 9)
  const line = macdSeries[macdSeries.length - 1]
  out.line = line
  out.signal = sig
  if (sig != null) {
    out.hist = line - sig
    if (macdSeries.length >= 2) {
      const prevLine = macdSeries[macdSeries.length - 2]
      // EMA9 one step back — recompute cheaply instead of storing the series
      const sigPrev = ema(macdSeries.slice(0, -1), 9)
      if (sigPrev != null) out.histRising = line - sig > prevLine - sigPrev
    }
  }
  return out
}

/** Up-bar vs down-bar volume balance + short-vs-average volume trend (last 20 bars). */
function volumeProfile(bars: Bar[]): { upDownRatio: number | null; trendPct: number | null } {
  const win = bars.slice(-20)
  if (win.length < 5) return { upDownRatio: null, trendPct: null }
  let up = 0
  let down = 0
  for (const b of win) {
    const v = Number.isFinite(b.volume) ? b.volume : 0
    if (b.close >= b.open) up += v
    else down += v
  }
  const avgN = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0)
  const vols = win.map((b) => (Number.isFinite(b.volume) ? b.volume : 0))
  const avgAll = avgN(vols)
  const avgLast5 = avgN(vols.slice(-5))
  return {
    upDownRatio: down > 0 ? up / down : up > 0 ? Infinity : null,
    trendPct: avgAll > 0 ? ((avgLast5 / avgAll - 1) * 100) : null,
  }
}

/** Aggregate bars into synthetic 4× timeframe OHLCV (trend context, not trade-grade data). */
function aggregateBars(bars: Bar[], factor = 4): Bar[] {
  const out: Bar[] = []
  const src = bars.slice(-factor * 60) // → up to 60 synthetic bars
  for (let i = src.length % factor; i + factor <= src.length; i += factor) {
    const g = src.slice(i, i + factor)
    out.push({
      time: g[0].time,
      open: g[0].open,
      high: Math.max(...g.map((b) => b.high)),
      low: Math.min(...g.map((b) => b.low)),
      close: g[g.length - 1].close,
      volume: g.reduce((a, b) => a + (Number.isFinite(b.volume) ? b.volume : 0), 0),
    })
  }
  return out
}

function sma(xs: number[], n: number): number | null {
  if (xs.length < n) return null
  let s = 0
  for (let i = xs.length - n; i < xs.length; i++) s += xs[i]
  return s / n
}

/** Wilder RSI on the close series (classic smoothing, last value). */
function rsi(closes: number[], n = 14): number | null {
  if (closes.length < n + 1) return null
  let gain = 0
  let loss = 0
  for (let i = 1; i <= n; i++) {
    const d = closes[i] - closes[i - 1]
    if (d >= 0) gain += d
    else loss -= d
  }
  let avgG = gain / n
  let avgL = loss / n
  for (let i = n + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1]
    avgG = (avgG * (n - 1) + Math.max(d, 0)) / n
    avgL = (avgL * (n - 1) + Math.max(-d, 0)) / n
  }
  if (avgL === 0) return 100
  const rs = avgG / avgL
  return 100 - 100 / (1 + rs)
}

/** SMA value ending at a specific index (window slides backwards from `end`). */
function smaAt(xs: number[], n: number, end: number): number | null {
  if (end + 1 < n || end >= xs.length) return null
  let s = 0
  for (let i = end - n + 1; i <= end; i++) s += xs[i]
  return s / n
}

/** 5-bar slope of an MA as % of its current value (Ch.21: 斜度反映趨勢力量
 *  與方向) — null when the series can't support two MA points 5 bars apart. */
function slopePct(xs: number[], n: number): number | null {
  const a = smaAt(xs, n, xs.length - 1)
  const b = smaAt(xs, n, xs.length - 6)
  if (a == null || b == null || b === 0) return null
  return ((a - b) / b) * 100
}

/**
 * v2.12.64 — VPT divergence over the last 20 bars (two 10-bar halves):
 *  bull = price makes a LOWER low while VPT makes a HIGHER low (selling
 *         exhausted — money flow already turned up)
 *  bear = price makes a HIGHER high while VPT makes a LOWER high (buying
 *         exhausted — the rally runs on fumes)
 * null when either half can't form (short series / degenerate VPT).
 */
function vptDivergence(bars: Bar[], vpts: (number | null)[]): 'bull' | 'bear' | null {
  const win = bars.slice(-20)
  const v = vpts.slice(-20)
  if (win.length < 20 || v.length < 20) return null
  const half = (off: number, src: (number | null)[]) => src.slice(off, off + 10).filter((x): x is number => x != null)
  const px1 = win.slice(0, 10)
  const px2 = win.slice(10, 20)
  const vp1 = half(0, v)
  const vp2 = half(10, v)
  if (px1.length === 0 || px2.length === 0 || vp1.length === 0 || vp2.length === 0) return null
  const pLow1 = Math.min(...px1.map((b) => b.low))
  const pLow2 = Math.min(...px2.map((b) => b.low))
  const pHigh1 = Math.max(...px1.map((b) => b.high))
  const pHigh2 = Math.max(...px2.map((b) => b.high))
  const vLow1 = Math.min(...vp1)
  const vLow2 = Math.min(...vp2)
  const vHigh1 = Math.max(...vp1)
  const vHigh2 = Math.max(...vp2)
  if (pLow2 < pLow1 && vLow2 > vLow1) return 'bull'
  if (pHigh2 > pHigh1 && vHigh2 < vHigh1) return 'bear'
  return null
}

/** Average true range (simple average of the last n TRs) as % of price. */
function atrPct(bars: Bar[], n = 14): number | null {
  if (bars.length < n + 1) return null
  let s = 0
  for (let i = bars.length - n; i < bars.length; i++) {
    const b = bars[i]
    const pc = bars[i - 1].close
    s += Math.max(b.high - b.low, Math.abs(b.high - pc), Math.abs(b.low - pc))
  }
  const atr = s / n
  const last = bars[bars.length - 1].close
  return last > 0 ? (atr / last) * 100 : null
}

export const CHART_WINDOW = 120 // bars analysed in the snapshot

export function buildChartSnapshot(
  bars: Bar[],
  symbol: string,
  timeframe: string,
  livePrice: number | null,
): ChartSnapshot {
  const win = bars.slice(-CHART_WINDOW)
  const closes = win.map((b) => b.close)
  // v2.12.63 — EP4: SMA200/slopes need the full loaded series (750 bars on
  // 1D), not just the 120-bar window
  const closesFull = bars.map((b) => b.close)
  const last = closes[closes.length - 1] ?? 0
  const first = closes[0] ?? last
  const vols = win.map((b) => (Number.isFinite(b.volume) ? b.volume : 0))
  const volAvg = sma(vols, 20)
  const m = macd(closes)
  const vp = volumeProfile(win)
  // higher-TF trend context: aggregate the loaded bars into a synthetic 4× TF
  const htfBars = bars.length >= 40 ? aggregateBars(bars) : []
  const htfCloses = htfBars.map((b) => b.close)
  const htf: HigherTfContext | null = htfBars.length >= 20
    ? {
        label: `4×${timeframe}`,
        barCount: htfBars.length,
        changePct: htfCloses[0] > 0 ? ((htfCloses[htfCloses.length - 1] - htfCloses[0]) / htfCloses[0]) * 100 : 0,
        sma20: sma(htfCloses, 20),
        sma50: sma(htfCloses, 50),
        rsi14: rsi(htfCloses),
      }
    : null
  // v2.12.32 — structure + volatility context
  const wHigh = win.length ? Math.max(...win.map((b) => b.high)) : 0
  const wLow = win.length ? Math.min(...win.map((b) => b.low)) : 0
  const rangePosPct = wHigh > wLow ? ((last - wLow) / (wHigh - wLow)) * 100 : null
  // pivot S/R on the analysed window (minTouches 2 — 120 bars don't always
  // elect 3-touch walls, and a 2-touch level is still real structure)
  const ref = livePrice ?? last
  const levels = win.length >= 15
    ? detectSrLevels(
        win.map((b) => ({ time: b.time, high: b.high, low: b.low, close: b.close })),
        { minTouches: 2, maxLevels: 6, pivotWindow: 5, refPrice: ref },
      )
    : []
  const sup = levels.filter((l) => l.side === 'support').sort((a, b) => b.price - a.price)[0] ?? null
  const res = levels.filter((l) => l.side === 'resistance').sort((a, b) => a.price - b.price)[0] ?? null
  // v2.12.57 — recent swing structure (last 5 bars vs the 15 before them)
  const last5 = win.slice(-5)
  const prior15 = win.slice(-20, -5)
  const recentHigh5 = last5.length ? Math.max(...last5.map((b) => b.high)) : null
  const recentLow5 = last5.length ? Math.min(...last5.map((b) => b.low)) : null
  const priorHigh15 = prior15.length ? Math.max(...prior15.map((b) => b.high)) : null
  const priorLow15 = prior15.length ? Math.min(...prior15.map((b) => b.low)) : null
  return {
    symbol,
    timeframe,
    livePrice,
    barCount: win.length,
    lastClose: last,
    changePct: first > 0 ? ((last - first) / first) * 100 : 0,
    high: wHigh,
    low: wLow,
    atrPct: atrPct(win),
    sma20: sma(closes, 20),
    sma50: sma(closes, 50),
    rsi14: rsi(closes),
    volRatio: volAvg && volAvg > 0 ? vols[vols.length - 1] / volAvg : null,
    macdLine: m.line,
    macdSignal: m.signal,
    macdHist: m.hist,
    macdHistRising: m.histRising,
    upDownVolRatio: vp.upDownRatio,
    volTrendPct: vp.trendPct,
    htf,
    rangePosPct,
    srSupport: sup?.price ?? null,
    srSupportPct: sup && ref > 0 ? ((ref - sup.price) / ref) * 100 : null,
    srSupportTouches: sup?.touches ?? null,
    srResistance: res?.price ?? null,
    srResistancePct: res && ref > 0 ? ((res.price - ref) / ref) * 100 : null,
    srResistanceTouches: res?.touches ?? null,
    atrPct50: atrPct(win, 50),
    recentHigh5,
    recentLow5,
    priorHigh15,
    priorLow15,
    // v2.12.63 — EP4 MA pack: 10/200 SMA + EMA20 + slopes read the FULL
    // close series (the window is a display frame, not a data ceiling)
    sma10: smaAt(closesFull, 10, closesFull.length - 1),
    sma200: smaAt(closesFull, 200, closesFull.length - 1),
    ema20: ema(closesFull, 20),
    sma10SlopePct: slopePct(closesFull, 10),
    sma20SlopePct: slopePct(closesFull, 20),
    sma50SlopePct: slopePct(closesFull, 50),
    sma200SlopePct: slopePct(closesFull, 200),
    prevVolRatio: volAvg && volAvg > 0 && vols.length >= 2 ? vols[vols.length - 2] / volAvg : null,
    prevBarChangePct: closes.length >= 3 && closes[closes.length - 3] > 0 ? ((closes[closes.length - 2] - closes[closes.length - 3]) / closes[closes.length - 3]) * 100 : null,
    lastBarChangePct: closes.length >= 2 && closes[closes.length - 2] > 0 ? ((closes[closes.length - 1] - closes[closes.length - 2]) / closes[closes.length - 2]) * 100 : null,
    // v2.12.64 — SuperTrend + VPT core reads on the FULL loaded series
    ...(() => {
      const st = supertrendSeries(bars as never, 10, 3)
      const vp = vptSeries(bars as never)
      const vLast = vp.length > 0 ? vp[vp.length - 1] : null
      const v5 = vp[vp.length - 6]
      const vNow = vp[vp.length - 1]
      let vSlope: number | null = null
      if (vNow != null && v5 != null && Math.abs(v5) > 0 && Number.isFinite(vNow) && Number.isFinite(v5)) {
        vSlope = Math.max(-999, Math.min(999, ((vNow - v5) / Math.abs(v5)) * 100))
      }
      return {
        supertrendDir: st.points.length > 0 ? st.points[st.points.length - 1]?.dir ?? null : null,
        supertrendLine: st.points.length > 0 ? st.points[st.points.length - 1]?.value ?? null : null,
        supertrendFlipBars: st.flipBars,
        vpt: vLast,
        vptSlopePct: vSlope,
        vptDiverge: vptDivergence(bars, vp),
      }
    })(),
    // v2.12.65 — Volume Profile over the FULL loaded series (24 rows here;
    // the chart draws its own profile over the VISIBLE slice)
    ...(() => {
      const prof = volumeProfileSeries(bars as never, 24)
      let pos: 'above' | 'inside' | 'below' | null = null
      let pocDist: number | null = null
      if (prof.poc != null && prof.vah != null && prof.val != null) {
        pos = last > prof.vah ? 'above' : last < prof.val ? 'below' : 'inside'
        if (last > 0) pocDist = (Math.abs(last - prof.poc) / last) * 100
      }
      return { vpPoc: prof.poc, vpVah: prof.vah, vpVal: prof.val, vpPocDistPct: pocDist, vpPos: pos }
    })(),
    // v2.12.66 — ICT Silver Bullet pack: FVG on the FULL loaded bars + the
    // live ET clock / SB window state (the time-based half of the strategy)
    ...(() => {
      const fvg = detectFvg(bars)
      const sb = silverBulletContext(Math.floor(Date.now() / 1000))
      let fvgPos: 'above' | 'inside' | 'below' | null = null
      if (fvg) {
        fvgPos = last > fvg.top ? 'above' : last < fvg.bottom ? 'below' : 'inside'
      }
      return {
        fvgSide: fvg?.side ?? null,
        fvgTop: fvg?.top ?? null,
        fvgBottom: fvg?.bottom ?? null,
        fvgBarsAgo: fvg?.barsAgo ?? null,
        fvgStatus: fvg?.status ?? null,
        fvgPricePos: fvgPos,
        etWeekday: sb.weekday,
        etClock: sb.clock,
        sbWindow: sb.inWindow,
        sbMinsLeft: sb.minsLeft,
        sbNextWindow: sb.nextWindow,
        sbNextMins: sb.nextMins,
      }
    })(),
  }
}

/** Human-readable block pasted into the prompt as grounding data. */
export function snapshotToText(s: ChartSnapshot): string {
  const n = (v: number | null, d = 2, suf = '') =>
    v == null || !Number.isFinite(v) ? 'n/a' : `${v.toFixed(d)}${suf}`
  // compact magnitude for the cumulative VPT value (shares-of-movement units)
  const fmtCompact = (v: number) =>
    Math.abs(v) >= 1e9 ? `${(v / 1e9).toFixed(2)}B`
    : Math.abs(v) >= 1e6 ? `${(v / 1e6).toFixed(2)}M`
    : Math.abs(v) >= 1e3 ? `${(v / 1e3).toFixed(1)}K`
    : v.toFixed(0)
  const lines = [
    `symbol: ${s.symbol} · timeframe: ${s.timeframe}`,
    `bars analysed: ${s.barCount} · live price: ${s.livePrice ?? n(s.lastClose)}`,
    `last close: ${n(s.lastClose, 4)} · window change: ${n(s.changePct)}%`,
    `window high/low: ${n(s.high, 4)} / ${n(s.low, 4)} · position in range: ${s.rangePosPct == null ? 'n/a' : `${n(s.rangePosPct, 0)}%`}`,
    `ATR(14): ${n(s.atrPct)}% of price${s.atrPct50 != null && s.atrPct != null ? (s.atrPct > s.atrPct50 ? ' (vol EXPANDING vs ATR50 ' + n(s.atrPct50) + '%)' : s.atrPct < s.atrPct50 * 0.8 ? ` (vol contracting vs ATR50 ${n(s.atrPct50)}%)` : ` (vs ATR50 ${n(s.atrPct50)}%)`) : ''}`,
    `SMA20 / SMA50: ${n(s.sma20, 4)} / ${n(s.sma50, 4)}`,
    `RSI(14): ${n(s.rsi14, 1)}`,
    `MACD(12,26,9): line ${n(s.macdLine, 4)} · signal ${n(s.macdSignal, 4)} · histogram ${n(s.macdHist, 4)}${s.macdHistRising == null ? '' : s.macdHistRising ? ' (hist expanding)' : ' (hist contracting)'}`,
    `volume: last vs 20-avg ${n(s.volRatio)}× · up/down-bar volume ${s.upDownVolRatio == null ? 'n/a' : s.upDownVolRatio === Infinity ? 'all up' : n(s.upDownVolRatio)} · 5-bar vs 20-avg trend ${s.volTrendPct == null ? 'n/a' : `${n(s.volTrendPct)}%`}`,
    `nearest S/R: support ${n(s.srSupport, 4)} (${n(s.srSupportPct)}% below, ${s.srSupportTouches ?? 'n/a'} touches) · resistance ${n(s.srResistance, 4)} (${n(s.srResistancePct)}% above, ${s.srResistanceTouches ?? 'n/a'} touches)`,
    `recent swings: last-5-bar high/low ${n(s.recentHigh5, 4)}/${n(s.recentLow5, 4)} · prior-15-bar high/low ${n(s.priorHigh15, 4)}/${n(s.priorLow15, 4)}`,
    // v2.12.63 — EP4 MA pack + last-two-bar texture
    `MA pack: SMA10/20/50/200 ${n(s.sma10, 4)}/${n(s.sma20, 4)}/${n(s.sma50, 4)}/${n(s.sma200, 4)} · EMA20 ${n(s.ema20, 4)} · slope(5-bar) ${s.sma10SlopePct == null ? 'n/a' : `${n(s.sma10SlopePct)}%`}/${s.sma20SlopePct == null ? 'n/a' : `${n(s.sma20SlopePct)}%`}/${s.sma50SlopePct == null ? 'n/a' : `${n(s.sma50SlopePct)}%`}/${s.sma200SlopePct == null ? 'n/a' : `${n(s.sma200SlopePct)}%`}`,
    `last bars: bar[-1] ${s.lastBarChangePct == null ? 'n/a' : `${s.lastBarChangePct >= 0 ? '+' : ''}${n(s.lastBarChangePct)}%`} vol ${n(s.volRatio)}× · bar[-2] ${s.prevBarChangePct == null ? 'n/a' : `${s.prevBarChangePct >= 0 ? '+' : ''}${n(s.prevBarChangePct)}%`} vol ${n(s.prevVolRatio)}×`,
    // v2.12.64 — SuperTrend + Volume Profit core reads
    `SuperTrend(10,3): ${s.supertrendDir == null ? 'n/a' : `${s.supertrendDir === 1 ? 'UP — line below price (trailing support)' : 'DOWN — line above price (trailing resistance)'}`} · line ${n(s.supertrendLine, 4)}${s.supertrendFlipBars != null ? ` · flipped ${s.supertrendFlipBars} bar${s.supertrendFlipBars === 1 ? '' : 's'} ago` : ''}`,
    `VPT (volume profit, money flow): value ${s.vpt == null ? 'n/a' : fmtCompact(s.vpt)} · 5-bar slope ${s.vptSlopePct == null ? 'n/a' : `${s.vptSlopePct >= 0 ? '+' : ''}${n(s.vptSlopePct)}%`}${s.vptDiverge != null ? ` · ${s.vptDiverge === 'bull' ? 'BULLISH divergence — price lower low, flow higher low (selling exhausted)' : 'BEARISH divergence — price higher high, flow lower high (buying exhausted)'}` : ''}`,
    // v2.12.65 — Volume Profile (volume at price over the loaded series)
    `Volume Profile: POC ${n(s.vpPoc, 4)}${s.vpPocDistPct != null ? ` (${n(s.vpPocDistPct)}% away)` : ''} · Value Area 70% ${n(s.vpVal, 4)}–${n(s.vpVah, 4)} · price ${s.vpPos == null ? 'n/a' : s.vpPos.toUpperCase()} the value area — above VA = buyers in control, below VA = sellers in control, inside = balance (POC is the magnet)`,
    // v2.12.66 — ICT Silver Bullet pack (one compact line; the prompts teach
    // the raid→MSS→FVG sequence, this line carries the actual numbers)
    `ICT: ${s.fvgSide == null || s.fvgTop == null || s.fvgBottom == null ? 'no displacement-qualified FVG in last 40 bars' : `FVG ${s.fvgSide === 'bull' ? 'BULL' : 'BEAR'} ${n(s.fvgBottom, 4)}–${n(s.fvgTop, 4)} (CE ${n((s.fvgTop + s.fvgBottom) / 2, 4)}) ${s.fvgStatus ?? 'n/a'}, formed ${s.fvgBarsAgo ?? 'n/a'} bars ago, price ${s.fvgPricePos ?? 'n/a'} it`}${s.priorHigh15 != null || s.priorLow15 != null ? ` · liquidity BSL ${n(s.priorHigh15, 4)}${s.recentHigh5 != null && s.priorHigh15 != null && s.recentHigh5 > s.priorHigh15 ? ' SWEPT' : ''} / SSL ${n(s.priorLow15, 4)}${s.recentLow5 != null && s.priorLow15 != null && s.recentLow5 < s.priorLow15 ? ' SWEPT' : ''}` : ''} · ${s.etWeekday ?? 'n/a'} ${s.etClock ?? 'n/a'} ET · Silver Bullet ${s.sbWindow != null ? `${s.sbWindow === 'london-open' ? '倫敦開盤' : s.sbWindow.toUpperCase()} window ACTIVE (${s.sbMinsLeft ?? 0} min left)` : s.sbNextWindow != null ? `outside — next ${s.sbNextWindow === 'london-open' ? '倫敦開盤' : s.sbNextWindow.toUpperCase()} in ${s.sbNextMins ?? 'n/a'} min` : 'n/a'}`,
  ]
  if (s.htf) {
    lines.push(
      `higher-TF trend context (${s.htf.label} synthetic bars, ${s.htf.barCount}): change ${n(s.htf.changePct)}% · SMA20/SMA50 ${n(s.htf.sma20, 4)}/${n(s.htf.sma50, 4)}${s.htf.sma20 != null && s.htf.sma50 != null ? (s.htf.sma20 > s.htf.sma50 ? ' (above)' : ' (below)') : ''} · RSI(14) ${n(s.htf.rsi14, 1)}`,
    )
  }
  return lines.join('\n')
}
