// v2.12.70 — AI-analyzed Auto Grid: the OPTIONAL "AI model" engine for the
// Grid tab's Auto Grid scan (POST /api/grid/auto with useAi:true).
//
// The user asked: "Add a new Optional to use AI Model to analyse and return
// AI's Optimized value. Remember to base on the user allowed sizing and Guard
// preset — these already exist." So the contract here is strict:
//
//   • The AI proposes ONLY the grid shape — lowerPrice/upperPrice/gridCount/
//     spacing. It NEVER sizes (qty per level is derived from the user's
//     sizing mode — fixed qty or % of equity — via the SAME resolveQtyFromSizing
//     the deterministic sweep uses) and it NEVER proposes guards (SL/TP come
//     verbatim from the user's Guard preset through the SAME planFromConfig).
//   • The AI's proposal is GROUNDED: the prompt carries the chart study
//     (buildGridStudy — the chart's indicator family + 1h/4h/1D higher-
//     timeframe structure) and the deterministic sweep's best configs as
//     reference numbers. It must cite them, never invent prices.
//   • The AI's config is then judged by the SAME engine-parity machinery as
//     the sweep winner: simulateGridBacktest (guards null, like the sweep) →
//     resolveQtyFromSizing → rescaleMoneyMetrics → planFromConfig → the
//     decision ladder (sizing skip → trend veto → risk-adjusted score ≤ 0 →
//     start). An AI proposal that loses money or fights the trend is skipped
//     honestly, exactly like a sweep winner would be.
//   • Honest fallbacks: AI 未設定 is rejected by the ROUTE up-front (the
//     dialog toggles the engine deliberately); an unusable / out-of-window
//     (±75% of price) / invalid proposal falls back to the deterministic
//     sweep row with an honest aiNote; a token-cap cut is salvaged by
//     extractJson's repair path and flagged.
//
// START mode reuses the user's reviewed configs (aiPlans in the request
// body) through evaluateAiConfig — re-validated, re-simulated and re-laddered
// server-side, so what the user reviewed is what starts and nothing from the
// client is trusted. No second LLM round is burned.
import type { Bar } from '@/lib/market-types'
import { llmChat } from '@/lib/llm'
import { buildGridStudy, extractJson } from '@/lib/grid-ai'
import { validateGridConfig } from '@/lib/grid-engine'
import { simulateGridBacktest, type GridBacktestStats } from '@/lib/grid-backtest'
import {
  analyzeGridForSymbol,
  regimeMetrics,
  resolveQtyFromSizing,
  planFromConfig,
  rescaleMoneyMetrics,
  AUTO_PRESETS,
  MIN_BARS,
  TREND_MAX_PCT,
  type GridAutoDecision,
  type GridAutoPreset,
  type GridAutoSizing,
} from '@/lib/grid-auto'

/** One AI call per symbol — a scan covers at most this many (fetch + lane
 *  cost; the route truncates honestly and says so in the response). */
export const AI_AUTO_MAX_SYMBOLS = 8

/** The grid shape the AI is allowed to propose (no qty, no guards). */
export interface AiAutoConfig {
  lowerPrice: number
  upperPrice: number
  gridCount: number
  spacing: string
}

const round2 = (n: number) => Math.round(n * 100) / 100
const pct = (n: number) => `${n > 0 ? '+' : ''}${n.toFixed(1)}%`

