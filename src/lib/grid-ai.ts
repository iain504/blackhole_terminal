// v2.12.68 — AI grid adviser data plane (server-side, pure where possible).
//
// Two jobs feed the POST /api/grid/ai-advice route:
//
// 1. buildGridStudy() — turn the fetched OHLCV history into the COMPACT
//    textual "chart study" the LLM reasons over: current price + window
//    change, the chart's indicator family (SMA/EMA/RSI/MACD/ATR/Bollinger/
//    SuperTrend/Volume-Profile POC+ValueArea), and HIGHER-TIMEFRAME detail
//    (1h and 1D aggregates via the MTF machinery — structure HH/HL vs LH/LL,
//    confirmed pivot S/R, HTF ATR%) — the exact things the user sees on the
//    chart and its HTF tabs. Pure math over bars, NO clock/DB/network.
//
// 2. parseAiGridAdvice() + sanitizeAiParams() — the LLM answers with STRICT
//    JSON; real lanes sometimes wrap it in prose or fences, so extraction is
//    defensive (fences stripped, first-to-last brace scan). Every number is
//    clamped and re-validated with the SAME rules the create-grid endpoint
//    enforces (validateGridConfig) — a hallucinated range can never reach the
//    form or the sim: on any nonsense the advice falls back to the
//    deterministic optimizer winner with source='optimizer'.
import type { Bar } from '@/lib/market-types'
import { aggregateBars, pivotLevels } from '@/lib/mtf'
import {
  atrSeries, sma, ema, rsi, macd, bollinger, supertrendSeries, volumeProfileSeries,
  type BarInput,
} from '@/lib/indicators'
import type { GridSpacing } from '@/lib/grid-engine'

const round2 = (n: number) => Math.round(n * 100) / 100
const fmt = (n: number) => fmtNum(round2(n))
function fmtNum(n: number): string {
  return Number.isFinite(n) ? String(n) : '—'
}
const last = (arr: (number | null)[]): number | null => {
  for (let i = arr.length - 1; i >= 0; i--) {
    const v = arr[i]
    if (v != null && Number.isFinite(v)) return v
  }
  return null
}
const toInput = (bars: Bar[]): BarInput[] => bars

/** Trend label from consecutive closes of an aggregated series. */
function structureOf(bars: Bar[], lookback = 12): string {
  if (bars.length < lookback + 1) return 'n/a (short history)'
  const seg = bars.slice(-lookback)
  let hh = 0
  let hl = 0
  let lh = 0
  let ll = 0
  for (let i = 1; i < seg.length; i++) {
    if (seg[i].high > seg[i - 1].high) hh++
    else lh++
    if (seg[i].low > seg[i - 1].low) hl++
    else ll++
  }
  const up = hh >= lh && hl >= ll
  const down = lh > hh && ll > hl
  return up ? 'uptrend (HH/HL dominant)' : down ? 'downtrend (LH/LL dominant)' : 'range/mixed'
}

/** Nearest confirmed pivots around px on an aggregated series. */
function srText(bars: Bar[], px: number, lookback = 3, keep = 24): string {
  if (bars.length < lookback * 2 + 2) return 'n/a (short history)'
  const { highs, lows } = pivotLevels(bars, lookback, keep)
  const below = lows.filter((p) => p.price <= px).map((p) => p.price).sort((a, b) => b - a).slice(0, 2)
  const above = highs.filter((p) => p.price >= px).map((p) => p.price).sort((a, b) => a - b).slice(0, 2)
  const parts: string[] = []
  if (below.length) parts.push(`S ≈ ${below.map(fmt).join(' / ')}`)
  else parts.push('S: none in window')
  if (above.length) parts.push(`R ≈ ${above.map(fmt).join(' / ')}`)
  else parts.push('R: none in window')
  return parts.join(' · ')
}

/** ATR% (ATR ÷ last close × 100) on a series — volatility scale for spacing. */
function atrPct(bars: Bar[], period = 14): number | null {
  const series = atrSeries(toInput(bars), period)
  const v = last(series)
  const px = bars.length ? bars[bars.length - 1].close : null
  if (v == null || px == null || px <= 0) return null
  return round2((v / px) * 100)
}

