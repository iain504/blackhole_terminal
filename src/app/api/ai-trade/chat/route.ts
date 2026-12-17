import { NextResponse } from 'next/server'
import { requireUser, UnauthorizedError } from '@/lib/auth'
import { type AiChatMsg } from '@/lib/ai-trade'
import { readAiAgentConfig, aiAgentAuthHeaders } from '@/lib/ai-agent'

export const dynamic = 'force-dynamic'
// The deep lane (35B, int4 on modest silicon) can think for a while — give it
// room, the browser shows its own taiji + cancel button meanwhile.
export const maxDuration = 120

const MAX_MESSAGES = 24 // last-N chat turns sent upstream
const MAX_MSG_CHARS = 6_000 // per-message clamp
// v2.12.66 — 8k → 10k: the per-symbol snapshot grew the ICT Silver Bullet
// pack line (FVG + ET clock/SB window + liquidity map). The clamp still
// guards the deep lane from runaway context, but 6 enriched snapshots + the
// shared context pack no longer fit 8k — 10k keeps them whole.
const MAX_CONTEXT_CHARS = 10_000
const MAX_TOKENS = 900

// Honest-adviser system prompt: grounding + risk-first + the terminal's
// honesty contract (no fabricated data, no guarantees, say when unsure).
// v2.12.66 — an ICT (Inner Circle Trader) lens joins the framework: the
// DATA block's "ICT:" line carries a displacement-qualified FVG, the BSL/SSL
// liquidity map with sweep flags, and the live ET clock vs the Silver Bullet
// windows — the adviser reasons WITH those numbers, never invents them.
const SYSTEM_PROMPT = [
  'You are the AI Trade adviser inside a self-hosted trading terminal (BLACKHOLE Terminal).',
  'Rules:',
  '- Ground every statement in the DATA block provided (prices, indicators, positions, account). If the data is missing or insufficient for a question, say so honestly — never invent numbers.',
  '- Respond in Traditional Chinese (繁體中文) when the user writes Chinese; otherwise mirror the user\'s language.',
  '- Be concise and structured: 觀點 (bias) → 關鍵位 (levels) → 風險 (risks) → 建議 (actionable plan with entry/stop/size ideas when asked).',
  '- You may NOT place orders. When the user asks to trade, describe the plan and remind them to use the terminal\'s trade ticket / algo / grid tools.',
  '- No guarantees, no hype. Always name at least one risk or invalidation level. This is analysis, not financial advice.',
  '- ICT lens (Inner Circle Trader): when the DATA block carries an "ICT:" line, reason with what it provides — FVG (Fair Value Gap; a 3-candle displacement imbalance, CE = gap midpoint is the retrace entry zone; status filled = dead, mitigated = only the unbroken half still counts), BSL/SSL (buyside/sellside liquidity = old highs/lows; SWEPT = raided — a raid followed by displacement + a fresh FVG is the classic Silver Bullet sequence), and the Silver Bullet windows in New York time (倫敦開盤 03:00–04:00 · AM 10:00–11:00 · PM 14:00–15:00 ET — the time-based half of the strategy; never cite Silver Bullet logic outside an ACTIVE window). Premium/discount: longs belong in the lower half of the dealing range, shorts in the upper half. Target = the opposing liquidity pool (opposite of what was raided). Cite the FVG numbers and window state exactly as given — never invent gaps, sweeps or sessions the DATA block does not list.',
].join('\n')

