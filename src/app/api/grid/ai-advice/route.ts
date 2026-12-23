// POST /api/grid/ai-advice (v2.12.68) — the Grid dialog's "Ask AI advise".
//
// The user picks the SIDE first (both / buy / sell — the body carries it so
// the model answers for THAT side), then the route:
//   1. fetches the history window ONCE with the shared backtest machinery
//      (the same bars the optimizer + backtest use — engine parity),
//   2. builds the chart study (src/lib/grid-ai.ts): the indicator family the
//      chart draws + HIGHER-timeframe aggregates (1h/4h/1D structure, S/R
//      pivots, HTF ATR%, Volume-Profile POC/VA),
//   3. runs the deterministic optimizer sweep for GROUNDING numbers,
//   4. asks the configured LLM lane for a STRICT-JSON grid proposal for the
//      chosen side (range + levels + spacing + optional SL/TP % guards) —
//      v2.12.69: the budget is 1500 tokens (was 700): the JSON asks for a
//      number-citing rationale + risks + params, and a lane that thinks
//      (reasoning tokens burn the same budget) got cut MID-JSON at 700, which
//      surfaced as the AI answer ending mid-sentence in the dialog;
//   5. sanitises the proposal against the SAME rules POST /api/grid enforces
//      and backtests it — the UI renders the proposal as EDITABLE form values
//      plus the sim stats; the user adjusts and confirms (Start grid) there.
//
// Honest failure ladder: AI 未設定 → the OPTIMIZER's best config is returned
// with source='optimizer' and an honest note (never a fabricated AI answer);
// an unusable JSON answer degrades the same way. Nothing here places orders —
// it only proposes.
//
// body: { symbol, direction: 'both'|'buy'|'sell', qtyPerGrid?, spacing?, days? }
import { NextRequest, NextResponse } from 'next/server'
import { requireUser } from '@/lib/auth'
import { readJson, handleError } from '@/lib/api-helpers'
import { rateLimit } from '@/lib/rate-limit'
import { symbolSchema } from '@/lib/validation'
import type { Bar } from '@/lib/market-types'
import { ALGO_MAX_DAYS } from '@/lib/algo-strategies'
import { fetchBacktestBars } from '@/lib/backtest-history'
import { isGridDirection, type GridSpacing } from '@/lib/grid-engine'
import { optimizeGridConfig } from '@/lib/grid-optimize'
import { simulateGridBacktest, type GridBacktestConfig, type GridBacktestStats } from '@/lib/grid-backtest'
import { llmChat, laneConfigured } from '@/lib/llm'
import { buildGridStudy, parseAiGridAdvice, type AiGridAdvice } from '@/lib/grid-ai'

export const dynamic = 'force-dynamic'
// the configured lane can think for a while — same headroom as the chat route
export const maxDuration = 120

interface GridAiAdviceBody {
  symbol?: string
  direction?: string
  qtyPerGrid?: number
  spacing?: string
  days?: number
}

const GRID_TF_MAX_DAYS: Record<'15m' | '1h' | '1D', number> = {
  '15m': ALGO_MAX_DAYS['15m'],
  '1h': 365,
  '1D': 365,
}

