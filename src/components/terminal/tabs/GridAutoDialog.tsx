'use client'

// Task 18 — Auto Grid dialog: scan a watchlist, show the per-symbol decision
// (start/skip + reason + metrics + the exact setup + end conditions), let the
// user pick which accepted grids to start, then start them. The grid engine
// owns the rest: percent SL/TP guards + the planned autoEndAt force-stop, and
// every grid can be paused/resumed/stopped from the Grid tab at any time.
// Task 18-b — RISK-MONEY sizing: default '% of equity' gives every symbol's
// grid the SAME dollar allocation (a fixed qty puts 10–100× more money behind
// a $400 stock than a $4 stock). The report shows the resolved qty + the
// money behind per symbol; the start batch is capped at 100% of equity.
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Play, ScanSearch, Sparkles, Info, CircleAlert, History, Bot, TriangleAlert } from 'lucide-react'
import { TaijiSpinner } from '@/components/theme/TaoistLoader'
import { useShallow } from 'zustand/react/shallow'
import { useTerminal } from '@/store/terminal'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from '@/components/ui/select'
import { useToast } from '@/hooks/use-toast'
import { cn } from '@/lib/utils'
import { fmtPrice } from '@/lib/market-types'

// ---- wire types (mirror POST /api/grid/auto) ----
interface AutoPlan {
  center: number
  windowDays: number
  bars: number
  lowerPrice: number
  upperPrice: number
  gridCount: number
  spacing: string
  direction: string
  qtyPerGrid: number
  maxSLPct: number
  maxTPPct: number
  slTriggerApprox: number
  tpTriggerApprox: number
  maxEndDays: number
  preset: string
  sizing?: 'fixed' | 'equityPct'
  sizingPct?: number
  equityAtPlan?: number
  allocation?: number
  moneyBehind?: number
  trendPct: number
  rangePct: number
  crossovers: number
  backtest: {
    totalPnl: number
    realizedPnl: number
    openPnl: number
    maxDrawdown: number
    fillsCount: number
    openLots: number
    winRate: number | null
    score: number
  }
}

interface AutoResult {
  symbol: string
  decision: 'start' | 'skip'
  reason: string
  details: string[]
  plan: AutoPlan | null
  gridId?: string
  error?: string
  /** v2.12.70 — 'ai' = the config came from the user's AI lane */
  source?: 'ai' | 'optimizer'
  /** honest fallback/limit note (AI unusable, salvage, symbol cap…) */
  aiNote?: string | null
  /** the model's why + risks — shown under the decision reason */
  aiRationale?: string | null
  aiRisks?: string | null
}

interface AutoResponse {
  runId: string
  mode: 'scan' | 'start'
  watchlist: string
  preset: string
  presetLabel: string
  sizing: { mode: 'fixed'; qty: number } | { mode: 'equityPct'; pct: number; equity: number }
  plannedDeployment: number
  plannedDeploymentPct: number | null
  maxEndDays: number
  days: number
  timeframe: string
  /** v2.12.70 — the AI engine was requested for this run */
  useAi?: boolean
  /** run-level honest note (e.g. the AI scan's symbol cap) */
  aiNote?: string | null
  results: AutoResult[]
  started: number
  skipped: number
  failed: number
}

interface AutoRunRow {
  id: string
  mode: string
  watchlist: string
  scanned: number
  started: number
  skipped: number
  failed: number
  createdAt: string
}

const PRESETS = [
  { value: 'conservative', label: 'Conservative' },
  { value: 'balanced', label: 'Balanced' },
  { value: 'aggressive', label: 'Aggressive' },
] as const

const pnlCls = (v: number) => (v > 0 ? 'text-emerald-400' : v < 0 ? 'text-rose-400' : 'text-zinc-400')