const SYSTEM_PROMPT = [
  'You are the Auto Grid adviser inside the BLACKHOLE Terminal (self-hosted, paper-trading).',
  'You receive a DATA block for ONE symbol: the window regime (drift / range / midline crossings), the chart indicator family (SMA/EMA/RSI/MACD/Bollinger/SuperTrend/ATR%, Volume-Profile POC + Value Area), HIGHER-timeframe structure (1h/4h/1D trend, confirmed S/R pivots), the user\'s FIXED guard preset and sizing, and the deterministic sweep\'s best configs as reference. GROUND every number on that DATA; never invent prices or indicators.',
  'Propose ONE spot grid tuned for THIS symbol right now:',
  '- lowerPrice/upperPrice must bracket a realistic oscillation range around the current price (both bounds within ±75% of it); gridCount is an integer 2-100; spacing is "arithmetic" or "geometric".',
  '- Anchoring bounds near confirmed HTF S/R or the Volume-Profile POC / Value-Area edges is encouraged. Tighter range + more levels in low volatility; wider + fewer levels in high volatility.',
  '- The user\'s whole-grid SL/TP GUARDS ARE FIXED by their preset — do NOT propose guards; they are applied to your range automatically.',
  '- Sizing is NOT yours: qty per level derives from the user\'s allocation and YOUR gridCount (in % -of-equity mode more levels means smaller per-level size) — pick a level count that keeps per-level orders sane.',
  '- A grid harvests oscillation; a strong one-way trend through the range strands lots — say where this proposal underperforms.',
  'Answer with STRICT JSON ONLY — no prose outside JSON, no markdown fences:',
  '{"rationale":"2-4 sentences citing the DATA numbers","risks":"1-3 concrete risks / invalidation levels","params":{"lowerPrice":number,"upperPrice":number,"gridCount":integer,"spacing":"arithmetic"|"geometric"}}',
  'No guarantees, no hype. This is analysis, not financial advice.',
].join('\n')

/**
 * Judge an arbitrary grid config (the AI's proposal, or a START-mode reuse of
 * a reviewed proposal) with the SAME machinery as the deterministic sweep:
 * sanity window → validator → engine-parity sim → sizing resolution →
 * ladder. Returns null when the config is unusable (caller falls back to the
 * sweep row honestly); otherwise the full decision row (start OR skip — a
 * weak AI proposal is skipped by the ladder, never started).
 */