const SYSTEM_PROMPT = [
  'You are the Grid Strategy adviser inside the BLACKHOLE Terminal (self-hosted, paper-trading).',
  'The user picked a SIDE for a spot grid: "both" = classic buy-dip/sell-rally grid, "buy" = buy-the-dip ladder (no auto-sells), "sell" = sell-the-rally short ladder.',
  'You receive a DATA block: current price, the chart indicator family (SMA/EMA/RSI/MACD/Bollinger/SuperTrend/ATR/Volume-Profile POC+Value Area) and HIGHER-timeframe structure (1h/4h/1D trend, ATR%, confirmed S/R pivots), plus the deterministic optimizer sweep result (best range×levels by risk-adjusted backtest score) — GROUND every number on that DATA; never invent prices or indicators.',
  'Propose ONE grid tuned for the chosen side:',
  '- both: range should bracket the current price with levels it can realistically cycle between; buy: put more of the range BELOW price (accumulation ladder into demand); sell: put more of the range ABOVE price (distribution ladder into supply).',
  '- Use ATR% / HTF structure to choose the range width and level count (tighter range + more levels in low volatility; wider in high volatility). Anchoring bounds near strong S/R or the Volume-Profile POC/edges is encouraged.',
  '- slPercent/tpPercent are OPTIONAL whole-grid circuit breakers in PERCENT of the range bound (SL: 0.1–90 below the lower bound — above the upper for sell grids; TP: 0.1–1000 above the upper bound — below the lower for sell). Give null when no guard is clearly warranted. Sizing (qty) is the user\'s decision — never propose it.',
  'Answer with STRICT JSON ONLY — no prose outside JSON, no markdown fences:',
  '{"rationale":"2-4 sentences citing the DATA numbers","risks":"1-3 concrete risks / invalidation levels","params":{"lowerPrice":number,"upperPrice":number,"gridCount":integer 2-100,"spacing":"arithmetic"|"geometric","slPercent":number|null,"tpPercent":number|null}}',
  'No guarantees, no hype — a grid is not a directional bet; state the regime where the proposal underperforms (strong trend through the range). This is analysis, not financial advice.',
].join('\n')

function simStats(cfg: GridBacktestConfig, bars: Bar[]): GridBacktestStats {
  return simulateGridBacktest(cfg, bars).stats
}