/**
 * The chart-study text block. `bars` = fetched history (15m/1h/1D depending
 * on the window — the route picks), chronological, closed bars only.
 * Higher timeframes are AGGREGATED from the same bars (aggregateBars), so a
 * 15m window also yields usable 1h/4h detail and a 1D window yields weekly —
 * "higher timeframe details" without a second fetch.
 */
export function buildGridStudy(symbol: string, bars: Bar[]): string {
  const n = bars.length
  if (n < 30) return `DATA insufficient — only ${n} bars`
  const b = bars[n - 1]
  const px = b.close
  const lines: string[] = []
  lines.push(`symbol=${symbol} price=${fmt(px)} bars=${n} (closed bars)`)
  // window performance
  const chg5 = ((px - bars[Math.max(0, n - 6)].close) / bars[Math.max(0, n - 6)].close) * 100
  const chg20 = ((px - bars[Math.max(0, n - 21)].close) / bars[Math.max(0, n - 21)].close) * 100
  const wHi = Math.max(...bars.slice(-60).map((x) => x.high))
  const wLo = Math.min(...bars.slice(-60).map((x) => x.low))
  lines.push(`action: chg5=${round2(chg5)}% chg20=${round2(chg20)}% | 60-bar Hi/Lo ${fmt(wHi)}/${fmt(wLo)} | pos-in-range=${round2(((px - wLo) / Math.max(1e-9, wHi - wLo)) * 100)}%`)
  // indicator family — the same math the chart panes draw
  const closes = bars.map((x) => x.close)
  const s20 = last(sma(closes, 20))
  const s50 = last(sma(closes, 50))
  const e20 = last(ema(closes, 20))
  const e50 = last(ema(closes, 50))
  const r14 = last(rsi(closes, 14))
  const m = macd(closes, 12, 26, 9)
  const macdLine = last(m.macd)
  const macdSig = last(m.signal)
  const bb = bollinger(closes, 20, 2)
  const bbU = last(bb.upper)
  const bbL = last(bb.lower)
  const bbPos = bbU != null && bbL != null && bbU > bbL ? round2(((px - bbL) / (bbU - bbL)) * 100) : null
  const st = supertrendSeries(toInput(bars), 10, 3)
  let stDir: string | null = null
  for (let i = st.points.length - 1; i >= 0; i--) {
    const p = st.points[i]
    if (p != null) { stDir = p.dir === 1 ? 'bullish' : 'bearish'; break }
  }
  const a1 = atrPct(bars, 14)
  const vp = volumeProfileSeries(toInput(bars), 24)
  lines.push(
    `indicators: SMA20=${fmt(s20 ?? NaN)} EMA20=${fmt(e20 ?? NaN)} SMA50=${fmt(s50 ?? NaN)} EMA50=${fmt(e50 ?? NaN)} | RSI14=${fmt(r14 ?? NaN)} | MACD=${fmt(macdLine ?? NaN)}/${fmt(macdSig ?? NaN)} | BB20x2 [${fmt(bbL ?? NaN)}, ${fmt(bbU ?? NaN)}] pos=${fmt(bbPos ?? NaN)}% | SuperTrend(10,3)=${stDir ?? 'n/a'} | ATR14=${fmt(a1 ?? NaN)}% of price`,
  )
  if (vp.poc != null) {
    lines.push(`volumeProfile: POC=${fmt(vp.poc)} valueArea [${fmt(vp.vah ?? NaN)}, ${fmt(vp.val ?? NaN)}] (70% VA)`)
  }
  // higher timeframes (aggregated from the same bars — no look-ahead buckets)
  const h1 = aggregateBars(bars, 3600)
  if (h1.length >= 30) {
    lines.push(`HTF 1h: close=${fmt(h1[h1.length - 1].close)} structure=${structureOf(h1)} ATR14=${fmt(atrPct(h1) ?? NaN)}% ${srText(h1, px)}`)
  }
  const h4 = aggregateBars(bars, 4 * 3600)
  if (h4.length >= 24) {
    lines.push(`HTF 4h: close=${fmt(h4[h4.length - 1].close)} structure=${structureOf(h4, 10)} ${srText(h4, px)}`)
  }
  const d1 = aggregateBars(bars, 86400)
  if (d1.length >= 20) {
    lines.push(`HTF 1D: close=${fmt(d1[d1.length - 1].close)} structure=${structureOf(d1, 10)} ATR14=${fmt(atrPct(d1) ?? NaN)}% ${srText(d1, px)}`)
  }
  return lines.join('\n')
}