export function evaluateAiConfig(input: {
  symbol: string
  bars: Bar[]
  windowDays: number
  config: AiAutoConfig
  sizing: GridAutoSizing
  preset: GridAutoPreset
  maxEndDays: number
  /** reference line for the row (e.g. what the deterministic sweep picked) */
  sweepRef?: string | null
}): GridAutoDecision | null {
  const { symbol, bars, windowDays, config, sizing, preset, maxEndDays, sweepRef } = input
  const isCrypto = symbol.includes('/')
  const center = Number(bars[bars.length - 1]?.close)
  if (!Number.isFinite(center) || center <= 0) return null

  // STRICT window sanity — an out-of-window proposal is REJECTED (caller
  // falls back), never silently reshaped into a range the model did not
  // propose (same contract as the grid dialog's ai-advice sanitizer).
  const lower = Number(config.lowerPrice)
  const upper = Number(config.upperPrice)
  if (!Number.isFinite(lower) || !Number.isFinite(upper) || lower <= 0 || upper <= lower) return null
  const loCap = center * 0.25
  const hiCap = center * 1.75
  if (lower < loCap || lower > hiCap || upper < loCap || upper > hiCap) return null
  const countRaw = Math.round(Number(config.gridCount))
  if (!Number.isFinite(countRaw)) return null
  const cfg = {
    lowerPrice: round2(lower),
    upperPrice: round2(upper),
    gridCount: Math.min(100, Math.max(2, countRaw)),
    spacing: config.spacing === 'geometric' ? ('geometric' as const) : ('arithmetic' as const),
  }
  if (cfg.upperPrice <= cfg.lowerPrice) return null

  // engine-parity evidence — guards null, reference qty, exactly like the sweep
  const sweepQty = sizing.mode === 'fixed' ? sizing.qty : 1
  const invalid = validateGridConfig({
    lowerPrice: cfg.lowerPrice,
    upperPrice: cfg.upperPrice,
    gridCount: cfg.gridCount,
    spacing: cfg.spacing,
    qtyPerGrid: sweepQty,
    maxSL: null,
    maxTP: null,
    slBasis: 'price',
    tpBasis: 'price',
    isCrypto,
    direction: 'both',
  })
  if (invalid) return null
  let stats: GridBacktestStats
  try {
    stats = simulateGridBacktest(
      {
        lowerPrice: cfg.lowerPrice,
        upperPrice: cfg.upperPrice,
        gridCount: cfg.gridCount,
        spacing: cfg.spacing,
        qtyPerGrid: sweepQty,
        maxSL: null,
        maxTP: null,
        slBasis: 'price',
        tpBasis: 'price',
        closeOnStop: true,
        isCrypto,
        direction: 'both',
      },
      bars,
    ).stats
  } catch {
    return null
  }

  const metrics = regimeMetrics(bars, center)
  const { qtyPerGrid, sizingSkip } = resolveQtyFromSizing(sizing, symbol, center, cfg.gridCount, isCrypto)
  if (sizing.mode === 'equityPct' && qtyPerGrid > 0 && qtyPerGrid !== sweepQty) {
    stats = rescaleMoneyMetrics(stats, qtyPerGrid / sweepQty)
  }
  const score = stats.totalPnl - 0.5 * stats.maxDrawdown
  const plan = planFromConfig(cfg, { ...stats, score }, {
    symbol,
    center,
    windowDays,
    bars: bars.length,
    qtyPerGrid: qtyPerGrid > 0 ? qtyPerGrid : sweepQty,
    preset,
    maxEndDays,
    metrics,
    sizing,
  })

  const moneyLine = `range ${plan.lowerPrice}–${plan.upperPrice} · ${plan.gridCount} levels (${cfg.spacing}) · qty ${plan.qtyPerGrid}/grid`
  const btLine = `engine-parity sim of the AI config: score ${plan.backtest.score} (P/L ${plan.backtest.totalPnl} − 0.5×DD ${plan.backtest.maxDrawdown}) · ${plan.backtest.fillsCount} fills · win ${plan.backtest.winRate == null ? '—' : `${Math.round(plan.backtest.winRate)}%`}`
  const detailBullets = [
    `${bars.length} bars · ${windowDays}d window`,
    `drift ${pct(metrics.trendPct)} · range ${metrics.rangePct.toFixed(1)}% · ${metrics.crossovers} midline crossings`,
    ...(sweepRef ? [sweepRef] : []),
  ]

  if (sizingSkip != null) {
    return {
      symbol,
      decision: 'skip',
      reason: `AI config rejected by your sizing — ${sizingSkip}`,
      details: [...detailBullets, btLine, moneyLine],
      plan,
    }
  }
  if (Math.abs(metrics.trendPct) > TREND_MAX_PCT) {
    return {
      symbol,
      decision: 'skip',
      reason: `AI config rejected by the ladder — strong one-way trend (${pct(metrics.trendPct)} over ${windowDays}d > ${TREND_MAX_PCT}%); a mean-reversion grid would buy a falling knife / sell a breakout`,
      details: [...detailBullets, btLine, moneyLine],
      plan,
    }
  }
  if (plan.backtest.score <= 0) {
    return {
      symbol,
      decision: 'skip',
      reason: `AI config rejected by the ladder — the ${plan.backtest.fillsCount}-fill proposal lost money over the window (score ${plan.backtest.score})`,
      details: [...detailBullets, btLine, moneyLine],
      plan,
    }
  }
  return {
    symbol,
    decision: 'start',
    reason: `AI-proposed range-bound + active setup over ${windowDays}d — ${btLine}`,
    details: [
      ...detailBullets,
      moneyLine +
        (plan.moneyBehind != null
          ? ` · $${plan.moneyBehind} behind` +
            (plan.sizing === 'equityPct' && plan.sizingPct != null
              ? ` (${plan.sizingPct}% of $${plan.equityAtPlan} equity${plan.allocation != null && Math.abs(plan.allocation - plan.moneyBehind) > 0.01 ? `, target $${plan.allocation}` : ''})`
              : '')
          : ''),
      `guards from your ${preset} preset: SL ${plan.slTriggerApprox} (−${plan.maxSLPct}% below lower) · TP ${plan.tpTriggerApprox} (+${plan.maxTPPct}% above upper) · or after ${maxEndDays}d`,
    ],
    plan,
  }
}

/**
 * The AI path of the per-symbol analysis: run the deterministic sweep first
 * (grounding numbers + the honest fallback row), then ask the configured LLM
 * lane for a STRICT-JSON proposal, judge it with evaluateAiConfig (same
 * ladder) and fall back to the sweep row with an honest note whenever the
 * model declines, hallucinates out of the sanity window, or fails.
 */