export async function POST(req: NextRequest) {
  try {
    const user = await requireUser()
    // LLM calls are expensive + slow — tighter than the optimizer's 10/60s
    const rl = await rateLimit(`grid-ai:${user.id}`, 4, 60_000)
    if (!rl.ok) {
      return NextResponse.json(
        { error: `Too many AI advice calls — retry in ${rl.retryAfterSec}s`, retryAfterSec: rl.retryAfterSec },
        { status: 429 },
      )
    }
    const body = await readJson<GridAiAdviceBody>(req)

    const symRaw = String(body?.symbol ?? '').trim().toUpperCase()
    if (!symbolSchema.safeParse(symRaw).success) return NextResponse.json({ error: 'Invalid symbol' }, { status: 400 })
    const symbol = symRaw
    const isCrypto = symbol.includes('/')

    // THE USER'S SIDE — picked in the dialog BEFORE the button; the model is
    // answered for exactly this side (v2.12.68 request #2)
    const rawDirection = body?.direction == null || body?.direction === '' ? 'both' : body.direction
    if (!isGridDirection(rawDirection)) {
      return NextResponse.json({ error: 'direction must be "both", "buy" or "sell"' }, { status: 400 })
    }
    const direction = rawDirection

    const qtyPerGrid = Number(body?.qtyPerGrid) > 0 ? Number(body.qtyPerGrid) : isCrypto ? 0.01 : 1
    if (!isCrypto && qtyPerGrid < 1) {
      return NextResponse.json({ error: 'Stocks require a whole-number quantity per grid (min 1)' }, { status: 400 })
    }
    const spacing: GridSpacing = body?.spacing === 'geometric' ? 'geometric' : 'arithmetic'

    const daysReq = Math.min(365, Math.max(1, Math.round(Number(body?.days) || 30)))
    const timeframe = daysReq <= 14 ? '15m' : daysReq <= 60 ? '1h' : '1D'
    const days = Math.min(daysReq, GRID_TF_MAX_DAYS[timeframe])

    // ---- history: the shared machinery verbatim (honest demo 400) ----
    const hist = await fetchBacktestBars(symbol, timeframe, user.id, days)
    if (!hist.ok) return NextResponse.json({ error: hist.error }, { status: 400 })
    const bars = hist.bars
    const lastBar = bars[bars.length - 1]
    const center = Number(lastBar?.close)
    if (!Number.isFinite(center) || center <= 0) {
      return NextResponse.json({ error: 'No usable price in the history window' }, { status: 400 })
    }

    // ---- deterministic sweep = the grounding + the honest fallback ----
    const opt = optimizeGridConfig({ center, isCrypto, direction, spacing, qtyPerGrid, bars })
    const study = buildGridStudy(symbol, bars)
    const optText = opt.best
      ? `optimizer best: range ${opt.best.lowerPrice}-${opt.best.upperPrice} · ${opt.best.gridCount} levels · ${opt.best.fillsCount} fills · P/L ${opt.best.totalPnl.toFixed(2)} · maxDD ${opt.best.maxDrawdown.toFixed(2)} · score ${opt.best.score.toFixed(2)} | runners: ${opt.runners.map((r) => `${r.lowerPrice}-${r.upperPrice}x${r.gridCount}`).join('; ')}`
      : 'optimizer: NO swept config produced fills in this window'

    const dataBlock = [
      `DATA (symbol ${symbol}, side=${direction}, window=${days}d tf=${timeframe}):`,
      study,
      optText,
      'Suggest a grid for the side above. JSON only.',
    ].join('\n')

    // ---- the LLM lane (same two lanes as every AI consumer) ----
    const aiConfigured = await laneConfigured(user.id)
    let advice: AiGridAdvice | null = null
    let source: 'ai' | 'optimizer' = 'optimizer'
    let note: string | null = null

    if (!aiConfigured) {
      note = 'AI 未設定 — returning the deterministic optimizer result. Configure Settings → AI Agent API for model-tuned proposals.'
    } else {
      try {
        const completion = await llmChat({
          userId: user.id,
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'user', content: dataBlock },
          ],
          temperature: 0.3,
          // 1500 — headroom for a verbose JSON (number-citing rationale +
          // risks + params) and for lanes whose reasoning burns the same
          // budget. A cut answer is no longer fatal: parseAiGridAdvice
          // salvages what was emitted and flags it truncated (note below).
          max_tokens: 1500,
        })
        const text = completion.choices?.[0]?.message?.content?.trim() ?? ''
        advice = parseAiGridAdvice(text, center, direction)
        if (advice) {
          source = 'ai'
          if (advice.truncated) {
            note = 'The model hit its token cap mid-answer — the reply was salvaged, so the rationale/risks may end early while the params above are complete. Ask again for a fuller write-up.'
          }
        } else {
          note = 'AI answer was not usable (no valid JSON params) — returning the deterministic optimizer result.'
        }
      } catch (e) {
        note = `AI request failed (${e instanceof Error ? e.message.slice(0, 160) : 'unknown'}) — returning the deterministic optimizer result.`
      }
    }

    // ---- fallback: the optimizer winner IS the proposal ----
    if (!advice) {
      if (!opt.best) {
        return NextResponse.json(
          { error: `No grid activity for ${symbol} in the last ${days} days and no AI advice available — set the range manually` },
          { status: 400 },
        )
      }
      advice = {
        rationale: `Deterministic sweep winner (score = P/L − 0.5×maxDD over ${days}d): range ${opt.best.lowerPrice}–${opt.best.upperPrice} with ${opt.best.gridCount} levels produced ${opt.best.fillsCount} fills, P/L ${opt.best.totalPnl.toFixed(2)} and max drawdown ${opt.best.maxDrawdown.toFixed(2)}.`,
        risks: 'Backtest-optimal ranges overfit the window — a strong trend through the range leaves open lots underwater. Keep the SL/TP guards and sizing under your own review.',
        params: {
          lowerPrice: opt.best.lowerPrice,
          upperPrice: opt.best.upperPrice,
          gridCount: opt.best.gridCount,
          spacing,
          slPercent: null,
          tpPercent: null,
        },
        truncated: false,
      }
    }

    // ---- sim the PROPOSED config so the user sees its stats before starting ----
    const p = advice.params
    const backtest = simStats(
      {
        lowerPrice: p.lowerPrice,
        upperPrice: p.upperPrice,
        gridCount: p.gridCount,
        spacing: p.spacing,
        qtyPerGrid,
        maxSL: p.slPercent,
        maxTP: p.tpPercent,
        slBasis: p.slPercent != null ? 'percent' : 'price',
        tpBasis: p.tpPercent != null ? 'percent' : 'price',
        closeOnStop: true,
        isCrypto,
        direction,
      },
      bars,
    )

    return NextResponse.json({
      ok: true,
      symbol,
      direction,
      days,
      timeframe,
      center,
      source,
      note,
      study,
      advice,
      backtest,
      optimizer: opt.best,
    })
  } catch (e) {
    return handleError(e)
  }
}