// ---- AI advice parsing + sanitising -------------------------------------

export interface AiGridParams {
  lowerPrice: number
  upperPrice: number
  gridCount: number
  spacing: GridSpacing
  /** % below the lower bound (above for sell grids) — null = no SL guard */
  slPercent: number | null
  /** % above the upper bound (below for sell grids) — null = no TP guard */
  tpPercent: number | null
}

export interface AiGridAdvice {
  rationale: string
  risks: string
  params: AiGridParams
}

/** Pull the first JSON object out of a possibly chatty LLM answer. */
function extractJson(text: string): Record<string, unknown> | null {
  const cleaned = text.replace(/```(?:json)?/gi, '').trim()
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    const obj = JSON.parse(cleaned.slice(start, end + 1))
    return obj && typeof obj === 'object' ? (obj as Record<string, unknown>) : null
  } catch {
    return null
  }
}

const clampInt = (v: unknown, min: number, max: number): number | null => {
  const n = Number(v)
  if (!Number.isFinite(n)) return null
  return Math.min(max, Math.max(min, Math.round(n)))
}
const clampNum = (v: unknown, min: number, max: number): number | null => {
  const n = Number(v)
  if (!Number.isFinite(n)) return null
  return Math.min(max, Math.max(min, n))
}

/**
 * Validate + clamp the model's parameter suggestion against the SAME rules
 * the create endpoint enforces. `center` = current price — the range must
 * stay a sane grid (both bounds within ±75% of it) or the advice is dead.
 * Returns null when the suggestion is unusable (caller falls back to the
 * deterministic optimizer winner).
 */
export function sanitizeAiParams(
  raw: unknown,
  center: number,
  direction: 'both' | 'buy' | 'sell',
): AiGridParams | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const lower = Number(o.lowerPrice)
  const upper = Number(o.upperPrice)
  if (!Number.isFinite(lower) || !Number.isFinite(upper) || lower <= 0 || upper <= lower) return null
  // sanity window around the live price — a "grid" 10× away is not a grid.
  // STRICT: an out-of-window proposal is REJECTED (caller falls back to the
  // deterministic optimizer) — never silently reshaped into a range the
  // model did not actually propose.
  const loCap = center * 0.25
  const hiCap = center * 1.75
  if (lower < loCap || lower > hiCap || upper < loCap || upper > hiCap) return null
  const lowerC = round2(lower)
  const upperC = round2(upper)
  if (upperC <= lowerC) return null
  const count = clampInt(o.gridCount, 2, 100)
  if (count == null) return null
  const spacing: GridSpacing = o.spacing === 'geometric' ? 'geometric' : 'arithmetic'
  const slRaw = o.slPercent == null ? null : clampNum(o.slPercent, 0.1, 90)
  const tpRaw = o.tpPercent == null ? null : clampNum(o.tpPercent, 0.1, 1000)
  return {
    lowerPrice: lowerC,
    upperPrice: upperC,
    gridCount: count,
    spacing,
    slPercent: slRaw == null ? null : round2(slRaw),
    tpPercent: tpRaw == null ? null : round2(tpRaw),
  }
}

/** Parse the model's answer into advice; null = unusable (fallback path). */
export function parseAiGridAdvice(
  text: string,
  center: number,
  direction: 'both' | 'buy' | 'sell',
): AiGridAdvice | null {
  const obj = extractJson(text)
  if (!obj) return null
  const params = sanitizeAiParams(obj.params ?? obj, center, direction)
  if (!params) return null
  const rationale = typeof obj.rationale === 'string' ? obj.rationale.slice(0, 1_200) : ''
  const risks = typeof obj.risks === 'string' ? obj.risks.slice(0, 1_200) : ''
  if (!rationale && !risks) return null
  return { rationale: rationale || '(no rationale given)', risks: risks || '(no risks given)', params }
}