function rel(iso: string): string {
  const s = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000))
  if (s < 60) return `${s}s ago`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h ago`
  return `${Math.floor(h / 24)}d ago`
}

export default function GridAutoDialog({
  open,
  onOpenChange,
  onStarted,
}: {
  open: boolean
  onOpenChange: (v: boolean) => void
  onStarted?: () => void
}) {
  const { toast } = useToast()
  const watchlists = useTerminal(useShallow((s) => s.watchlists))
  const loadWatchlists = useTerminal((s) => s.loadWatchlists)
  const activeWatchlistId = useTerminal((s) => s.activeWatchlistId)

  const [watchlistId, setWatchlistId] = useState<string>('')
  const [sizingMode, setSizingMode] = useState<'fixed' | 'equityPct'>('equityPct')
  const [qty, setQty] = useState('1')
  const [equityPct, setEquityPct] = useState('5')
  const [preset, setPreset] = useState<string>('balanced')
  const [endDays, setEndDays] = useState('30')
  const [windowDays, setWindowDays] = useState('60')
  // v2.12.70 — the OPTIONAL AI engine: when on, each symbol's grid is proposed
  // by the user's AI lane (chart study + HTF) instead of the deterministic
  // sweep. Sizing + the guard preset stay the user's either way — the model
  // only shapes the grid, and the same engine-parity ladder still vetoes it.
  const [useAi, setUseAi] = useState(false)

  const [scanning, setScanning] = useState(false)
  const [starting, setStarting] = useState(false)
  const [report, setReport] = useState<AutoResponse | null>(null)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [runs, setRuns] = useState<AutoRunRow[]>([])
  const [showRuns, setShowRuns] = useState(false)

  // default the picker to the active watchlist once lists are loaded
  useEffect(() => {
    if (!open) return
    if (watchlists.length === 0) void loadWatchlists()
    else if (!watchlistId) setWatchlistId(activeWatchlistId ?? watchlists[0]?.id ?? '')
  }, [open, watchlists, activeWatchlistId, watchlistId, loadWatchlists])

  const loadRuns = useCallback(async () => {
    try {
      const res = await fetch('/api/grid/auto')
      if (res.ok) setRuns(((await res.json()) as { runs: AutoRunRow[] }).runs)
    } catch { /* history is best-effort */ }
  }, [])

  useEffect(() => {
    if (open) void loadRuns()
  }, [open, loadRuns])

  const accepted = useMemo(
    () => report?.results.filter((r) => r.decision === 'start') ?? [],
    [report],
  )
  const startableCount = selected.size

  const scan = async () => {
    if (sizingMode === 'fixed') {
      const q = Number(qty)
      if (!Number.isFinite(q) || q <= 0) {
        toast({ title: 'Quantity per grid must be a positive number', variant: 'destructive' })
        return
      }
    } else {
      const p = Number(equityPct)
      if (!Number.isFinite(p) || p < 0.1 || p > 100) {
        toast({ title: 'Equity % per grid must be between 0.1 and 100', variant: 'destructive' })
        return
      }
    }
    setScanning(true)
    setReport(null)
    setSelected(new Set())
    try {
      const res = await fetch('/api/grid/auto', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          watchlistId,
          sizing: sizingMode,
          ...(sizingMode === 'fixed' ? { qtyPerGrid: Number(qty) } : { equityPct: Number(equityPct) }),
          preset,
          maxEndDays: Math.round(Number(endDays) || 30),
          days: Math.round(Number(windowDays) || 60),
          useAi,
          start: false,
        }),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok) {
        toast({ title: 'Auto Grid scan failed', description: json?.error || `HTTP ${res.status}`, variant: 'destructive' })
        return
      }
      const data = json as AutoResponse
      setReport(data)
      setSelected(new Set(data.results.filter((r) => r.decision === 'start').map((r) => r.symbol)))
      void loadRuns()
      toast({
        title: `Scan complete — ${data.started} of ${data.results.length} symbols qualify`,
        description: data.started > 0
          ? 'Review the reasons, untick anything you disagree with, then Start.'
          : 'Every symbol was skipped — expand a row for the reason.',
      })
    } catch {
      toast({ title: 'Auto Grid scan failed', description: 'Network error', variant: 'destructive' })
    } finally {
      setScanning(false)
    }
  }

  const startSelected = async () => {
    if (startableCount === 0 || !report) return
    setStarting(true)
    try {
      // AI engine: START reuses the REVIEWED AI configs so what the user read
      // is exactly what gets validated + started (the server re-validates and
      // re-simulates them — no second LLM round is burned).
      const aiPlans = useAi
        ? Object.fromEntries(
            report.results
              .filter((r): r is AutoResult & { plan: AutoPlan } => r.source === 'ai' && r.plan != null)
              .map((r) => [
                r.symbol,
                { lowerPrice: r.plan.lowerPrice, upperPrice: r.plan.upperPrice, gridCount: r.plan.gridCount, spacing: r.plan.spacing },
              ]),
          )
        : undefined
      const res = await fetch('/api/grid/auto', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          watchlistId,
          sizing: sizingMode,
          ...(sizingMode === 'fixed' ? { qtyPerGrid: Number(qty) } : { equityPct: Number(equityPct) }),
          preset,
          maxEndDays: Math.round(Number(endDays) || 30),
          days: Math.round(Number(windowDays) || 60),
          useAi,
          ...(aiPlans && Object.keys(aiPlans).length > 0 ? { aiPlans } : {}),
          start: true,
          selected: [...selected],
        }),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok) {
        toast({ title: 'Could not start the grids', description: json?.error || `HTTP ${res.status}`, variant: 'destructive' })
        return
      }
      const data = json as AutoResponse
      setReport(data)
      setSelected(new Set())
      void loadRuns()
      onStarted?.()
      toast({
        title: `Auto Grid started ${data.started} grid${data.started === 1 ? '' : 's'}`,
        description: data.failed > 0
          ? `${data.failed} failed — see the rows below for the reason.`
          : 'Each grid shows its reason + end conditions in the Grid tab. Pause/stop anytime.',
      })
    } catch {
      toast({ title: 'Could not start the grids', description: 'Network error', variant: 'destructive' })
    } finally {
      setStarting(false)
    }
  }

  const toggle = (sym: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(sym)) next.delete(sym)
      else next.add(sym)
      return next
    })
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] max-w-2xl overflow-y-auto terminal-scroll border-zinc-800 bg-zinc-900 text-zinc-200">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-sm font-semibold text-zinc-100">
            <Sparkles className="h-4 w-4 text-emerald-500" aria-hidden />
            Auto Grid — scan a watchlist
          </DialogTitle>
          <DialogDescription className="text-xs leading-relaxed text-zinc-500">
            The engine backtests a width × level sweep per symbol over real history, keeps only
            range-bound + profitable setups (risk-adjusted score &gt; 0), and starts them with
            percent SL/TP guards and a planned end. Every grid stays fully manual: pause, resume
            or stop it any time in the Grid tab.
          </DialogDescription>
        </DialogHeader>

        {/* ---- controls ---- */}
        <div className="grid grid-cols-2 gap-3 rounded-md border border-zinc-800/80 bg-zinc-950/60 p-3 sm:grid-cols-4">
          <div className="col-span-2 space-y-1.5 sm:col-span-1">
            <Label className="text-[11px] text-zinc-400">Watchlist</Label>
            <Select value={watchlistId} onValueChange={setWatchlistId}>
              <SelectTrigger className="h-8 border-zinc-800 bg-zinc-900 text-xs">
                <SelectValue placeholder={watchlists.length === 0 ? 'No watchlists' : 'Pick a list'} />
              </SelectTrigger>
              <SelectContent className="border-zinc-800 bg-zinc-900 text-xs">
                {watchlists.map((w) => (
                  <SelectItem key={w.id} value={w.id}>{w.name} ({w.items.length})</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-1">
              <Label className="text-[11px] text-zinc-400">Sizing</Label>
              <div className="flex overflow-hidden rounded border border-zinc-800" role="group" aria-label="Position sizing mode">
                <button
                  type="button"
                  onClick={() => setSizingMode('equityPct')}
                  aria-pressed={sizingMode === 'equityPct'}
                  className={cn(
                    'px-1.5 py-0.5 text-[9px] font-medium transition-colors',
                    sizingMode === 'equityPct' ? 'bg-emerald-600 text-white' : 'bg-zinc-900 text-zinc-500 hover:text-zinc-300',
                  )}
                >
                  % equity
                </button>
                <button
                  type="button"
                  onClick={() => setSizingMode('fixed')}
                  aria-pressed={sizingMode === 'fixed'}
                  className={cn(
                    'px-1.5 py-0.5 text-[9px] font-medium transition-colors',
                    sizingMode === 'fixed' ? 'bg-emerald-600 text-white' : 'bg-zinc-900 text-zinc-500 hover:text-zinc-300',
                  )}
                >
                  fixed qty
                </button>
              </div>
            </div>
            {sizingMode === 'fixed' ? (
              <Input
                value={qty}
                onChange={(e) => setQty(e.target.value)}
                inputMode="decimal"
                className="h-8 border-zinc-800 bg-zinc-900 text-xs"
                aria-label="Quantity per grid level"
              />
            ) : (
              <div className="relative">
                <Input
                  value={equityPct}
                  onChange={(e) => setEquityPct(e.target.value)}
                  inputMode="decimal"
                  className="h-8 border-zinc-800 bg-zinc-900 pr-6 text-xs"
                  aria-label="Percent of equity per grid"
                />
                <span className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-[10px] text-zinc-500">%</span>
              </div>
            )}
          </div>
          <div className="space-y-1.5">
            <Label className="text-[11px] text-zinc-400">Guard preset</Label>
            <Select value={preset} onValueChange={setPreset}>
              <SelectTrigger className="h-8 border-zinc-800 bg-zinc-900 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="border-zinc-800 bg-zinc-900 text-xs">
                {PRESETS.map((p) => (
                  <SelectItem key={p.value} value={p.value}>{p.label}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div className="space-y-1.5">
              <Label className="text-[11px] text-zinc-400">Ends (d)</Label>
              <Input
                value={endDays}
                onChange={(e) => setEndDays(e.target.value)}
                inputMode="numeric"
                className="h-8 border-zinc-800 bg-zinc-900 text-xs"
                aria-label="Planned end in days"
              />
            </div>
            <div className="space-y-1.5">
              <Label className="text-[11px] text-zinc-400">Window (d)</Label>
              <Input
                value={windowDays}
                onChange={(e) => setWindowDays(e.target.value)}
                inputMode="numeric"
                className="h-8 border-zinc-800 bg-zinc-900 text-xs"
                aria-label="History window in days"
              />
            </div>
          </div>
          {/* v2.12.70 — the OPTIONAL AI engine: Sweep (deterministic, default)
              vs AI model (the user's configured lane proposes each grid). */}
          <div className="col-span-2 space-y-1.5 sm:col-span-1">
            <Label className="text-[11px] text-zinc-400">Analyzer</Label>
            <div className="flex overflow-hidden rounded border border-zinc-800" role="group" aria-label="Grid analysis engine">
              <button
                type="button"
                onClick={() => setUseAi(false)}
                aria-pressed={!useAi}
                className={cn(
                  'flex-1 px-1.5 py-1 text-[10px] font-medium transition-colors',
                  !useAi ? 'bg-emerald-600 text-white' : 'bg-zinc-900 text-zinc-500 hover:text-zinc-300',
                )}
              >
                Sweep
              </button>
              <button
                type="button"
                onClick={() => setUseAi(true)}
                aria-pressed={useAi}
                className={cn(
                  'flex flex-1 items-center justify-center gap-1 px-1.5 py-1 text-[10px] font-medium transition-colors',
                  useAi ? 'bg-violet-600 text-white' : 'bg-zinc-900 text-zinc-500 hover:text-zinc-300',
                )}
              >
                <Bot className="h-3 w-3" aria-hidden />
                AI model
              </button>
            </div>
          </div>
        </div>

        <p className="text-[10px] leading-snug text-zinc-600">
          {sizingMode === 'equityPct'
            ? '% of equity gives EVERY symbol\u2019s grid the same dollar allocation — the qty per level is derived per symbol (TSLA vs ECHO end up with the same money behind). Needs Alpaca keys; expensive stocks are skipped honestly when the budget can\u2019t fund 1 whole share per level. The batch never deploys more than 100% of equity.'
            : 'Fixed qty uses the SAME quantity per level on every symbol — the money behind a full grid scales with the share price (a $400 stock carries ~100\u00d7 more than a $4 stock).'}
        </p>

        {useAi && (
          <p className="text-[10px] leading-snug text-violet-300/90">
            AI model mode — one AI call per symbol (first 8 symbols of the list). The model reads the chart study
            (indicators + higher-timeframe structure) and proposes each grid&apos;s range, levels and spacing; YOUR
            sizing and the guard preset stay fixed — qty derives from your allocation, SL/TP come verbatim from the
            preset, and the same engine-parity backtest + decision ladder still vetoes weak setups. Falls back to the
            sweep honestly when the model declines. Needs Settings → AI Agent API.
          </p>
        )}

        <div className="flex items-center gap-2">
          <Button
            size="sm"
            className="h-8 gap-1.5 bg-emerald-600 text-xs text-white hover:bg-emerald-500"
            onClick={() => void scan()}
            disabled={scanning || !watchlistId}
          >
            {scanning ? <TaijiSpinner className="h-3.5 w-3.5" /> : <ScanSearch className="h-3.5 w-3.5" />}
            {scanning ? 'Scanning…' : `Scan ${watchlists.find((w) => w.id === watchlistId)?.name ?? 'watchlist'}`}
          </Button>
          {report && (
            <span className="text-[11px] text-zinc-500">
              {report.days}d {report.timeframe} window · {report.presetLabel} · ends after {report.maxEndDays}d
              {report.useAi && <span className="text-violet-300"> · AI model</span>}
              {report.sizing?.mode === 'equityPct' && (
                <> · {report.sizing.pct}% of ${report.sizing.equity.toLocaleString('en-US')} equity/grid</>
              )}
              {report.sizing?.mode === 'fixed' && (
                <> · qty {report.sizing.qty}/level</>
              )}
            </span>
          )}
        </div>
        {report?.aiNote && (
          <p className="flex items-start gap-1 text-[10px] leading-snug text-amber-400/90">
            <Info className="mt-0.5 h-3 w-3 shrink-0" aria-hidden />
            {report.aiNote}
          </p>
        )}
        {report && report.sizing?.mode === 'equityPct' && (
          <p className="text-[10px] tabular-nums text-zinc-500">
            Planned deployment: <span className="font-medium text-zinc-300">${report.plannedDeployment.toLocaleString('en-US')}</span>
            {report.plannedDeploymentPct != null && <> ({report.plannedDeploymentPct}% of equity)</>}
          </p>
        )}

        {/* ---- per-symbol report ---- */}
        {report && (
          <div className="space-y-2">
            {report.results.length === 0 && (
              <p className="rounded-md border border-dashed border-zinc-800 p-4 text-center text-xs text-zinc-500">
                The watchlist has no scannable symbols.
              </p>
            )}
            {report.results.map((r) => {
              const isStart = r.decision === 'start'
              const startedNow = r.gridId != null
              return (
                <div
                  key={r.symbol}
                  className={cn(
                    'rounded-md border p-3',
                    startedNow ? 'border-emerald-500/30 bg-emerald-500/5'
                      : isStart ? 'border-zinc-800 bg-zinc-950/60'
                      : 'border-zinc-800/60 bg-zinc-950/30',
                  )}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    {isStart && !startedNow ? (
                      <Checkbox
                        checked={selected.has(r.symbol)}
                        onCheckedChange={() => toggle(r.symbol)}
                        aria-label={`Include ${r.symbol} in the auto start`}
                        className="border-zinc-600 data-[state=checked]:border-emerald-500 data-[state=checked]:bg-emerald-600"
                      />
                    ) : startedNow ? (
                      <Play className="h-3.5 w-3.5 text-emerald-400" aria-label="grid started" />
                    ) : (
                      <CircleAlert className="h-3.5 w-3.5 text-zinc-600" aria-hidden />
                    )}
                    <span className="text-sm font-semibold text-zinc-100">{r.symbol}</span>
                    <Badge
                      variant="outline"
                      className={cn(
                        'text-[10px]',
                        startedNow ? 'border-emerald-500/40 text-emerald-400'
                          : isStart ? 'border-emerald-500/40 text-emerald-400'
                          : 'border-zinc-700 text-zinc-500',
                      )}
                    >
                      {startedNow ? 'STARTED' : isStart ? 'START' : 'SKIP'}
                    </Badge>
                    {r.plan && (
                      <Badge variant="outline" className={cn('text-[10px] tabular-nums', pnlCls(r.plan.backtest.score))}>
                        score {r.plan.backtest.score}
                      </Badge>
                    )}
                    {r.source === 'ai' && (
                      <Badge variant="outline" className="border-violet-500/50 text-[10px] text-violet-300">
                        <Bot className="mr-1 h-2.5 w-2.5" aria-hidden />AI proposal
                      </Badge>
                    )}
                    {r.source !== 'ai' && r.aiNote && (
                      <Badge variant="outline" className="border-amber-500/50 text-[10px] text-amber-300">
                        sweep fallback
                      </Badge>
                    )}
                    {r.plan && (
                      <span className="text-[11px] tabular-nums text-zinc-500">
                        {fmtPrice(r.plan.lowerPrice)}–{fmtPrice(r.plan.upperPrice)} · {r.plan.gridCount} lvl · qty {r.plan.qtyPerGrid}/grid
                        {r.plan.moneyBehind != null && (
                          <span title="Worst-case money behind the full grid (all levels filled)"> · ${r.plan.moneyBehind.toLocaleString('en-US')} behind</span>
                        )} · {r.plan.backtest.fillsCount} fills ·{' '}
                        <span className={pnlCls(r.plan.backtest.totalPnl)}>P/L {r.plan.backtest.totalPnl}</span> · DD {r.plan.backtest.maxDrawdown}
                      </span>
                    )}
                  </div>
                  <p className={cn('mt-1.5 text-[11px] leading-snug', r.error ? 'text-rose-400' : isStart ? 'text-zinc-300' : 'text-zinc-400')}>
                    {r.reason}
                  </p>
                  {r.aiRationale && (
                    <p className="mt-1 flex items-start gap-1 text-[10px] leading-snug text-violet-300/90">
                      <Bot className="mt-0.5 h-2.5 w-2.5 shrink-0" aria-hidden />
                      {r.aiRationale}
                    </p>
                  )}
                  {r.aiRisks && (
                    <p className="mt-1 flex items-start gap-1 text-[10px] leading-snug text-amber-400/90">
                      <TriangleAlert className="mt-0.5 h-2.5 w-2.5 shrink-0" aria-hidden />
                      {r.aiRisks}
                    </p>
                  )}
                  {r.aiNote && (
                    <p className="mt-1 text-[10px] leading-snug text-zinc-500">{r.aiNote}</p>
                  )}
                  {r.details.length > 0 && (
                    <ul className="mt-1 space-y-0.5 text-[10px] leading-snug text-zinc-600">
                      {r.details.map((d, i) => (
                        <li key={i} className="flex items-start gap-1">
                          <Info className="mt-0.5 h-2.5 w-2.5 shrink-0" aria-hidden />
                          {d}
                        </li>
                      ))}
                    </ul>
                  )}
                  {startedNow && (
                    <p className="mt-1 text-[10px] text-emerald-500/80">
                      Grid running — guards + planned end armed; pause/stop it in the Grid tab.
                    </p>
                  )}
                </div>
              )
            })}
          </div>
        )}

        {/* ---- start action ---- */}
        {report && report.mode === 'scan' && (
          <div className="flex items-center justify-between gap-3 rounded-md border border-zinc-800 bg-zinc-950/60 p-3">
            <p className="text-[11px] text-zinc-500">
              {startableCount > 0
                ? `${startableCount} of ${accepted.length} qualified symbol${accepted.length === 1 ? '' : 's'} selected — each starts with the shown setup + end conditions.`
                : accepted.length === 0
                  ? 'Nothing qualified on this window — try a longer window or another watchlist.'
                  : 'Select at least one symbol to start.'}
            </p>
            <Button
              size="sm"
              className="h-8 shrink-0 gap-1.5 bg-emerald-600 text-xs text-white hover:bg-emerald-500"
              onClick={() => void startSelected()}
              disabled={starting || startableCount === 0}
            >
              {starting ? <TaijiSpinner className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
              Start {startableCount || ''} grid{startableCount === 1 ? '' : 's'}
            </Button>
          </div>
        )}

        {/* ---- recent runs ---- */}
        {runs.length > 0 && (
          <div className="rounded-md border border-zinc-800/70">
            <button
              className="flex w-full items-center gap-2 px-3 py-2 text-[11px] font-medium text-zinc-400 hover:text-zinc-200"
              onClick={() => setShowRuns((v) => !v)}
              aria-expanded={showRuns}
            >
              <History className="h-3.5 w-3.5" aria-hidden />
              Past runs ({runs.length})
              <span className="ml-auto text-zinc-600">{showRuns ? 'hide' : 'show'}</span>
            </button>
            {showRuns && (
              <ul className="space-y-1 border-t border-zinc-800/70 px-3 py-2 text-[10px] text-zinc-500">
                {runs.map((r) => (
                  <li key={r.id} className="flex flex-wrap items-center gap-x-2">
                    <Badge variant="outline" className={cn('text-[9px]', r.mode === 'start' ? 'border-emerald-500/30 text-emerald-400' : 'border-zinc-700 text-zinc-500')}>
                      {r.mode}
                    </Badge>
                    <span className="text-zinc-400">{r.watchlist}</span>
                    <span className="tabular-nums">
                      {r.started} started · {r.skipped} skipped{r.failed > 0 ? ` · ${r.failed} failed` : ''}
                    </span>
                    <span className="ml-auto">{rel(r.createdAt)}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