export async function POST(req: Request) {
  let user
  try {
    user = await requireUser()
  } catch (e) {
    if (e instanceof UnauthorizedError) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    throw e
  }

  // v2.12.20 — user-configurable AI Agent (Settings → AI Agent API). When the
  // user has saved their own OpenAI-compatible endpoint it OVERRIDES the
  // operator env lane completely — including the model (their endpoint speaks
  // its own model names). The credentials are decrypted server-side and never
  // travel to the browser. v2.12.57 — the built-in EdgeZero default is gone:
  // with neither lane configured, the route answers an honest 503 and every
  // AI consumer (adviser, auto-trade scanner) shows the exact same note.
  const custom = await readAiAgentConfig(user.id)
  const envBase = process.env.AI_TRADE_BASE_URL?.trim() || ''
  const envKey = process.env.AI_TRADE_API_KEY?.trim() || ''
  const envModel = process.env.AI_TRADE_MODEL?.trim() || ''
  if (!custom && !(envBase && envKey && envModel)) {
    return NextResponse.json(
      { ok: false, error: 'AI 未設定 — 內建預設模型已移除（v2.12.57）：請於 Settings → AI Agent API 填入自訂端點與 API Key' },
      { status: 503 },
    )
  }

  let body: {
    model?: string
    messages?: AiChatMsg[]
    context?: string
    maxTokens?: number
  }
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  // Lane 1: the user's own model. Lane 2: the operator env model. The client
  // no longer picks a model — the endpoint it talks to owns that choice.
  const model = custom ? custom.model : envModel

  // Sanitize the thread: keep the last N user/assistant turns, clamp sizes.
  const history: AiChatMsg[] = (Array.isArray(body.messages) ? body.messages : [])
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .map((m) => ({ role: m.role, content: m.content.slice(0, MAX_MSG_CHARS) }))
    .slice(-MAX_MESSAGES)
  if (history.length === 0 || history[history.length - 1].role !== 'user') {
    return NextResponse.json({ error: 'messages must end with a user turn' }, { status: 400 })
  }

  const context = typeof body.context === 'string' ? body.context.slice(0, MAX_CONTEXT_CHARS) : ''
  const maxTokens = Math.min(Math.max(Number(body.maxTokens) || MAX_TOKENS, 64), 2_000)

  const upstreamMessages: { role: string; content: string }[] = [{ role: 'system', content: SYSTEM_PROMPT }]
  if (context) {
    upstreamMessages.push({
      role: 'system',
      content: `DATA block (terminal-provided, authoritative over your priors — still verify internal consistency):\n${context}`,
    })
  }
  upstreamMessages.push(...history)

  const base = custom ? custom.endpoint : envBase
  const authHeaders = custom
    ? aiAgentAuthHeaders(custom)
    : { Authorization: `Bearer ${envKey}` }
  const lane = custom ? '自訂 AI 端點' : '內建（env）'

  let upstream: Response
  try {
    upstream = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages: upstreamMessages, max_tokens: maxTokens, temperature: 0.4, stream: false }),
      signal: AbortSignal.timeout(110_000),
      cache: 'no-store',
    })
  } catch (e) {
    const msg = e instanceof Error && e.name === 'TimeoutError'
      ? custom
        ? `自訂 AI 端點逾時（110s）— 檢查 ${base} 的狀態，或稍後再試`
        : `內建（env）模型逾時（110s）— 檢查 AI_TRADE_* 環境變數或稍後再試`
      : `無法連上 ${lane} 端點`
    return NextResponse.json({ ok: false, error: msg }, { status: 504 })
  }

  if (!upstream.ok) {
    const detail = await upstream.text().catch(() => '')
    const status = upstream.status === 429 ? 429 : 502
    const msg =
      upstream.status === 429
        ? '模型忙碌（429）— 稍候幾秒再試'
        : upstream.status === 401 || upstream.status === 403
          ? custom
            ? '自訂 AI 端點認證失敗（401/403）— 檢查 Settings → AI Agent 的 API Key / Secret'
            : '內建（env）認證失敗 — 檢查 AI_TRADE_API_KEY'
          : custom
            ? `自訂 AI 端點回應 ${upstream.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`
            : `內建（env）端點回應 ${upstream.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`
    return NextResponse.json({ ok: false, error: msg }, { status })
  }

  let json: {
    choices?: { message?: { content?: string } }[]
    usage?: { prompt_tokens?: number; completion_tokens?: number }
  }
  try {
    json = await upstream.json()
  } catch {
    return NextResponse.json({ ok: false, error: `${lane} 回應非 JSON` }, { status: 502 })
  }

  const content = json.choices?.[0]?.message?.content
  if (typeof content !== 'string' || !content.trim()) {
    return NextResponse.json({ ok: false, error: `${lane} 模型回覆空白` }, { status: 502 })
  }

  return NextResponse.json({
    ok: true,
    content,
    model,
    usage: {
      prompt: json.usage?.prompt_tokens ?? 0,
      completion: json.usage?.completion_tokens ?? 0,
    },
  })
}