export async function analyzeGridForSymbolAi(input: {
  symbol: string
  bars: Bar[]
  windowDays: number
  sizing: GridAutoSizing
  preset: GridAutoPreset
  maxEndDays: number
  userId: string
}): Promise<GridAutoDecision> {
  const det = analyzeGridForSymbol(input)

  // The AI cannot help when the DATA itself is unusable — the deterministic
  // row already says exactly why (insufficient history / no usable price).
  if (input.bars.length < MIN_BARS) return { ...det, source: 'optimizer' }
  const center = Number(input.bars[input.bars.length - 1]?.close)
  if (!Number.isFinite(center) || center <= 0) return { ...det, source: 'optimizer' }

  const guard = AUTO_PRESETS[input.preset]
  const sizingLine = input.sizing.mode === 'fixed'
    ? `sizing (FIXED, yours): ${input.sizing.qty} qty per grid level — never propose sizes`
    : `sizing (FIXED, yours): ${input.sizing.pct}% of $${round2(input.sizing.equity)} account equity per grid — qty per level derives from your gridCount`
  const sweepRef = det.plan
    ? `deterministic sweep reference: best range ${det.plan.lowerPrice}-${det.plan.upperPrice} · ${det.plan.gridCount} levels (${det.plan.spacing}) · score ${det.plan.backtest.score} · P/L ${det.plan.backtest.totalPnl} · DD ${det.plan.backtest.maxDrawdown} · ${det.plan.backtest.fillsCount} fills`
    : 'deterministic sweep reference: NO swept config produced fills in this window'
  const dataBlock = [
    `DATA (symbol ${input.symbol}, window=${input.windowDays}d, guardPreset=${input.preset}: whole-grid SL ${guard.maxSLPct}% / TP ${guard.maxTPPct}% — FIXED, applied automatically):`,
    sizingLine,
    buildGridStudy(input.symbol, input.bars),
    sweepRef,
    'Propose ONE grid for this symbol. JSON only.',
  ].join('\n')

  try {
    const completion = await llmChat({
      userId: input.userId,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: dataBlock },
      ],
      temperature: 0.3,
      // 1500 — same headroom as the grid dialog's ai-advice route: a verbose
      // JSON (number-citing rationale + risks + params) plus lanes whose
      // reasoning burns the same budget. A cut answer is salvaged by
      // extractJson's repair path and flagged (note below), not discarded.
      max_tokens: 1500,
    })
    const text = completion.choices?.[0]?.message?.content?.trim() ?? ''
    const ex = extractJson(text)
    if (!ex) {
      return {
        ...det,
        source: 'optimizer',
        aiNote: 'AI answer was not usable (no JSON params) — the deterministic sweep result is kept.',
      }
    }
    const raw = (ex.obj.params ?? ex.obj) as Record<string, unknown>
    const config: AiAutoConfig = {
      lowerPrice: Number(raw.lowerPrice),
      upperPrice: Number(raw.upperPrice),
      gridCount: Number(raw.gridCount),
      spacing: String(raw.spacing ?? ''),
    }
    const rationale = typeof ex.obj.rationale === 'string' ? ex.obj.rationale.slice(0, 2_000) : null
    const risks = typeof ex.obj.risks === 'string' ? ex.obj.risks.slice(0, 2_000) : null
    const evalRes = evaluateAiConfig({
      symbol: input.symbol,
      bars: input.bars,
      windowDays: input.windowDays,
      config,
      sizing: input.sizing,
      preset: input.preset,
      maxEndDays: input.maxEndDays,
      sweepRef: det.plan
        ? `sweep best was range ${det.plan.lowerPrice}–${det.plan.upperPrice} × ${det.plan.gridCount} (score ${det.plan.backtest.score})`
        : null,
    })
    if (!evalRes) {
      return {
        ...det,
        source: 'optimizer',
        aiNote: 'AI proposal was outside the sanity window (±75% of price) or invalid — the deterministic sweep result is kept.',
        aiRationale: rationale,
        aiRisks: risks,
      }
    }
    const notes: string[] = []
    if (ex.truncated) {
      notes.push('The model hit its token cap mid-answer — the proposal was salvaged, so the rationale/risks may end early while the params are complete.')
    }
    return {
      ...evalRes,
      source: 'ai',
      aiRationale: rationale,
      aiRisks: risks,
      aiNote: notes.length ? notes.join(' ') : null,
    }
  } catch (e) {
    return {
      ...det,
      source: 'optimizer',
      aiNote: `AI request failed (${e instanceof Error ? e.message.slice(0, 160) : 'unknown'}) — the deterministic sweep result is kept.`,
    }
  }
}
